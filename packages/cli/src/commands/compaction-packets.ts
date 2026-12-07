import { Command } from "commander";
import { DaemonClient, terminalAuthHeaders } from "../client.js";
import { getDaemonStatus, getDaemonUrl, type LifecycleDeps } from "../daemon-lifecycle.js";
import { daemonMayAnswer } from "../daemon-reachability.js";
import { realDeps } from "./daemon.js";

export interface CompactionPacketsDeps {
  lifecycleDeps: LifecycleDeps;
  clientFactory: (url: string) => DaemonClient;
}

interface PreviewData {
  enabled: boolean;
  limit: number | null;
  roots: string[];
  eligibleCount: number;
  eligibleBytes: number;
  bytesPartial?: boolean;
  bytesKind: string;
  sessions: Record<string, { eligible: Array<{ jobId: string; bytes: number }>; kept: Array<{ jobId: string; reason: string }>; overLimit: boolean }>;
  notCovered: Array<{ path: string; reason: string }>;
}

interface ApplyData {
  removed: Array<{ session: string; jobId: string }>;
  skipped: Array<{ session: string; jobId: string; reason: string }>;
  overLimit: string[];
}

function limitArg(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error("--limit must be a whole number of 1 or more");
  return n;
}

/**
 * #4249: `rig compaction-packets` — the restore packets OpenRig's PreCompact hook leaves behind.
 * `preview` and `apply` are the opt-in per-session count limit (nothing runs on its own, there is no default and
 * no standing setting); `release` ends a hold a restore took on one packet. All three go through the daemon.
 */
