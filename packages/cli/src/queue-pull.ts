import type { CrossHostResult, RunCrossHostCommandOpts } from "./cross-host-executor.js";
import type { HostEntry, HostRegistryLoadResult, SshHostEntry } from "./host-registry.js";

/**
 * #3269 — `rig queue pull`: this host collects the queue rows that its registered SSH senders staged for it. This host
 * opens every connection; a sender never reaches back. Each opted-in entry (queue_pull: true) is pulled on its own, at
 * the same time as the others, so an unreachable, older or failing sender is reported and the others carry on.
 *
 * Per entry: list what is staged for this host there (`rig queue staged --for <name> --json`, over the entry's own SSH
 * access), accept each item into the local queue (the daemon's /api/queue/pull/accept: ordinary create plus a receipt
 * in one transaction), then acknowledge only the accepted ones back to that entry (`rig queue staged-ack`). An item
 * that isn't accepted is never acknowledged, so it stays staged on its sender.
 */

export const QUEUE_PULL_PROTOCOL = "openrig.queue-pull/v1";
/** How long one sender's listing or acknowledgement may take, so a sender that connects and then hangs is reported and
 *  the pull ends. */
export const PULL_LIST_TIMEOUT_MS = 120_000;
export const PULL_ACK_TIMEOUT_MS = 60_000;

export interface QueuePullDeps {
  loadRegistry: () => HostRegistryLoadResult;
  crossHostRun: (host: HostEntry, argv: readonly string[], opts?: RunCrossHostCommandOpts) => Promise<CrossHostResult>;
  /** This host's own id: the name a sender knows it by unless the entry sets queue_pull_as. */
  selfHostId: () => Promise<string | undefined>;
  /** POST /api/queue/pull/accept on this host's daemon. */
  accept: (body: Record<string, unknown>) => Promise<{ status: number; data: unknown }>;
}

export type PullItemOutcome = "accepted" | "already-accepted" | "conflict" | "refused";

export interface PullItemReport {
  remoteQitemId: string;
  outcome: PullItemOutcome;
  localQitemId?: string;
  /** For conflict and refused: why it wasn't acknowledged. It stays staged on the sender. */
  reason?: string;
  acked: boolean;
}

export type PullEntryOutcome = "pulled" | "unreachable" | "unsupported" | "failed";

export interface PullEntryReport {
  entry: string;
  target: string;
  /** The name this host was listed under on the sender. */
  receiver: string | null;
  outcome: PullEntryOutcome;
  /** The sender's own id, as it reported it (provenance only). */
  senderHostId: string | null;
  /** The entry declares a hostId the sender didn't report: delivery goes on; the entry needs checking. */
  configFinding?: string;
  listed: number;
  accepted: number;
  alreadyAccepted: number;
  acked: number;
  items: PullItemReport[];
  error?: string;
}

export interface QueuePullReport {
  ok: boolean;
  entries: PullEntryReport[];
}

