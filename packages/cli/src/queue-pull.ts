import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CrossHostResult, RunCrossHostCommandOpts } from "./cross-host-executor.js";
import type { HostEntry, HostRegistryLoadResult, SshHostEntry } from "./host-registry.js";
import { getDefaultOpenRigPath } from "./openrig-compat.js";

/**
 * #3269 — `rig queue pull`: this host collects the queue rows that its registered SSH senders staged for it. This host
 * opens every connection; a sender never reaches back. Each opted-in entry (queue_pull: true) is pulled on its own, at
 * the same time as the others, so an unreachable, older or failing sender is reported and the others carry on.
 *
 * Per entry, one page at a time: list what is staged for this host there (`rig queue staged --for <name> --limit 200
 * [--after <id>] --json`, over the entry's own SSH access), accept each item into the local queue (the daemon's
 * /api/queue/pull/accept: ordinary create plus a receipt in one transaction), then acknowledge only that page's accepted
 * items back to that entry (`rig queue staged-ack`). An item that isn't accepted is never acknowledged, so it stays
 * staged on its sender; the next page starts after it, so items this host keeps refusing never hide newer ones.
 *
 * One pull takes at most PULL_MAX_PAGES pages from an entry. When it stops before the end of the listing, it remembers
 * where (per entry and receiver name, in queue-pull-cursors.json in this home), and the next pull starts there. A pull
 * that reaches the end forgets it, so the next one starts from the first page again and retries what was refused.
 * However long a refused prefix is, repeated pulls reach the items after it.
 *
 * Every item is accepted into the daemon this command reached, so a pull runs only when that daemon is this home's
 * own: the registry and the receiver name come from this home, and a sender clears what that daemon accepted.
 */

export const QUEUE_PULL_PROTOCOL = "openrig.queue-pull/v1";
/** How long one sender's listing or acknowledgement may take, so a sender that connects and then hangs is reported and
 *  the pull ends. */
export const PULL_LIST_TIMEOUT_MS = 120_000;
export const PULL_ACK_TIMEOUT_MS = 60_000;
/** Items per listing page, and how many pages one pull takes from one sender before it stops and says so. */
export const PULL_PAGE_LIMIT = 200;
export const PULL_MAX_PAGES = 50;

/** Where the last pull of an entry stopped: the listing cursor its next pull starts after. Either call may throw. */
export interface PullCursorStore {
  get: (entry: string, receiver: string) => string | undefined;
  /** undefined forgets the entry's cursor. */
  set: (entry: string, receiver: string, after: string | undefined) => void;
}

export function defaultPullCursorPath(): string {
  return getDefaultOpenRigPath("queue-pull-cursors.json");
}

interface PullCursorFile {
  version: 1;
  cursors: Record<string, { receiver: string; after: string }>;
}

function readCursorFile(path: string): PullCursorFile {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, cursors: {} };
    throw err;
  }
  const parsed = JSON.parse(text) as Partial<PullCursorFile> | null;
  if (!parsed || parsed.version !== 1 || !parsed.cursors || typeof parsed.cursors !== "object" || Array.isArray(parsed.cursors)) throw new Error(`${path} is not a pull cursor file`);
  return parsed as PullCursorFile;
}

/** The cursor store in this home. Each write replaces the file through a temp file and a rename. Two pulls running at
 *  once can drop each other's cursor: that pull then starts from an earlier page, which is safe. */
export function filePullCursorStore(path: string = defaultPullCursorPath()): PullCursorStore {
  return {
    get: (entry, receiver) => {
      const saved = readCursorFile(path).cursors[entry];
      return saved && saved.receiver === receiver && typeof saved.after === "string" ? saved.after : undefined;
    },
    set: (entry, receiver, after) => {
      let file: PullCursorFile;
      try {
        file = readCursorFile(path);
      } catch {
        file = { version: 1, cursors: {} }; // an unreadable file is replaced
      }
      if (after === undefined) delete file.cursors[entry];
      else file.cursors[entry] = { receiver, after };
      mkdirSync(dirname(path), { recursive: true });
      const tmp = join(dirname(path), `.queue-pull-cursors.json.tmp-${process.pid}`);
      writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, "utf-8");
      renameSync(tmp, path);
    },
  };
}

