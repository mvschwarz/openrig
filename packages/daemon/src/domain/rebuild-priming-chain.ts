import { join } from "node:path";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { listRecapChain, RECAP_FILENAME, resolveSeatRecapDirectory, snapshotRecapHistory, type RecapChainEntry } from "./context-packs/seat-recap-store.js";
import { parseSessionName } from "./session-name.js";
import { SettingsStore } from "./user-settings/settings-store.js";

/**
 * OPR.0.5.5.5 (fix round B3) — THE production rebuild priming chain, extracted
 * from the seat route inline so the route and the tests consume ONE
 * implementation. Trust-precedence order is explicit and pinned:
 *
 *   1. current authored `RECAP.md` (highest trust);
 *   2. `LEARNED.md` (seat lineage lessons);
 *   3. the latest restore packet, when the compaction seam's seat-keyed
 *      restore-pending marker names one (its label carries a "read if needed"
 *      hint when the marker's `createdAt` is strictly earlier than the current
 *      RECAP.md file's mtime — same place, same kind, never optional);
 *   4. superseded recap chain, newest first, marked `optional`: the briefing
 *      lists these as history to read only when needed, not as required reading.
 *
 * With retention enabled the builder snapshots superseded recaps for an active rebuild and declares
 * the artifact addresses; the handover service existence-filters
 * them (a declared-but-missing address is recorded as a named GAP, never
 * silently dropped). An unparseable seat ref is a NAMED empty chain, never a
 * guess.
 */
export type RebuildPrimingChain =
  | { artifacts: Array<{ address: string; label: string; optional?: true }>; historyGap?: string; packetGap?: string }
  | { emptyReason: string };

export interface RebuildPredecessorIdentity {
  sessionId: string | null;
  transcriptPath: string | null;
}

export async function buildRebuildPrimingChain(
  seatRef: string,
  opts: { topologyRoot: string; openrigHome: string },
  generation?: string | null,
  predecessor?: RebuildPredecessorIdentity,
): Promise<RebuildPrimingChain> {
  const parsed = parseSessionName(seatRef);
  if (parsed.kind !== "canonical") {
    return { emptyReason: `seat ref '${seatRef}' did not parse as canonical <seat>@<rig> — no durable chain resolved, never guessed` };
  }
  const seatDir = join(opts.topologyRoot, "rigs", parsed.rig, "seats", parsed.member);
  const recapPath = join(seatDir, RECAP_FILENAME);
  let history: RecapChainEntry[] = [];
  let historyGap: string | undefined;
  try {
    if (generation === undefined || new SettingsStore().resolveOne("retention.recaps_keep").value === 0) {
      history = listRecapChain(seatDir);
    } else if (generation === null) {
      if (listRecapChain(seatDir).length > 0) historyGap = "Superseded recap history was omitted because the rebuild could not reserve an occupant generation for its history snapshot.";
    } else if (existsSync(seatDir)) {
      const checked = resolveSeatRecapDirectory({ topologyRoot: opts.topologyRoot, rig: parsed.rig, seat: parsed.member });
      history = await snapshotRecapHistory(checked, generation);
    }
  } catch (error) {
    historyGap = `Superseded recap history could not be resolved: ${error instanceof Error ? error.message : String(error)}`;
  }
  const packet = restorePacketLeg(seatRef, opts.openrigHome, recapPath, predecessor);
  const artifacts = [
    { address: recapPath, label: "authored seat recap (highest trust)" },
    { address: join(seatDir, "LEARNED.md"), label: "seat lineage lessons" },
    ...packet.artifacts,
    ...history.reverse().map((entry, index) => ({
      address: entry.path,
      label: `superseded recap (${index + 1} generation${index === 0 ? "" : "s"} back)`,
      optional: true as const,
    })),
  ];
  return { artifacts, ...(historyGap ? { historyGap } : {}), ...(packet.gap ? { packetGap: packet.gap } : {}) };
}

/**
 * The latest restore packet, read from the compaction seam's seat-keyed
 * restore-pending marker (`$OPENRIG_HOME/compaction/restore-pending/
 * <sanitized-session>.json`, written by the shipped precompact hook). The
 * marker's `outputDir` IS the packet address recorded by the production
 * writer — nothing here invents a format or guesses a path.
 *
 * - valid marker naming the departing conversation → the packet dir is declared
 *   (a gone dir becomes a NAMED gap at the service's existence filter);
 * - foreign or unidentified marker → omit the packet and report a gap;
 * - marker present but unparseable/invalid → the marker file ITSELF is
 *   declared with an honest invalid label — named, never fabricated;
 * - no marker → no packet leg (the rest of the chain stands alone).
 */
