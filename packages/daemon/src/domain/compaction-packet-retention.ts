import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";

// The daemon's side of restore-packet claims and the opt-in packet limit (#4249). The rules live once, in the plugin's own
// module that the PreCompact finisher and the bridge hook also load; this file only types it for the daemon's two users: the
// restore request (which takes a claim before it names a packet) and the compaction routes (preview, apply, release).

export interface PacketRetentionClaim {
  session: string;
  jobId: string;
  claimId: string;
  attemptId: string | null;
  occupant: string;
}

type ClaimOutcome =
  | { ok: true; claimId: string; reused: boolean; outputDir: string; session: string; jobId: string }
  | { ok: false; reason: string };

export interface PacketRebuild { available: boolean; reason?: string; transcriptPath?: string }

/** A later lookup by exact job and session: a fresh claim with its release command, or why not and what the same-session rebuild has. */
export type PacketLookup =
  | { ok: true; claimId: string; reused: boolean; outputDir: string; session: string; jobId: string; release: string }
  | { ok: false; reason: string; rebuild: PacketRebuild };

export interface PacketPreview {
  enabled: boolean;
  limit: number | null;
  roots: string[];
  eligibleCount: number;
  eligibleBytes: number;
  /** True when a folder or file could not be read, so the byte total leaves it out. */
  bytesPartial: boolean;
  bytesKind: string;
  sessions: Record<string, { eligible: Array<{ jobId: string; bytes: number; partial?: boolean }>; kept: Array<{ jobId: string; reason: string }>; overLimit: boolean }>;
  notCovered: Array<{ path: string; reason: string }>;
}

export interface PacketApplyResult {
  removed: Array<{ session: string; jobId: string }>;
  skipped: Array<{ session: string; jobId: string; reason: string }>;
  overLimit: string[];
}

interface RetentionModule {
  claimForMarker(input: { home: string; marker: Record<string, unknown>; attemptId: string | null; occupant: string; reader: string }): ClaimOutcome | null;
  claimLatest(input: { home: string; session: string; attemptId: string | null; occupant: string; reader: string }): ClaimOutcome;
  releaseClaim(input: { home: string; session: string; jobId: string; claimId: string; attemptId: string | null; occupant: string }): { ok: boolean; reason?: string; already?: boolean };
  validIdentity(session: unknown, jobId: unknown): boolean;
  lookupPacket(input: { home: string; session: string; jobId: string; attemptId: string | null; occupant: string; reader?: string }): PacketLookup;
  releaseCommand(claim: PacketRetentionClaim): string;
  preview(input: { home: string; limit?: number | null }): PacketPreview;
  apply(input: { home: string; limit?: number | null }): PacketApplyResult;
}

let loaded: RetentionModule | null | undefined;

/** The shared module, or null when it cannot load. A restore then gets the "unknown" answer (transcript rebuild); a packet nobody could hold is never handed out. */
export function packetRetention(): RetentionModule | null {
  if (loaded === undefined) {
    try {
      loaded = createRequire(import.meta.url)("../../assets/plugins/openrig-core/hooks/scripts/packet-retention.cjs") as RetentionModule;
    } catch {
      loaded = null;
    }
  }
  return loaded;
}

/** What a restore request says about the packet it holds for the agent. */
export type RestorePacketClaim =
  | { source: "marker" | "latest"; outputDir: string; session: string; jobId: string; release: string }
  | { refused: string };

function sanitizeKey(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.@-]/g, "_");
}

/**
 * Take the daemon's claim before the restore request names a packet. The marker the PreCompact hook wrote decides which
 * packet; with no marker the session's newest published packet is the one the request would send the agent looking for.
 * Only established absence returns null and leaves the request as it always was: a marker the hook gave no build (manual or
 * older), or a session with no packet records at all. Anything that could not be inspected (the module, the marker, the job
 * folder, a record) is { refused: "unknown" }: the agent rebuilds from the transcript, and no packet path is handed out unheld.
 * A retry of the same restore stage (same attempt, same occupant) gets its claim back.
 */
export function claimRestorePacket(input: {
  openrigHome: string;
  sessionName: string;
  attemptId: string | null;
  occupantGeneration: string | null;
}): RestorePacketClaim | null {
  const retention = packetRetention();
  if (!retention) return { refused: "unknown" };
  const session = sanitizeKey(input.sessionName);
  const occupant = `${input.sessionName}#${input.occupantGeneration ?? "unknown"}`;
  const base = { home: input.openrigHome, attemptId: input.attemptId, occupant, reader: "enforcer" };
  let marker: Record<string, unknown> | null = null;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(input.openrigHome, "compaction", "restore-pending", `${session}.json`), "utf8"));
  } catch (error) {
    // No marker is established absence; one that is there and cannot be read says nothing about which packet it names.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return { refused: "unknown" };
  }
  let outcome: ClaimOutcome | null;
  let source: "marker" | "latest";
  try {
    if (marker && typeof marker === "object") {
      outcome = retention.claimForMarker({ ...base, marker });
      source = "marker";
    } else {
      outcome = retention.claimLatest({ ...base, session });
      source = "latest";
      if (!outcome.ok && outcome.reason === "no-packet") return null;
    }
  } catch {
    return { refused: "unknown" };
  }
  if (!outcome) return null;
  if (!outcome.ok) return { refused: outcome.reason };
  return {
    source,
    outputDir: outcome.outputDir,
    session: outcome.session,
    jobId: outcome.jobId,
    release: retention.releaseCommand({ session: outcome.session, jobId: outcome.jobId, claimId: outcome.claimId, attemptId: input.attemptId, occupant }),
  };
}

/**
 * #5231: release the claim the enforcer took for an attempt's restore request, when that request is superseded before it
 * was written to the seat: nobody will run its release command, and an open claim keeps the packet from cleanup. The claim
 * is found the way claimRestorePacket finds it (the same attempt and occupant get their claim back), then released. Best
 * effort: anything that can't be read or released is left as it is.
 */
export function releaseRestorePacketClaim(input: {
  openrigHome: string;
  sessionName: string;
  attemptId: string | null;
  occupantGeneration: string | null;
}): "released" | "none" | "unknown" {
  const retention = packetRetention();
  if (!retention || !input.attemptId) return "unknown";
  const session = sanitizeKey(input.sessionName);
  const occupant = `${input.sessionName}#${input.occupantGeneration ?? "unknown"}`;
  const base = { home: input.openrigHome, attemptId: input.attemptId, occupant, reader: "enforcer" };
  try {
    let marker: Record<string, unknown> | null = null;
    try {
      marker = JSON.parse(fs.readFileSync(path.join(input.openrigHome, "compaction", "restore-pending", `${session}.json`), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return "unknown";
    }
    const outcome = marker && typeof marker === "object" ? retention.claimForMarker({ ...base, marker }) : retention.claimLatest({ ...base, session });
    if (!outcome || !outcome.ok) return "none";
    const released = retention.releaseClaim({ home: input.openrigHome, session: outcome.session, jobId: outcome.jobId,
      claimId: outcome.claimId, attemptId: input.attemptId, occupant });
    return released.ok ? "released" : "unknown";
  } catch {
    return "unknown";
  }
}