export interface QueuePullDeps {
  loadRegistry: () => HostRegistryLoadResult;
  crossHostRun: (host: HostEntry, argv: readonly string[], opts?: RunCrossHostCommandOpts) => Promise<CrossHostResult>;
  /** This host's own id: the name a sender knows it by unless the entry sets queue_pull_as. */
  selfHostId: () => Promise<string | undefined>;
  /** POST /api/queue/pull/accept on this host's daemon. */
  accept: (body: Record<string, unknown>) => Promise<{ status: number; data: unknown }>;
  /** Whether the daemon `accept` reaches is this home's own (DaemonClient.isLocalInstance). Checked before anything else. */
  isLocalDaemon: () => Promise<boolean>;
  /** That daemon's URL, for the refusal message. */
  daemonUrl?: string;
  /** Where each entry's last pull stopped. */
  cursorStore: PullCursorStore;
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
  if (code === "pull_sender_not_local") {
    return { outcome: "failed", error: "the sender account's rig reached a daemon that is not that account's own; nothing there was listed or cleared" };
  }
  if (code === "pull_staging_unsupported" || /unknown command 'staged(-ack)?'|unknown option '--(after|limit)'/.test(text)) {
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
  const notes: string[] = [];
  const receiver = report.receiver;
  // Where the last pull stopped. A store that can't be read means the first page.
  let saved: string | undefined;
  let storeUnread = false;
  try {
    saved = deps.cursorStore.get(entry.id, receiver);
  } catch (err) {
    storeUnread = true;
    notes.push(`couldn't read where the last pull stopped (${(err as Error).message}); listed from the first page`);
  }
  let cursor = saved;
  // The after id of the first page this pull hasn't finished: the next pull starts there. undefined: the first page.
  let resumeAfter: string | undefined;
  const remember = (): void => {
    if (resumeAfter === saved && !storeUnread) return;
    try {
      deps.cursorStore.set(entry.id, receiver, resumeAfter);
    } catch (err) {
      notes.push(`couldn't save where this pull stopped (${(err as Error).message}); the next pull may start from an earlier page`);
    }
  };
  const fail = (outcome: PullEntryOutcome, error: string): PullEntryReport => {
    remember();
    return { ...report, outcome, error: [error, ...notes].join("; ") };
  };
  for (let page = 1; ; page += 1) {
    resumeAfter = cursor;
    const argv = ["rig", "queue", "staged", "--for", receiver, "--limit", String(PULL_PAGE_LIMIT), ...(cursor ? ["--after", cursor] : []), "--json"];
    let listing: CrossHostResult;
    try {
      listing = await deps.crossHostRun(entry, argv, { timeoutMs: PULL_LIST_TIMEOUT_MS });
    } catch (err) {
      const msg = (err as Error).message;
      return page > 1
        ? fail("failed", `the listing after ${cursor} failed (${msg}); the items listed before it were handled`)
        : fail("failed", `the listing failed (${msg}); nothing there was listed or cleared`);
    }
    if (page === 1 && cursor !== undefined && remoteErrorCode(listing) === "pull_cursor_unknown") {
      // The sender no longer knows where the last pull stopped (it was reset, say): this pull lists from the first page.
      notes.push(`the sender doesn't know ${cursor}, where the last pull stopped; listed from the first page`);
      cursor = undefined;
      page -= 1;
      continue;
    }
    const parsed = listing.ok
      ? parseJson(listing.stdout.trim()) as { protocol?: unknown; senderHostId?: unknown; items?: unknown; nextAfter?: unknown } | undefined
      : undefined;
    const usable = !!parsed && parsed.protocol === QUEUE_PULL_PROTOCOL && Array.isArray(parsed.items);
    if (!usable && page > 1) {
      // The earlier pages were accepted and acknowledged; only what follows the cursor waits for the next pull.
      const why = listing.ok ? null : classifyRemoteFailure(listing);
      const detail = !why || why.outcome === "unsupported" ? "the sender's answer is not a queue pull listing" : why.error;
      return fail("failed", `the listing after ${cursor} failed (${detail}); the items listed before it were handled`);
    }
    if (!listing.ok) {
      const why = classifyRemoteFailure(listing);
      return fail(why.outcome, why.error);
    }
    if (!usable) return fail("unsupported", "the sender's answer is not a queue pull listing; nothing there was cleared");
    if (page === 1) {
      report.senderHostId = typeof parsed!.senderHostId === "string" ? parsed!.senderHostId : null;
      if (entry.hostId !== undefined && report.senderHostId !== entry.hostId) {
        report.configFinding = `entry '${entry.id}' declares hostId '${entry.hostId}', but the sender reported '${report.senderHostId ?? "no id"}'; items are still delivered and attributed to '${entry.id}'`;
      }
    } else {
      // The first page's sender is this pull's sender. A page from another one is refused whole; the next pull starts
      // at this page and takes the sender's id from its own first page.
      const pageSender = typeof parsed!.senderHostId === "string" ? parsed!.senderHostId : null;
      if (pageSender !== report.senderHostId) {
        return fail("failed", `page ${page} came from a sender reporting '${pageSender ?? "no id"}', not '${report.senderHostId ?? "no id"}' as the first page did; nothing on it was accepted or acknowledged`);
      }
    }
    const listed = parsed!.items as unknown[];
    report.listed += listed.length;
    const ackFailure = await acceptPage(deps, entry, report, listed);
    if (ackFailure !== undefined) {
      // Paging stops here: the next pull lists this page again and acknowledges it without a second row.
      return fail("failed", `accepted here, but ${ackFailure}; the next pull acknowledges again what the sender still lists, without a second row`);
    }
    // A sender from before paging sends no nextAfter: its one page is the whole pull, as before.
    const next = typeof parsed!.nextAfter === "string" && parsed!.nextAfter !== "" ? parsed!.nextAfter : undefined;
    if (!next) {
      resumeAfter = undefined;
      break;
    }
    resumeAfter = next;
    if (page >= PULL_MAX_PAGES) {
      notes.push(`stopped after ${PULL_MAX_PAGES} pages of ${PULL_PAGE_LIMIT}; more are staged on the sender, and the next pull continues from there`);
      break;
    }
    cursor = next;
  }
  remember();
  const unsettled = report.items.some((i) => i.outcome === "conflict" || i.outcome === "refused" || ((i.outcome === "accepted" || i.outcome === "already-accepted") && !i.acked));
  if (unsettled) notes.unshift("some items were not accepted or not acknowledged; they stay staged on the sender");
  if (notes.length > 0) report.error = notes.join("; ");
  return report;
}

/** Accepts one listed page here, then acknowledges that page's accepted items to the sender. Returns what went wrong
 *  with the acknowledgement, or undefined when it was sent or there was nothing to acknowledge. */
async function acceptPage(deps: QueuePullDeps, entry: SshHostEntry, report: PullEntryReport, listed: unknown[]): Promise<string | undefined> {
  const wellFormed = (i: unknown): i is ListedItem => !!i && typeof i === "object"
    && typeof (i as ListedItem).qitemId === "string" && typeof (i as ListedItem).digest === "string";
  // An item without an id or digest can't be accepted or acknowledged: it's reported, never dropped quietly.
  for (const bad of listed.filter((i) => !wellFormed(i))) {
    const id = bad && typeof bad === "object" && typeof (bad as { qitemId?: unknown }).qitemId === "string" ? (bad as { qitemId: string }).qitemId : "(no id)";
    report.items.push({ remoteQitemId: id, outcome: "refused", reason: "the sender listed it without an id or digest", acked: false });
  }

  const pageItems: PullItemReport[] = [];
  const acks: Array<{ qitemId: string; digest: string; localQitemId: string }> = [];
  for (const item of listed.filter(wellFormed)) {
    let res: { status: number; data: unknown };
    try {
      res = await deps.accept({ entry: entry.id, senderHostId: report.senderHostId, item: { qitemId: item.qitemId, digest: item.digest, payload: item.payload } });
    } catch (err) {
      pageItems.push({ remoteQitemId: item.qitemId, outcome: "refused", reason: `local daemon: ${(err as Error).message}`, acked: false });
      continue;
    }
    const data = (res.data ?? {}) as { outcome?: unknown; localQitemId?: unknown; message?: unknown; error?: unknown };
    const localQitemId = typeof data.localQitemId === "string" ? data.localQitemId : undefined;
    if (res.status < 300 && (data.outcome === "accepted" || data.outcome === "already-accepted") && localQitemId) {
      if (data.outcome === "accepted") report.accepted += 1;
      else report.alreadyAccepted += 1;
      pageItems.push({ remoteQitemId: item.qitemId, outcome: data.outcome, localQitemId, acked: false });
      acks.push({ qitemId: item.qitemId, digest: item.digest, localQitemId });
    } else if (data.outcome === "conflict") {
      pageItems.push({ remoteQitemId: item.qitemId, outcome: "conflict", ...(localQitemId ? { localQitemId } : {}),
        reason: typeof data.message === "string" ? data.message : "conflict", acked: false });
    } else {
      // A refusal (pull_payload_invalid, a digest mismatch, any other 4xx/5xx) keeps the daemon's own words.
      const reason = [data.error, data.message].filter((v) => typeof v === "string").join(": ") || `HTTP ${res.status}`;
      pageItems.push({ remoteQitemId: item.qitemId, outcome: "refused", reason, acked: false });
    }
  }
  report.items.push(...pageItems);
  if (acks.length === 0) return undefined;

  let ack: CrossHostResult;
  try {
    ack = await deps.crossHostRun(entry, ["rig", "queue", "staged-ack", "--for", report.receiver!, "--json"], { stdin: JSON.stringify({ acks }), timeoutMs: PULL_ACK_TIMEOUT_MS });
  } catch (err) {
    // The sender may or may not have cleared them: the items stay unacknowledged here.
    return `the acknowledgement outcome is unknown (${(err as Error).message})`;
  }
  if (!ack.ok) {
    // A timed-out acknowledgement may still have been committed on the sender.
    const timedOut = "sshStderr" in ack && ack.sshStderr.startsWith("timed out after");
    return `the acknowledgement ${timedOut ? "outcome is unknown" : "failed"} (${classifyRemoteFailure(ack).error})`;
  }
  const results = (parseJson(ack.stdout.trim()) as { results?: unknown } | undefined)?.results;
  const cleared = new Set(Array.isArray(results)
    ? results.filter((r) => r && typeof r === "object" && ["accepted", "already-accepted"].includes((r as { outcome?: string }).outcome ?? ""))
      .map((r) => (r as { qitemId: string }).qitemId)
    : []);
  for (const item of pageItems) {
    if (cleared.has(item.remoteQitemId)) {
      item.acked = true;
      report.acked += 1;
    }
  }
  return undefined;
}

export async function runQueuePull(deps: QueuePullDeps, opts: { hosts?: readonly string[] } = {}): Promise<QueuePullReport | { ok: false; error: string }> {
  // Accepting into another instance would let its commit clear the sender while this host's queue has no row.
  if (!await deps.isLocalDaemon().catch(() => false)) {
    return { ok: false, error: `the daemon${deps.daemonUrl ? ` at ${deps.daemonUrl}` : " this command reached"} isn't confirmed as this home's own daemon: it answered as another instance, or didn't answer /healthz within 1 s. ` +
      "A pull writes this host's queue, so it lists and clears nothing. Check OPENRIG_URL and this home's daemon, then run the pull again." };
  }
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
  // pullEntry reports its own failures; this catch is a last resort.
  const entries = await Promise.all(selected.map((entry) => pullEntry(deps, entry, selfId).catch((err: unknown): PullEntryReport => ({
    entry: entry.id, target: entry.target, receiver: entry.queue_pull_as ?? selfId ?? null, outcome: "failed", senderHostId: null,
    listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0, items: [], error: (err as Error).message,
  }))));
  // Two entries that reached a sender reporting the same id (one team account on a LAN and a VPN target, say) each pull
  // the same items as separate rows: retry identity is per entry. That's a configuration finding on both.
  for (const e of entries) {
    if (!e.senderHostId) continue;
    const same = entries.filter((o) => o !== e && o.senderHostId === e.senderHostId).map((o) => o.entry);
    if (same.length === 0) continue;
    const finding = `entries ${[e.entry, ...same].join(", ")} reached a sender reporting the same id '${e.senderHostId}'; each pulls that sender's items as its own rows. Keep queue_pull on one of them`;
    e.configFinding = e.configFinding ? `${e.configFinding}; ${finding}` : finding;
  }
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