export function compactionPacketsCommand(depsOverride?: CompactionPacketsDeps): Command {
  const cmd = new Command("compaction-packets")
    .description("Restore packets the PreCompact hook made: preview or apply an opt-in per-session count limit, and release a hold");

  const getDepsF = (): CompactionPacketsDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  async function call<T>(path: string, body: Record<string, unknown>): Promise<{ status: number; data: T & Record<string, unknown> } | null> {
    const deps = getDepsF();
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonMayAnswer(status)) {
      console.error("Daemon is not running. Start it with: rig daemon start");
      process.exitCode = 1;
      return null;
    }
    const client = deps.clientFactory(getDaemonUrl(status));
    return await client.post<T & Record<string, unknown>>(path, body, { headers: terminalAuthHeaders() });
  }

  function refused(res: { status: number; data: Record<string, unknown> }, json: boolean | undefined): boolean {
    if (res.status < 400) return false;
    if (json) console.log(JSON.stringify(res.data));
    else console.error(String(res.data["message"] ?? res.data["error"] ?? res.data["reason"] ?? `failed (HTTP ${res.status})`));
    process.exitCode = res.status >= 500 ? 2 : 1;
    return true;
  }

  cmd.command("preview")
    .description("Show what a per-session limit would remove, and why every other packet is kept. Removes nothing.")
    .option("--limit <n>", "Newest packets to keep per session (a whole number of 1 or more); without it the limit is off", limitArg)
    .option("--json", "JSON output for agents")
    .action(async (opts: { limit?: number; json?: boolean }) => {
      const res = await call<PreviewData>("/api/compaction/packets/preview", opts.limit === undefined ? {} : { limit: opts.limit });
      if (!res || refused(res, opts.json)) return;
      if (opts.json) { console.log(JSON.stringify(res.data)); return; }
      const d = res.data as unknown as PreviewData;
      if (!d.enabled) { console.log("No limit given: nothing would be removed. Pass --limit <n> to see what a limit would do."); return; }
      console.log(`With --limit ${d.limit}: ${d.eligibleCount} packet(s) would be removed, about ${d.eligibleBytes} bytes of file size${d.bytesPartial ? " (partial: some folders could not be read, so the true size is larger)" : ""} (not disk space freed).`);
      console.log(`Packet folders covered: ${d.roots.length ? d.roots.join(", ") : "none"}.`);
      for (const [session, s] of Object.entries(d.sessions)) {
        if (s.eligible.length || s.overLimit) console.log(`${session}: remove ${s.eligible.length}${s.overLimit ? "; still over the limit because the rest are held or protected" : ""}`);
        const reasons = new Map<string, number>();
        for (const k of s.kept) reasons.set(k.reason, (reasons.get(k.reason) ?? 0) + 1);
        if (reasons.size) console.log(`  kept: ${[...reasons].map(([r, n]) => `${n} ${r}`).join(", ")}`);
      }
      if (d.notCovered.length) console.log(`Left alone, not made by the hook: ${d.notCovered.length} item(s) (see --json).`);
    });

  cmd.command("apply")
    .description("Remove what the limit selects, checking each packet again first. Needs an explicit --limit: there is no default.")
    .requiredOption("--limit <n>", "Newest packets to keep per session (a whole number of 1 or more)", limitArg)
    .option("--json", "JSON output for agents")
    .action(async (opts: { limit: number; json?: boolean }) => {
      const res = await call<ApplyData>("/api/compaction/packets/apply", { limit: opts.limit });
      if (!res || refused(res, opts.json)) return;
      if (opts.json) { console.log(JSON.stringify(res.data)); return; }
      const d = res.data as unknown as ApplyData;
      console.log(`Removed ${d.removed.length} packet(s); skipped ${d.skipped.length} that changed or are held.`);
      for (const s of d.skipped) console.log(`  kept ${s.session} ${s.jobId}: ${s.reason}`);
      if (d.overLimit.length) console.log(`Still over the limit (held or protected packets are never removed): ${d.overLimit.join(", ")}`);
    });

  cmd.command("claim")
    .description("Hold one packet by its exact job and session before reading it, when a map, a note or a quoted path points at it. Prints the release command, or says the packet is gone and what the transcript rebuild has.")
    .requiredOption("--session <session>", "Session key the packet was filed under")
    .requiredOption("--job <jobId>", "The packet build's job id")
    .requiredOption("--occupant <occupant>", "The occupant that will read it")
    .option("--attempt <attemptId>", "The attempt, when there is one")
    .option("--json", "JSON output for agents")
    .action(async (opts: { session: string; job: string; occupant: string; attempt?: string; json?: boolean }) => {
      const res = await call<Record<string, unknown>>("/api/compaction/packets/claim", {
        session: opts.session, jobId: opts.job, occupant: opts.occupant, attemptId: opts.attempt === undefined || opts.attempt === "" ? null : opts.attempt,
      });
      if (!res) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }
      if (res.status < 400) {
        console.log(`Held: ${String(res.data["outputDir"])}`);
        console.log(`When your last lookup is done, release it: ${String(res.data["release"])}`);
        return;
      }
      const lookedUp = res.data["rebuild"];
      if (!lookedUp || typeof lookedUp !== "object") {
        // No lookup result came back (the module could not load, or the request was not accepted): nothing was checked, so the
        // transcript rebuild's source is not known either way.
        console.error(`The check could not run (${String(res.data["error"] ?? `HTTP ${res.status}`)}${typeof res.data["message"] === "string" ? `: ${res.data["message"]}` : ""}): nothing is held, so do not read the packet.`);
        console.error(res.status >= 500
          ? "Retry the same claim command after the daemon is back up (rig daemon status); until then restore from the transcript rebuild and say the packet was not checked."
          : "Retry the claim with the exact --session, --job and --occupant from the restore request or the map; until then restore from the transcript rebuild and say the packet was not checked.");
        process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }
      const rebuild = lookedUp as { available?: boolean; reason?: string; transcriptPath?: string };
      console.error(`Packet not available (${String(res.data["reason"] ?? res.data["error"] ?? `HTTP ${res.status}`)}): nothing is held, so do not read it.`);
      if (rebuild.available && rebuild.transcriptPath) console.error(`Rebuild from the same session's transcript instead: ${rebuild.transcriptPath} (claude-compaction-restore skill).`);
      else console.error(`Partial recovery only: the transcript rebuild has no usable source (${rebuild.reason ?? "unknown"}). Say so in your restore report.`);
      process.exitCode = res.status >= 500 ? 2 : 1;
    });

  cmd.command("release")
    .description("End the hold a restore took on one packet, after its audit and last lookup. Use the command the restore request gave you.")
    .requiredOption("--session <session>", "Session key the packet was filed under")
    .requiredOption("--job <jobId>", "The packet build's job id")
    .requiredOption("--claim <claimId>", "The hold to end")
    .requiredOption("--attempt <attemptId>", "The attempt the hold was taken for (empty when it had none)")
    .requiredOption("--occupant <occupant>", "The occupant the hold was taken for")
    .option("--json", "JSON output for agents")
    .action(async (opts: { session: string; job: string; claim: string; attempt: string; occupant: string; json?: boolean }) => {
      const res = await call<Record<string, unknown>>("/api/compaction/packets/release", {
        session: opts.session, jobId: opts.job, claimId: opts.claim, attemptId: opts.attempt === "" ? null : opts.attempt, occupant: opts.occupant,
      });
      if (!res) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }
      if (res.status >= 400) {
        const reason = String(res.data["reason"] ?? res.data["error"] ?? `HTTP ${res.status}`);
        // "unknown" is a failed check, not a known outcome: the hold may or may not still be open, so say that, and say to retry.
        if (reason === "unknown") console.error("Not released (unknown): the outcome and the packet's protection could not be confirmed. Run the same release command again.");
        else if (reason === "not-found") console.error("Not released (not-found): that claim was not found. Its hold and the packet's protection could not be confirmed.");
        else console.error(`Not released (${reason}): the hold stays open and the packet stays kept.`);
        process.exitCode = res.status >= 500 ? 2 : 1;
        return;
      }
      console.log(res.data["already"] ? "That hold was already released." : "Released.");
    });

  return cmd;
}
