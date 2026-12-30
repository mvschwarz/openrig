import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CrossHostResult, RunCrossHostCommandOpts } from "./cross-host-executor.js";
import { hostDisplayTarget, hostRequestHeaders, type HostEntry, type HostRegistryLoadResult, type HttpHostEntry, type SshHostEntry } from "./host-registry.js";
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
 * where (per entry and receiver name, bound to the sender's host id), and the next pull resumes for that sender.
 * A pull that reaches the end forgets the cursor, so the next one starts from the first page and retries what was
 * refused. A pull from an unknown sender can page within the run but cannot save a cursor for a later pull.
 *
 * Every item is accepted into the daemon this command reached, so a pull runs only when that daemon is this home's
 * own: the registry and the receiver name come from this home, and a sender clears what that daemon accepted. Each
 * accept carries the host id that check found (#4345), so a daemon of another home that takes over the address while
 * the pull waits on a sender refuses the item, and it stays staged there.
 */

/** v2: the acknowledgement carries the listing's sender id and the sender checks it before clearing anything. A listing in
 *  an earlier protocol comes from a sender that wouldn't check it, so nothing is taken from it. */
export const QUEUE_PULL_PROTOCOL = "openrig.queue-pull/v2";
/** How long one sender's listing or acknowledgement may take, so a sender that connects and then hangs is reported and
 *  the pull ends. */
export const PULL_LIST_TIMEOUT_MS = 120_000;
export const PULL_ACK_TIMEOUT_MS = 60_000;
/** Items per listing page, and how many pages one pull takes from one sender before it stops and says so. */
export const PULL_PAGE_LIMIT = 200;
export const PULL_MAX_PAGES = 50;

export interface PullCursor {
  after: string;
  senderHostId: string;
}

/** Where the last pull of an entry and receiver stopped. Either call may throw. */
export interface PullCursorStore {
  get: (entry: string, receiver: string) => PullCursor | undefined;
  /** undefined forgets the entry's cursor. */
  set: (entry: string, receiver: string, cursor: PullCursor | undefined) => void;
}

export function defaultPullCursorPath(): string {
  return getDefaultOpenRigPath("queue-pull-cursors.json");
}

interface PullCursorFile {
  version: 1;
  /** Files from before sender binding omit senderHostId. Those entries are ignored on read. */
  cursors: Record<string, { receiver: string; after: string; senderHostId?: string }>;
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
      return saved && saved.receiver === receiver && typeof saved.after === "string" && saved.after !== ""
        && typeof saved.senderHostId === "string" && saved.senderHostId !== ""
        ? { after: saved.after, senderHostId: saved.senderHostId } : undefined;
    },
    set: (entry, receiver, cursor) => {
      let file: PullCursorFile;
      try {
        file = readCursorFile(path);
      } catch {
        file = { version: 1, cursors: {} }; // an unreadable file is replaced
      }
      if (cursor === undefined) delete file.cursors[entry];
      else file.cursors[entry] = { receiver, after: cursor.after, senderHostId: cursor.senderHostId };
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
  /** This home's host id, when the daemon `accept` reaches answers as this home's own (DaemonClient.localInstanceId);
   *  undefined when it doesn't. Checked before anything else, and each accept carries the id it found. */
  localDaemonHostId: () => Promise<string | undefined>;
  /** That daemon's URL, for the refusal message. */
  daemonUrl?: string;
  /** Where each entry's last pull stopped. */
  cursorStore: PullCursorStore;
  /** How an http entry reaches its sender's pull routes (default: the global fetch). */
  fetchImpl?: typeof fetch;
}

/** An entry `rig queue pull` collects from: an ssh entry (it runs `rig` there) or an http entry (it calls the sender's
 *  pull routes with the entry's bearer, a paired machine's operator token, and headers). */
export type PullSourceEntry = (SshHostEntry | HttpHostEntry) & { queue_pull: true };

type SenderCall = { kind: "list"; receiver: string; after?: string } | { kind: "ack"; receiver: string; sender: string; acks: unknown[] };

/** One call on the sender, answered in the shape the ssh path gives: over ssh, `rig queue staged` or `staged-ack` run
 *  there; over http, the same routes those commands call, with the same JSON. An http request with no answer has an
 *  unknown outcome, as an ssh connection lost mid-command has. */
async function onSender(deps: QueuePullDeps, entry: PullSourceEntry, call: SenderCall): Promise<CrossHostResult> {
  const timeoutMs = call.kind === "list" ? PULL_LIST_TIMEOUT_MS : PULL_ACK_TIMEOUT_MS;
  if (entry.transport === "ssh") {
    return call.kind === "list"
      ? deps.crossHostRun(entry, ["rig", "queue", "staged", "--for", call.receiver, "--limit", String(PULL_PAGE_LIMIT), ...(call.after ? ["--after", call.after] : []), "--json"], { timeoutMs })
      : deps.crossHostRun(entry, ["rig", "queue", "staged-ack", "--for", call.receiver, "--sender", call.sender, "--json"], { stdin: JSON.stringify({ acks: call.acks }), timeoutMs });
  }
  const headers = hostRequestHeaders(entry);
  if (!headers.ok) return { ok: false, failedStep: "permission-gate", sshStderr: headers.error };
  const base = entry.url.replace(/\/+$/, "");
  const params = call.kind === "list" ? new URLSearchParams({ for: call.receiver, limit: String(PULL_PAGE_LIMIT), ...(call.after ? { after: call.after } : {}) }) : null;
  let status: number;
  let data: unknown;
  try {
    const res = await (deps.fetchImpl ?? fetch)(call.kind === "list" ? `${base}/api/queue/pull/staged?${params!.toString()}` : `${base}/api/queue/pull/v2/ack`, {
      method: call.kind === "list" ? "GET" : "POST",
      headers: { ...headers.headers, ...(call.kind === "ack" ? { "Content-Type": "application/json" } : {}) },
      ...(call.kind === "ack" ? { body: JSON.stringify({ for: call.receiver, acks: call.acks, expectedSenderHostId: call.sender }) } : {}),
      // Extra headers go only to this entry's own address, never along a redirect.
      redirect: headers.extra ? "error" : "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = res.status;
    data = await res.json().catch(() => null);
  } catch (err) {
    return { ok: false, failedStep: "ssh-unreachable", sshStderr: `no answer over http from ${base}: ${(err as Error).message}` };
  }
  // A server or gateway failure (5xx) answering an acknowledgement isn't the sender refusing it: the sender may have
  // cleared the items before its answer was lost (a 502 from a proxy, say), so the outcome is unknown, as with no answer
  // at all. A 4xx is the sender's own refusal, before it wrote anything.
  if (call.kind === "ack" && status >= 500) {
    return { ok: false, failedStep: "ssh-unreachable", sshStderr: `HTTP ${status} from ${base}, with no acknowledgement in the answer` };
  }
  const error = (data as { error?: unknown } | null)?.error;
  // As the staged commands say for a daemon that predates the routes.
  if (status === 404 && error !== "pull_receiver_unknown") {
    data = { error: "pull_staging_unsupported", message: call.kind === "list"
      ? "This host's daemon does not support pull staging (it predates #3269)."
      : "This host's daemon has no sender-checked acknowledgement (openrig.queue-pull/v2); nothing was cleared." };
  }
  const stdout = JSON.stringify(data);
  return status < 400 ? { ok: true, failedStep: "none", stdout, stderr: "", remoteExitCode: 0 }
    : { ok: false, failedStep: "remote-command-failed", stdout, stderr: `HTTP ${status}`, remoteExitCode: 1 };
}

/** unknown: the local accept gave no answer, so it may have committed; it is not acknowledged, and the next pull
 *  accepts it again under the same receipt. */
export type PullItemOutcome = "accepted" | "already-accepted" | "conflict" | "refused" | "unknown";

export interface PullItemReport {
  remoteQitemId: string;
  outcome: PullItemOutcome;
  localQitemId?: string;
  /** Accepted as its own row, but rows with the same remote id whose sender can't be told apart are already here. */
  possibleDuplicateOf?: string[];
  /** Rows here under the same remote id that a registry entry's declared hostId links to this item's sender (#4345):
   *  information only. */
  possibleMatchOf?: string[];
  /** For conflict, refused and unknown: why it wasn't acknowledged. It stays staged on the sender. */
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
  /** This home's daemon accepted items without confirming the home the start check found (an older OpenRig): delivery
   *  went on as before, with the start check only. */
  homeCheckFinding?: string;
  /** Where the last pull stopped couldn't be read or saved, the sender didn't know it or was another sender, or the pull
   *  hit its page limit: the pull went on and delivered, so this alone doesn't need attention and isn't in `error`. */
  cursorNote?: string;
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
  if (code === "pull_sender_changed") {
    return { outcome: "failed", error: "the sender now reports another host id than the listing did (the entry reaches another machine); nothing was acknowledged" };
  }
  if (code === "pull_sender_not_local") {
    return { outcome: "failed", error: "the sender account's rig reached a daemon that is not that account's own; nothing there was listed or cleared" };
  }
  // A sender reached only for the acknowledgement may stage and list, but without the sender-checked acknowledgement.
  if (/unknown option '--sender'/.test(text) || (code === "pull_staging_unsupported" && /sender-checked acknowledgement/.test(text))) {
    return { outcome: "unsupported", error: `the sender's OpenRig has no sender-checked acknowledgement (${QUEUE_PULL_PROTOCOL}); nothing there was cleared` };
  }
  if (code === "pull_local_client_required") {
    return { outcome: "failed", error: "the sender takes a pull over http only with its operator token: this entry's bearer isn't that token (pairing with rig host pair gives it), or the sender has none configured; nothing there was listed or cleared" };
  }
  if (code === "pull_staging_unsupported" || /unknown command 'staged(-ack)?'|unknown option '--(after|limit)'/.test(text)) {
    return { outcome: "unsupported", error: "the sender's OpenRig does not support pull staging; nothing there was cleared" };
  }
  return { outcome: "failed", error: `${result.failedStep}: ${failureText(result)}` };
}

const HOME_UNCHECKED_FINDING = "this home's daemon accepted without confirming that it is the home the pull checked at its start, so the "
  + "receiving home could not be checked on each accept (an older OpenRig); items were delivered as before, with the start check only, so an item "
  + "may have gone to another home's daemon if one took over the address during the pull";

const UNKNOWN_SENDER_NOTE = "the sender reports no host id, so its identity is unknown: each item listed was delivered here as its own row and not acknowledged, "
  + "and the sender keeps it staged, so each later pull delivers it again (reported as a possible duplicate) until the sender reports its id";

async function pullEntry(deps: QueuePullDeps, entry: PullSourceEntry, selfId: string | undefined, checkedHostId: string): Promise<PullEntryReport> {
  const report: PullEntryReport = {
    entry: entry.id, target: hostDisplayTarget(entry), receiver: entry.queue_pull_as ?? selfId ?? null, outcome: "pulled",
    senderHostId: null, listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0, items: [],
  };
  if (!report.receiver) {
    return { ...report, outcome: "failed", error: "this host's id is unknown, so the sender can't tell which rows are for it; set queue_pull_as on the entry" };
  }
  const notes: string[] = [];
  // Notes about the cursor and the page limit are reported in `cursorNote`, apart from the notes that need attention.
  const cursorNotes = new Set<string>();
  const cursorNote = (text: string): void => { notes.push(text); cursorNotes.add(text); };
  const receiver = report.receiver;
  // Where the last pull stopped. A store that can't be read means the first page.
  let saved: PullCursor | undefined;
  let storeUnread = false;
  try {
    saved = deps.cursorStore.get(entry.id, receiver);
  } catch (err) {
    storeUnread = true;
    cursorNote(`couldn't read where the last pull stopped (${(err as Error).message}); listed from the first page`);
  }
  let cursor = saved?.after;
  // Until a first page answers, preserve a saved cursor after a transport failure.
  let resumeSender = saved?.senderHostId ?? null;
  // The after id of the first page this pull hasn't finished: the next pull starts there. undefined: the first page.
  let resumeAfter: string | undefined;
  const remember = (): void => {
    const next = resumeAfter && resumeSender ? { after: resumeAfter, senderHostId: resumeSender } : undefined;
    if (next?.after === saved?.after && next?.senderHostId === saved?.senderHostId && !storeUnread) return;
    try {
      deps.cursorStore.set(entry.id, receiver, next);
    } catch (err) {
      cursorNote(`couldn't save where this pull stopped (${(err as Error).message}); the next pull may start from an earlier page`);
    }
  };
  const fail = (outcome: PullEntryOutcome, error: string): PullEntryReport => {
    remember();
    return { ...report, outcome, error: [error, ...notes].join("; ") };
  };
  for (let page = 1; ; page += 1) {
    resumeAfter = cursor;
    let listing: CrossHostResult;
    try {
      listing = await onSender(deps, entry, { kind: "list", receiver, ...(cursor ? { after: cursor } : {}) });
    } catch (err) {
      const msg = (err as Error).message;
      return page > 1
        ? fail("failed", `the listing after ${cursor} failed (${msg}); the items listed before it were handled`)
        : fail("failed", `the listing failed (${msg}); nothing there was listed or cleared`);
    }
    if (page === 1 && cursor !== undefined && remoteErrorCode(listing) === "pull_cursor_unknown") {
      // The sender no longer knows where the last pull stopped (it was reset, say): this pull lists from the first page.
      cursorNote(`the sender doesn't know ${cursor}, where the last pull stopped; listed from the first page`);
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
    if (!usable && typeof parsed?.protocol === "string" && parsed.protocol.startsWith("openrig.queue-pull/")) {
      return fail("unsupported", parsed.protocol === "openrig.queue-pull/v1"
        ? "the sender speaks openrig.queue-pull/v1, which doesn't bind an acknowledgement to its sender; nothing there was accepted or cleared. Update OpenRig on the sender"
        : `the sender speaks ${parsed.protocol}, not ${QUEUE_PULL_PROTOCOL}; nothing there was accepted or cleared. Run one OpenRig version on both`);
    }
    if (!usable) return fail("unsupported", "the sender's answer is not a queue pull listing; nothing there was cleared");
    const pageSender = typeof parsed!.senderHostId === "string" && parsed!.senderHostId ? parsed!.senderHostId : null;
    if (page === 1) {
      if (cursor !== undefined && pageSender !== saved?.senderHostId) {
        // A listing has no delivery side effects. Discard the stale page before accepting or acknowledging anything.
        cursorNote("the saved cursor belongs to a different sender; listed from the first page");
        cursor = undefined;
        page -= 1;
        continue;
      }
      report.senderHostId = pageSender;
      resumeSender = pageSender;
      // A sender that reports no host id can't be told from another, and no acknowledgement can be bound to it (#3269): each
      // item is delivered as its own row and isn't acknowledged, so the sender keeps it staged and each later pull
      // delivers it again, until the sender reports its id (its daemon sets it once it has started).
      if (report.senderHostId === null) notes.push(UNKNOWN_SENDER_NOTE);
      if (entry.hostId !== undefined && report.senderHostId !== entry.hostId) {
        report.configFinding = `entry '${entry.id}' declares hostId '${entry.hostId}', but the sender reported '${report.senderHostId ?? "no id"}'; this alone doesn't stop delivery, and items accepted here are attributed to '${entry.id}'`;
      }
    } else if (pageSender !== report.senderHostId) {
      // Keep the unfinished page bound to the first page's sender. The next pull can reuse it only for that sender.
      return fail("failed", `page ${page} came from a sender reporting '${pageSender ?? "no id"}', not '${report.senderHostId ?? "no id"}' as the first page did; nothing on it was accepted or acknowledged`);
    }
    const listed = parsed!.items as unknown[];
    report.listed += listed.length;
    const ackFailure = await acceptPage(deps, entry, report, listed, checkedHostId);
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
      const limitNote = `stopped after ${PULL_MAX_PAGES} pages of ${PULL_PAGE_LIMIT}; more are staged on the sender`;
      cursorNote(resumeSender === null
        ? `${limitNote}, and the next pull starts from the first page. If those rows stay staged, later pulls cannot reach the rest until the sender reports its id`
        : `${limitNote}, and the next pull continues from there`);
      break;
    }
    cursor = next;
  }
  remember();
  const unsettled = report.items.some((i) => i.outcome === "conflict" || i.outcome === "refused" || i.outcome === "unknown" || ((i.outcome === "accepted" || i.outcome === "already-accepted") && !i.acked));
  if (unsettled) notes.unshift("some items were not accepted or not acknowledged; they stay staged on the sender");
  // Delivered, but a person should check them: the pull needs attention.
  if (report.items.some((i) => i.possibleDuplicateOf)) notes.push("some items arrived as their own rows beside a possible duplicate; check them");
  const attention = notes.filter((n) => !cursorNotes.has(n));
  if (attention.length > 0) report.error = attention.join("; ");
  if (cursorNotes.size > 0) report.cursorNote = notes.filter((n) => cursorNotes.has(n)).join("; ");
  return report;
}

/** Accepts one listed page here, then acknowledges that page's accepted items to the sender. Returns what went wrong
 *  with the acknowledgement, or undefined when it was sent or there was nothing to acknowledge. */
async function acceptPage(deps: QueuePullDeps, entry: PullSourceEntry, report: PullEntryReport, listed: unknown[], checkedHostId: string): Promise<string | undefined> {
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
      res = await deps.accept({ entry: entry.id, senderHostId: report.senderHostId, checkedHostId,
        item: { qitemId: item.qitemId, digest: item.digest, payload: item.payload } });
    } catch (err) {
      // No answer from the local daemon: the accept may have committed. It isn't acknowledged, so it stays staged, and the
      // next pull's accept matches the same receipt (already here) or makes the row.
      pageItems.push({ remoteQitemId: item.qitemId, outcome: "unknown",
        reason: `the local daemon gave no answer (${(err as Error).message}), so the accept may have committed; not acknowledged, and ` +
          (report.senderHostId !== null ? "the next pull settles it"
            : "a later pull can't tell it from that earlier delivery (the sender reports no host id), so it may arrive again"), acked: false });
      continue;
    }
    const data = (res.data ?? {}) as { outcome?: unknown; localQitemId?: unknown; message?: unknown; error?: unknown; possibleDuplicateOf?: unknown; possibleMatchOf?: unknown;
      checkedHostMatched?: unknown };
    const localQitemId = typeof data.localQitemId === "string" ? data.localQitemId : undefined;
    if (res.status < 300 && (data.outcome === "accepted" || data.outcome === "already-accepted") && localQitemId) {
      // A daemon that reads the checked id says so; an older one accepts without it, as every accept did before.
      if (data.checkedHostMatched !== true) report.homeCheckFinding = HOME_UNCHECKED_FINDING;
      if (data.outcome === "accepted") report.accepted += 1;
      else report.alreadyAccepted += 1;
      const duplicates = Array.isArray(data.possibleDuplicateOf) ? data.possibleDuplicateOf.filter((v): v is string => typeof v === "string") : [];
      const matches = Array.isArray(data.possibleMatchOf) ? data.possibleMatchOf.filter((v): v is string => typeof v === "string") : [];
      pageItems.push({ remoteQitemId: item.qitemId, outcome: data.outcome, localQitemId, ...(duplicates.length > 0 ? { possibleDuplicateOf: duplicates } : {}),
        ...(matches.length > 0 ? { possibleMatchOf: matches } : {}), acked: false });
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
  // No acknowledgement can be bound to a sender that reports no host id: its items stay staged there.
  if (acks.length === 0 || report.senderHostId === null) return undefined;

  let ack: CrossHostResult;
  try {
    // The listing's sender id goes with it: a daemon that reports another id now (the entry reaches another machine) clears nothing.
    // --sender is required by a sender whose acknowledgement checks it, and unknown to one that doesn't, which then refuses.
    ack = await onSender(deps, entry, { kind: "ack", receiver: report.receiver!, sender: report.senderHostId!, acks });
  } catch (err) {
    // The sender may or may not have cleared them: the items stay unacknowledged here.
    return `the acknowledgement outcome is unknown (${(err as Error).message})`;
  }
  if (!ack.ok) {
    // A transport failure (a timeout, or the connection lost with no answer from the remote command) may come after the
    // sender committed: its outcome is unknown. Only an answer from the remote command (or a login refused before it ran)
    // says it failed.
    const unknown = ack.failedStep === "ssh-unreachable";
    return `the acknowledgement ${unknown ? "outcome is unknown" : "failed"} (${classifyRemoteFailure(ack).error})`;
  }
  const answer = parseJson(ack.stdout.trim()) as { protocol?: unknown; results?: unknown } | undefined;
  // Only a v2 answer comes from an acknowledgement that checked the sender; anything else proves nothing about what it cleared.
  if (answer?.protocol !== QUEUE_PULL_PROTOCOL) {
    return `the acknowledgement outcome is unknown (its answer isn't ${QUEUE_PULL_PROTOCOL})`;
  }
  const results = answer.results;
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
  const checkedHostId = await deps.localDaemonHostId().catch(() => undefined);
  if (!checkedHostId) {
    return { ok: false, error: `the daemon${deps.daemonUrl ? ` at ${deps.daemonUrl}` : " this command reached"} isn't confirmed as this home's own daemon: it answered as another instance, or didn't answer /healthz within 1 s. ` +
      "A pull writes this host's queue, so it lists and clears nothing. Check OPENRIG_URL and this home's daemon, then run the pull again." };
  }
  const loaded = deps.loadRegistry();
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const optedIn = loaded.registry.hosts.filter((h): h is PullSourceEntry => (h.transport === "ssh" || h.transport === "http") && h.queue_pull === true);
  let selected = optedIn;
  if (opts.hosts && opts.hosts.length > 0) {
    const missing = opts.hosts.filter((id) => !optedIn.some((h) => h.id === id));
    if (missing.length > 0) {
      return { ok: false, error: `not an ssh or http entry with queue_pull: true: ${missing.join(", ")}. Opt an entry in with: rig host edit <id> --queue-pull` };
    }
    selected = optedIn.filter((h) => opts.hosts!.includes(h.id));
  }
  if (selected.length === 0) {
    return { ok: false, error: "no ssh or http entry in hosts.yaml has queue_pull: true. Opt a sender in with: rig host edit <id> --queue-pull" };
  }
  const selfId = selected.every((h) => h.queue_pull_as) ? undefined : await deps.selfHostId().catch(() => undefined);
  // pullEntry reports its own failures; this catch is a last resort.
  const entries = await Promise.all(selected.map((entry) => pullEntry(deps, entry, selfId, checkedHostId).catch((err: unknown): PullEntryReport => ({
    entry: entry.id, target: hostDisplayTarget(entry), receiver: entry.queue_pull_as ?? selfId ?? null, outcome: "failed", senderHostId: null,
    listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0, items: [], error: (err as Error).message,
  }))));
  // Two entries that reached a sender reporting the same id (one team account on a LAN and a VPN target, say) and list
  // under the same receiver name list the same items. Retry identity is the sender's id, so each item makes one row and
  // either entry acknowledges it; it's still a configuration finding on both. Entries with different receiver names
  // (queue_pull_as) collect different items from that sender, so they aren't one too many.
  for (const e of entries) {
    if (!e.senderHostId) continue;
    const same = entries.filter((o) => o !== e && o.senderHostId === e.senderHostId && o.receiver === e.receiver).map((o) => o.entry);
    if (same.length === 0) continue;
    const finding = `entries ${[e.entry, ...same].join(", ")} reached a sender reporting the same id '${e.senderHostId}'; each lists that sender's items, which arrive once. Keep queue_pull on one of them`;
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
    if (e.homeCheckFinding) lines.push(`  home check: ${e.homeCheckFinding}`);
    if (e.cursorNote) lines.push(`  cursor: ${e.cursorNote}`);
    for (const i of e.items) {
      if (i.outcome === "accepted" || i.outcome === "already-accepted") {
        const unacked = e.senderHostId === null ? ", not acknowledged (the sender's identity is unknown)" : ", not acknowledged yet";
        lines.push(`  ${i.remoteQitemId} -> ${i.localQitemId}${i.outcome === "already-accepted" ? " (already here)" : ""}${i.acked ? "" : unacked}`);
        if (i.possibleDuplicateOf) {
          lines.push(`    possible duplicate: ${i.possibleDuplicateOf.join(", ")} already here with the same remote id, from a sender that can't be told apart; check whether it is the same work`);
        }
        if (i.possibleMatchOf) {
          lines.push(`    possible match: ${i.possibleMatchOf.join(", ")} already here with the same remote id, from the host this entry declares; if the sender's host id changed it may be the same work (information only)`);
        }
      } else {
        lines.push(`  ${i.remoteQitemId}: ${i.outcome}: ${i.reason ?? ""}`);
      }
    }
  }
  return lines.join("\n");
}