function restorePacketLeg(seatRef: string, openrigHome: string, recapPath: string,
  predecessor?: RebuildPredecessorIdentity): { artifacts: Array<{ address: string; label: string }>; gap?: string } {
  // Same sanitization the precompact hook applies when writing the marker key.
  const key = seatRef.replace(/[^a-zA-Z0-9_.@-]/g, "_");
  const markerPath = join(openrigHome, "compaction", "restore-pending", `${key}.json`);
  if (!existsSync(markerPath)) return { artifacts: [] };
  let marker: { outputDir?: unknown; createdAt?: unknown; sessionId?: unknown; transcriptPath?: unknown } | null;
  try {
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    return { artifacts: [{ address: markerPath, label: "restore-pending marker present but INVALID (unparseable) — packet address unavailable; inspect the marker itself" }] };
  }
  const outputDir = typeof marker?.outputDir === "string" ? marker.outputDir.trim() : "";
  if (!marker || !outputDir) {
    return { artifacts: [{ address: markerPath, label: "restore-pending marker present but INVALID (no packet address) — inspect the marker itself" }] };
  }
  // Same premise as compaction-restore-bridge: a recorded transcript takes precedence over the
  // session id. Rebuild has no deliver-once legacy assumption: an unidentified packet is a gap.
  const transcript = typeof marker.transcriptPath === "string" ? marker.transcriptPath.trim() : "";
  const session = typeof marker.sessionId === "string" ? marker.sessionId.trim() : "";
  const expected = transcript ? predecessor?.transcriptPath : predecessor?.sessionId;
  const recorded = transcript || session;
  if (!recorded || !expected) return { artifacts: [], gap: `Restore packet ${outputDir} omitted: predecessor identity could not be established from ${markerPath}.` };
  if (recorded !== expected) return { artifacts: [], gap: `Restore packet ${outputDir} omitted: its marker does not name the departing predecessor (${markerPath}).` };
  const createdAt = typeof marker.createdAt === "string" ? ` (marker created ${marker.createdAt})` : "";
  const hint = markerPredatesRecapFile(marker.createdAt, recapPath) ? ` — ${PACKET_PREDATES_RECAP_HINT}` : "";
  return { artifacts: [{ address: outputDir, label: `latest restore packet from the compaction seam${createdAt}${hint}` }] };
}

/**
 * #4324: the hint the briefing keys off. It names what was compared (marker
 * `createdAt` vs the current RECAP.md file's mtime) — file metadata, not
 * content age — so it never claims the packet is stale or covered.
 */
export const PACKET_PREDATES_RECAP_HINT = "packet marker predates this recap file's recorded modification time; read if needed";

// ISO 8601 with an explicit offset; a zoneless time is ambiguous and never compared.
const ISO_WITH_OFFSET = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):?(\d{2}))$/i;

function parseInstant(value: unknown): bigint | null {
  if (typeof value !== "string") return null;
  const match = ISO_WITH_OFFSET.exec(value.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s = "0", frac = "", , sign, oh = "0", om = "0"] = match;
  const parts = [y, mo, d, h, mi, s].map(Number) as [number, number, number, number, number, number];
  const [year, month, day, hour, minute, second] = parts;
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59 || Number(oh) > 23 || Number(om) > 59) return null;
  const local = Date.UTC(year, month - 1, day, hour, minute, second);
  // Reject rolled-over calendar dates (e.g. Feb 30) instead of guessing.
  if (new Date(local).getUTCDate() !== day) return null;
  const fractionNs = BigInt(frac.padEnd(9, "0"));
  const offset = !sign ? 0 : (sign === "-" ? -1 : 1) * (Number(oh) * 60 + Number(om)) * 60_000;
  // Keep all nine fractional digits: epoch milliseconds as Number would round
  // a marker one nanosecond before the recap's mtime up to the same instant.
  return BigInt(local - offset) * 1_000_000n + fractionNs;
}

/** True only when both times are readable and the marker is strictly earlier. */
function markerPredatesRecapFile(createdAt: unknown, recapPath: string): boolean {
  const markerNs = parseInstant(createdAt);
  if (markerNs === null) return false;
  try {
    accessSync(recapPath, constants.R_OK);
    const stat = statSync(recapPath, { bigint: true });
    return stat.isFile() && markerNs < stat.mtimeNs;
  } catch {
    return false;
  }
}