interface ListedItem {
  qitemId: string;
  digest: string;
  payload: unknown;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function remoteErrorCode(result: CrossHostResult): string | undefined {
  if (result.ok || !("stdout" in result)) return undefined;
  const parsed = parseJson(result.stdout.trim()) as { error?: unknown } | undefined;
  return typeof parsed?.error === "string" ? parsed.error : undefined;
}

function failureText(result: CrossHostResult): string {
  if (result.ok) return "";
  if ("sshStderr" in result) return result.sshStderr.trim() || result.failedStep;
  return (result.stderr.trim() || result.stdout.trim() || `remote exit ${result.remoteExitCode}`).split("\n").slice(-3).join(" ");
}

/** What a failed remote command means for this entry. A sender whose rig predates staging is "unsupported". */
function classifyRemoteFailure(result: CrossHostResult): { outcome: PullEntryOutcome; error: string } {
  if (result.ok) return { outcome: "failed", error: "" };
  if (result.failedStep === "ssh-unreachable" || result.failedStep === "permission-gate") {
    return { outcome: "unreachable", error: `${result.failedStep}: ${failureText(result)}` };
  }
  if (result.failedStep === "remote-daemon-unreachable") {
    return { outcome: "unreachable", error: `the sender's daemon is not running: ${failureText(result)}` };
  }
  const code = remoteErrorCode(result);
  const text = "stderr" in result ? `${result.stderr}\n${result.stdout}` : "";
  if (code === "pull_staging_unsupported" || /unknown command 'staged(-ack)?'/.test(text)) {
    return { outcome: "unsupported", error: "the sender's OpenRig does not support pull staging; nothing there was cleared" };
  }
  return { outcome: "failed", error: `${result.failedStep}: ${failureText(result)}` };
}

async function pullEntry(deps: QueuePullDeps, entry: SshHostEntry, selfId: string | undefined): Promise<PullEntryReport> {
  const report: PullEntryReport = {
    entry: entry.id, target: entry.target, receiver: entry.queue_pull_as ?? selfId ?? null, outcome: "pulled",
    senderHostId: null, listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0, items: [],
  };
  if (!report.receiver) {
    return { ...report, outcome: "failed", error: "this host's id is unknown, so the sender can't tell which rows are for it; set queue_pull_as on the entry" };
  }
  const listing = await deps.crossHostRun(entry, ["rig", "queue", "staged", "--for", report.receiver, "--json"], { timeoutMs: PULL_LIST_TIMEOUT_MS });
  if (!listing.ok) return { ...report, ...classifyRemoteFailure(listing) };
  const parsed = parseJson(listing.stdout.trim()) as { protocol?: unknown; senderHostId?: unknown; items?: unknown } | undefined;
  if (!parsed || parsed.protocol !== QUEUE_PULL_PROTOCOL || !Array.isArray(parsed.items)) {
    return { ...report, outcome: "unsupported", error: "the sender's answer is not a queue pull listing; nothing there was cleared" };
  }
  report.senderHostId = typeof parsed.senderHostId === "string" ? parsed.senderHostId : null;
  if (entry.hostId !== undefined && report.senderHostId !== entry.hostId) {
    report.configFinding = `entry '${entry.id}' declares hostId '${entry.hostId}', but the sender reported '${report.senderHostId ?? "no id"}'; items are still delivered and attributed to '${entry.id}'`;
  }
  const wellFormed = (i: unknown): i is ListedItem => !!i && typeof i === "object"
    && typeof (i as ListedItem).qitemId === "string" && typeof (i as ListedItem).digest === "string";
  const items = (parsed.items as unknown[]).filter(wellFormed);
  report.listed = parsed.items.length;
  // An item without an id or digest can't be accepted or acknowledged: it's reported, never dropped quietly.
  for (const bad of (parsed.items as unknown[]).filter((i) => !wellFormed(i))) {
    const id = bad && typeof bad === "object" && typeof (bad as { qitemId?: unknown }).qitemId === "string" ? (bad as { qitemId: string }).qitemId : "(no id)";
    report.items.push({ remoteQitemId: id, outcome: "refused", reason: "the sender listed it without an id or digest", acked: false });
  }

  const acks: Array<{ qitemId: string; digest: string; localQitemId: string }> = [];
  for (const item of items) {
    let res: { status: number; data: unknown };
    try {
      res = await deps.accept({ entry: entry.id, senderHostId: report.senderHostId, item: { qitemId: item.qitemId, digest: item.digest, payload: item.payload } });
    } catch (err) {
      report.items.push({ remoteQitemId: item.qitemId, outcome: "refused", reason: `local daemon: ${(err as Error).message}`, acked: false });
      continue;
    }
    const data = (res.data ?? {}) as { outcome?: unknown; localQitemId?: unknown; message?: unknown; error?: unknown };
    const localQitemId = typeof data.localQitemId === "string" ? data.localQitemId : undefined;
    if (res.status < 300 && (data.outcome === "accepted" || data.outcome === "already-accepted") && localQitemId) {
      if (data.outcome === "accepted") report.accepted += 1;
      else report.alreadyAccepted += 1;
      report.items.push({ remoteQitemId: item.qitemId, outcome: data.outcome, localQitemId, acked: false });
      acks.push({ qitemId: item.qitemId, digest: item.digest, localQitemId });
    } else if (data.outcome === "conflict") {
      report.items.push({ remoteQitemId: item.qitemId, outcome: "conflict", ...(localQitemId ? { localQitemId } : {}),
        reason: typeof data.message === "string" ? data.message : "conflict", acked: false });
    } else {
      const reason = [data.error, data.message].filter((v) => typeof v === "string").join(": ") || `HTTP ${res.status}`;
      report.items.push({ remoteQitemId: item.qitemId, outcome: "refused", reason, acked: false });
    }
  }

  if (acks.length > 0) {
    const ack = await deps.crossHostRun(entry, ["rig", "queue", "staged-ack", "--for", report.receiver, "--json"], { stdin: JSON.stringify({ acks }), timeoutMs: PULL_ACK_TIMEOUT_MS });
    if (!ack.ok) {
      const failed = classifyRemoteFailure(ack);
      return { ...report, outcome: "failed", error: `accepted here, but the acknowledgement failed (${failed.error}); the next pull acknowledges again without a second row` };
    }
    const results = (parseJson(ack.stdout.trim()) as { results?: unknown } | undefined)?.results;
    const cleared = new Set(Array.isArray(results)
      ? results.filter((r) => r && typeof r === "object" && ["accepted", "already-accepted"].includes((r as { outcome?: string }).outcome ?? ""))
        .map((r) => (r as { qitemId: string }).qitemId)
      : []);
    for (const item of report.items) {
      if (cleared.has(item.remoteQitemId)) {
        item.acked = true;
        report.acked += 1;
      }
    }
  }
  const unsettled = report.items.some((i) => i.outcome === "conflict" || i.outcome === "refused" || ((i.outcome === "accepted" || i.outcome === "already-accepted") && !i.acked));
  if (unsettled) report.error = "some items were not accepted or not acknowledged; they stay staged on the sender";
  return report;
}

export async function runQueuePull(deps: QueuePullDeps, opts: { hosts?: readonly string[] } = {}): Promise<QueuePullReport | { ok: false; error: string }> {
  const loaded = deps.loadRegistry();
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const optedIn = loaded.registry.hosts.filter((h): h is SshHostEntry => h.transport === "ssh" && h.queue_pull === true);
  let selected = optedIn;
  if (opts.hosts && opts.hosts.length > 0) {
    const missing = opts.hosts.filter((id) => !optedIn.some((h) => h.id === id));
    if (missing.length > 0) {
      return { ok: false, error: `not an ssh entry with queue_pull: true: ${missing.join(", ")}. Opt an entry in with: rig host edit <id> --queue-pull` };
    }
    selected = optedIn.filter((h) => opts.hosts!.includes(h.id));
  }
  if (selected.length === 0) {
    return { ok: false, error: "no ssh entry in hosts.yaml has queue_pull: true. Opt a sender in with: rig host edit <id> --queue-pull" };
  }
  const selfId = selected.every((h) => h.queue_pull_as) ? undefined : await deps.selfHostId().catch(() => undefined);
  const entries = await Promise.all(selected.map((entry) => pullEntry(deps, entry, selfId).catch((err: unknown): PullEntryReport => ({
    entry: entry.id, target: entry.target, receiver: entry.queue_pull_as ?? selfId ?? null, outcome: "failed", senderHostId: null,
    listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0, items: [], error: (err as Error).message,
  }))));
  return { ok: entries.every((e) => e.outcome === "pulled" && !e.error), entries };
}

/** One line per entry, then one per item that needs attention. */
export function formatQueuePullReport(report: QueuePullReport): string {
  const lines: string[] = [];
  for (const e of report.entries) {
    const head = e.outcome === "pulled"
      ? `${e.entry}: listed ${e.listed}, accepted ${e.accepted}, already here ${e.alreadyAccepted}, acknowledged ${e.acked}`
      : `${e.entry}: ${e.outcome}`;
    lines.push(e.error ? `${head} (${e.error})` : head);
    if (e.configFinding) lines.push(`  configuration: ${e.configFinding}`);
    for (const i of e.items) {
      if (i.outcome === "accepted" || i.outcome === "already-accepted") {
        lines.push(`  ${i.remoteQitemId} -> ${i.localQitemId}${i.outcome === "already-accepted" ? " (already here)" : ""}${i.acked ? "" : ", not acknowledged yet"}`);
      } else {
        lines.push(`  ${i.remoteQitemId}: ${i.outcome}: ${i.reason ?? ""}`);
      }
    }
  }
  return lines.join("\n");
}
