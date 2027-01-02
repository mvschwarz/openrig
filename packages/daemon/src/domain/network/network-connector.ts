// The outbound connector: for each active network binding, reach the hub as that participant, take the items addressed
// to it into the bound local seat's queue, and carry what happens locally back to the hub item.
//
// Honest stages, kept apart on the hub item:
// - a hub claim is the connector taking custody of the item, not the agent picking it up;
// - a take whose wake was refused is given back: the hub reads it waiting, never in progress, until the seat takes it here;
// - "picked up" is reported only once the local item is claimed;
// - the result is the local item's own closing outcome.
//
// The participant's own work is what the hub addresses to its connection (`destinationConnection`), the id the hub issued
// it, which a rename or a location fix never changes; the address strings are for display. Each hub item maps to one local
// item, under an id derived from what it is: the seat's node, the hub, the participant's connection and the hub item. The
// queue's same-id absorption makes every retry, restart or new binding for the same seat, hub and connection land on that
// one item, so a lost response never starts a second one. An item whose local record is gone reads unknown and is never
// run again.
import type Database from "better-sqlite3";
import { runNetworkProviderRemovalPass } from "./network-provider-removal.js";
import { readWakeOutcome } from "../connection-contract.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { detectTable, QueueRepositoryError, type KeptWake, type QueueItem, type QueueRepository } from "../queue-repository.js";
import type { PersistedEvent } from "../types.js";
import { isNetworkAddress, NetworkBindingError, readNetworkCredential, type NetworkBinding, type NetworkBindingStore } from "./network-bindings.js";
import { connectMcpHub, keptHubConnect, HubError, HUB_HELD, teamYou, type HubCloseResult, type HubConnect, type HubHoldKind, type HubItem, type HubSession } from "./hub-client.js";
import { hubFingerprint, ReportWatch } from "./report-watch.js";
import { filesWait, networkFileLines, networkInboundRoot, readNetworkSendFile, receiveNetworkFiles, NETWORK_FILE_KINDS_WORDS } from "./network-files.js";
import type { AllowlistRoot } from "../files/path-safety.js";
import { askingPerson, carriedRequesterWaitNote, deliverCarriedMessages, takeLeftCarried, carriedRequesterWaitVersion, FINAL_ITEM_HOPS, finalItem, handoffChain, networkRequestContinuation, noteEndedBindingRequests, reconcileNetworkRequests } from "./network-requests.js";
import { resolveSessionNodeId } from "../queue-owner.js";
import { recordedSeatAddress } from "../seat-address-identity.js";
import { keyRefusedWords, networkLocalOf, type NetworkInstallationStore } from "./network-installations.js";
import { hubDeadline } from "./hub-deadline.js";
import { giveNetworkInstructions } from "./network-instructions.js";
import { syncNetworkDecisions, type DecisionStream } from "./network-decisions.js";

/** OpenRig's own sender: the connector creates the local item for the hub's requester, who is named first in it. */
const LOCAL_SOURCE = "daemon@kernel";
const PAGE = 25;
const MAX_PAGES = 8;
/** Receipts looked at per pass. A pass can take PAGE × MAX_PAGES new items, each needing its queued note, and as many can
 *  finish, each needing its result, so reporting keeps pace with intake at twice that. Those with something to send go
 *  first, the least recently looked at first within each kind, so a long backlog still gives every item a turn. */
const REPORT_LIMIT = 2 * PAGE * MAX_PAGES;
/** The most items the hub's list gives in one read (rig_queue_list caps its limit at 500). */
const HUB_LIST_MAX = 500;
/** How long one binding's pass may take before its connection is closed, so one slow hub can't hold the others. */
const PASS_TIMEOUT_MS = 60_000;
/** Reporting starts no new receipt past this share of the pass's deadline. On a slow hub the pass then ends on its own,
 *  with the rest first in line next time, and the requests the seat sent are still read. */
const REPORT_SHARE = 0.75;
/** Taking new work stops at this share of the deadline, so a long intake never uses up reporting's window: what finished
 *  here keeps reaching the hub while new work keeps arriving. */
const INTAKE_SHARE = 0.5;
/** Up to this share of a pass, after intake, checks work whose hub item closed first (closedOnHub); the report keeps the rest. */
const CLOSED_SHARE = 0.65;
/** A network answers a new connection `grant_authority_unavailable` on purpose until it has set the participant up. A
 *  binding that has never had contact asks again this soon, instead of backing off, for this long after it was made. */
const SETUP_RETRY_MS = 5_000;
const SETUP_WINDOW_MS = 60_000;
/** What status shows for that answer on a binding that has never had contact: the hub was reached. */
const SETTING_UP = "The network is still finishing setup for this agent. Try again in a moment.";
/** A look for new work, between a receiving binding's passes: how often, nominally (with jitter), how long one may take
 *  before its connection is closed, and how many waiting items it reads. */
const INBOUND_CHECK_MS = 10_000;
const INBOUND_CHECK_TIMEOUT_MS = 8_000;
const INBOUND_CHECK_LIMIT = 5;
/** How many signalled hub ids a binding's looks remember, newest kept: ten looks' worth. */
const INBOUND_SEEN_LIMIT = 50;
/** At stop, the one window shared by every list already with the account (the start's, and a pass's for a renamed seat),
 *  counted from the stop, in which an answer still arriving is stored. Such an answer can carry a key the account gives
 *  only once. Past it the lists are closed, so a slow or silent account holds the connector's step this long at most. */
export const ACCOUNT_STOP_GRACE_MS = 3_000;
/** What the window always leaves of the daemon's shutdown budget for the steps after the connector's. The window is at
 *  most the budget left minus this, so it's shorter when little is left, and there's none when less than this is left. */
export const ACCOUNT_STOP_MARGIN_MS = 2_000;

/** The local item for a new hub item, by what it is: the seat's node, the participant's connection and the hub item. A
 *  retry, a restart, a new binding for the same seat and connection, a rename, a location fix or a new front URL lands on
 *  the same item. A hub item this binding already holds is found by its receipt first (heldLocalId), so an item taken
 *  before this id was derived this way stays the one item. Only a binding with its connection takes work. */
export function networkLocalItemId(binding: Pick<NetworkBinding, "nodeId" | "connectionId">, hubQitemId: string): string {
  if (!binding.connectionId) throw new NetworkBindingError("connection_unknown", "This binding has no connection from the hub yet, so it takes no work.", 409);
  return `qitem-net-${createHash("sha256").update([binding.nodeId, binding.connectionId, hubQitemId].join("\n")).digest("hex").slice(0, 20)}`;
}

/** The local item a binding already holds for a hub item, by its receipt, else the id a new one would take. */
function heldLocalId(db: Database.Database, binding: Pick<NetworkBinding, "id" | "nodeId" | "connectionId" | "hubUrl">, hubQitemId: string): string {
  const held = db.prepare("SELECT local_qitem_id FROM network_receipts WHERE binding_id = ? AND hub_qitem_id = ?").get(binding.id, hubQitemId) as { local_qitem_id: string } | undefined;
  if (held) return held.local_qitem_id;
  // An item an earlier binding for this seat and participant took: a replacement after an upgrade finds it here, whose id came
  // from the address before 0.8.2, so the same hub item isn't taken twice. The takeover in ensureLocal then moves its receipt.
  // An earlier binding that ended before it learned any connection (it ended before the upgrade, or before its first answer
  // after it) counts on the same hub: the hub gives this binding only items it addresses to this participant's connection,
  // and this seat took this very hub item through it. One with another connection is another participant's, never matched.
  const earlier = binding.connectionId ? db.prepare(`SELECT r.local_qitem_id FROM network_receipts r JOIN network_bindings b ON b.id = r.binding_id
    WHERE r.hub_qitem_id = ? AND b.node_id = ? AND b.id <> ?
      AND (b.connection_id = ? OR (b.connection_id IS NULL AND b.hub_url = ? AND b.state <> 'active'))
    ORDER BY r.rowid DESC LIMIT 1`)
    .get(hubQitemId, binding.nodeId, binding.id, binding.connectionId, binding.hubUrl) as { local_qitem_id: string } | undefined : undefined;
  return earlier?.local_qitem_id ?? networkLocalItemId(binding, hubQitemId);
}

/** Why a binding takes no work yet: the hub's ids for its participant (its connection and network) aren't known here. */
const WAITING_FOR_IDS = "Waiting for the hub's ids for this participant (its connection and network), so no work is taken yet.";

export interface NetworkConnectorDeps {
  db: Database.Database;
  queueRepo: QueueRepository;
  bindings: NetworkBindingStore;
  home: string;
  connect?: HubConnect;
  /** How often a pass reads the hub items it only watches (report-watch.ts). None: every pass reads them, as before. */
  watch?: ReportWatch;
  removalFetch?: typeof fetch;
  now?: () => Date;
  log?: (line: string) => void;
  passTimeoutMs?: number;
  /** How often a hub deadline reads the wall clock (hub-deadline.ts). Default 1 s; tests make it short. */
  deadlineCheckMs?: number;
  reportLimit?: number;
  /** How long one read of the network's sharing guidance may take (network-instructions.ts GUIDANCE_READ_TIMEOUT_MS). */
  guidanceTimeoutMs?: number;
  /** The account enrollments, whose identities go to the account again when the connector starts, and for a seat renamed
   *  since its enrollment's last list (resync). */
  installations?: Pick<NetworkInstallationStore, "resync">;
  /** The daemon's shared roots (files.allowlist): the only places an answer's file is read from. None, no file goes. */
  filesAllowlist?: () => AllowlistRoot[];
  /** The stream, where the network's decisions are copied for the decisions skill, the digests and Studio (network-decisions.ts).
   *  None, they aren't copied. */
  streams?: DecisionStream;
}

export interface NetworkPassResult {
  bindingId: string;
  taken: number;
  pickupsSent: number;
  /** Takes given back because their seat couldn't be woken (wakeRefused): the hub reads them waiting again. */
  released?: number;
  resultsSent: number;
  unknown: number;
  /** The hub's stuck-sweep findings about items this binding holds, answered from the local item, never taken as work. */
  findingsAnswered: number;
  /** Local work ended because its hub item closed on the hub first (canceled by its sender, or by the network). */
  closedOnHub?: number;
  /** Why the pass stopped early, if it did. `revoked` ended the binding; `no_session` left the hub's items pending;
   *  `local` is a failure here, not the hub's. */
  error?: HubError["kind"] | "credential" | "no_session" | "http_not_allowed" | "local" | "credential_changed" | "hub_ids" | "held";
  /** The hub answered `grant_authority_unavailable` to a binding that has never had contact: still being set up. */
  settingUp?: boolean;
  /** This pass found that the binding takes work: the hub offers its queue list and the seat has a current address. */
  receives?: boolean;
}

/** pending: this binding's waiting items on the look's page. listed: how many waiting items the hub listed at all (anyone's): only a
 *  look that listed none says nothing is waiting, since an item of this binding's may sit past a page of others'. */
export type NetworkInboundCheck = { pending: string[]; listed?: number } | { error: HubError["kind"] | "credential" | "http_not_allowed" | "ended" };

/** A read-only look for new work: the first waiting hub items the hub lists for this binding's participant, read through
 *  one connection bounded by its own deadline and the caller's signal. It claims and creates nothing and records nothing
 *  here; the binding's ordinary pass takes the work. An OpenRig daemon hub counts the participant's own inbox read as its
 *  inbox check-in, for this look as for a pass's read, and the look is a real read of that inbox. An answer that arrives
 *  after a stop, an unbind or a credential change reads `ended`; one that arrives after the look's own deadline reads
 *  `unavailable`, as a timed-out look does. */
export async function checkNetworkInbound(deps: NetworkConnectorDeps, binding: NetworkBinding,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<NetworkInboundCheck> {
  const current = () => {
    const now = deps.bindings.get(binding.id);
    return !!now && now.state === "active" && (now.credentialRevision ?? 0) === (binding.credentialRevision ?? 0);
  };
  if (!current() || opts.signal?.aborted) return { error: "ended" };
  if (binding.unencrypted && !binding.allowHttp) return { error: "http_not_allowed" };
  let token: string;
  try { token = readNetworkCredential(deps.home, binding.id, binding.credentialRevision); } catch { return { error: "credential" }; }
  const timeoutMs = opts.timeoutMs ?? INBOUND_CHECK_TIMEOUT_MS;
  // Counted on the wall clock too, so a machine suspended under the look ends it when it resumes (hub-deadline.ts).
  const deadline = hubDeadline(timeoutMs, { signal: opts.signal, wallNow: () => (deps.now ?? (() => new Date()))().getTime(), checkMs: deps.deadlineCheckMs });
  let hub: HubSession | null = null;
  try {
    hub = await (deps.connect ?? connectMcpHub)(binding.hubUrl, token, deadline.signal);
    const items = await hub.listOwned("pending", INBOUND_CHECK_LIMIT);
    if (opts.signal?.aborted || !current()) return { error: "ended" };
    // The deadline ends a call still waiting; an answer that came back anyway is too late to use.
    // The elapsed time decides too: a busy process can finish reading the answer before the deadline's timer has run.
    if (deadline.expired()) return { error: "unavailable" };
    return { pending: binding.connectionId ? items.filter((item) => item.destinationConnection === binding.connectionId).map((item) => item.qitemId) : [], listed: items.length };
  } catch (error) {
    if (opts.signal?.aborted || !current()) return { error: "ended" };
    return { error: error instanceof HubError ? error.kind : "unavailable" };
  } finally {
    deadline.end();
    // What the hub handed over with the look is delivered even when the look's own answer came too late to use.
    const carried = hub?.carried?.() ?? [];
    if (carried.length) await deliverCarriedMessages(deps, binding, carried, token, opts.signal).catch(() => {});
    await hub?.end().catch(() => {});
  }
}

/** The seat's current address: the node's latest session, as the queue's other node lookups read it. */
function currentSession(db: Database.Database, nodeId: string): string | null {
  const row = db.prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(nodeId) as { session_name: string } | undefined;
  return row?.session_name ?? null;
}

/** `queued_sent_at` and `pickup_sent_at` say a stage is reported, which isn't always that its note was sent: a stage the
 *  item had already passed when its turn came is marked with no note. */
interface Receipt {
  local_qitem_id: string; binding_id: string; hub_qitem_id: string; queued_sent_at: string | null; pickup_sent_at: string | null;
  held_sent_at?: string | null;
  settled_at: string | null; outcome: string | null;
}

/** How many items closedOnHub reads in one pass, at most. */
const CLOSED_ON_HUB_READS = 20;
/** Per binding, the hub item closedOnHub read last, so the next pass starts after it (kept for this daemon's run). */
const closedOnHubCursor = new Map<string, string>();
/** The words a local item closed because its hub item closed first carries: the hub's own closing words, then what it means. */
export const closedOnHubWords = (hubWords: string): string =>
  `Closed on the network before it was answered${hubWords ? ` (${hubWords})` : ""}. Nothing sent for it now reaches the requester.`;

/**
 * Work taken here whose hub item closed on the hub first (its sender canceled it, or the network closed it, say when the chat
 * workspace it came from was disconnected) ends here too, so the seat doesn't answer into nothing. Only items whose local work is still open and that no
 * longer read as held in a list read in full are checked, each by one read of its hub item; only one that reads closed ends. The
 * local item (the end of its hand-on chain) closes as canceled with the hub's closing words, and its receipt settles as closed on
 * the hub, which status shows (networkClosedElsewhere). A failed read changes nothing; it's read again on the next pass.
 */
// live: the credential is still the one this pass started with (a read that fails after it changed surfaces); timeLeft: the ms left in
// this pass's share for these reads, and each read is held to it, so a slow one can't run into the report's time. Only live() decides a
// rethrow: past the share the loop just stops, so a transient read failure late in the pass is skipped as before and the pass goes on to
// report. result: each item ended counts there as it ends, so a later read that throws doesn't lose it.
async function closedOnHub(deps: NetworkConnectorDeps, binding: NetworkBinding, hub: HubSession, heldNow: Set<string>, live: () => boolean,
  timeLeft: () => number = () => Infinity, result?: NetworkPassResult): Promise<number> {
  // The local item's latest change, read with its state: a close and a reopen while the hub is read leave the same state but a new
  // change, and the item is left alone then.
  const lastChange = (qitemId: string): number =>
    (deps.db.prepare("SELECT MAX(transition_id) AS t FROM queue_transitions WHERE qitem_id = ?").get(qitemId) as { t: number | null } | undefined)?.t ?? 0;
  const rows = deps.db.prepare(`SELECT r.hub_qitem_id, r.local_qitem_id FROM network_receipts r JOIN queue_items q ON q.qitem_id = r.local_qitem_id
      WHERE r.binding_id = ? AND r.settled_at IS NULL AND r.outcome IS NULL AND q.state IN ('pending', 'in-progress', 'blocked', 'handed-off')
      ORDER BY COALESCE(r.checked_at, ''), r.created_at`).all(binding.id) as Array<{ hub_qitem_id: string; local_qitem_id: string }>;
  let ended = 0, reads = 0;
  // Each pass starts after the item the last one read, so a later candidate always gets its turn however many earlier ones keep
  // reading open (or failing): the cap never starves the rest.
  const after = closedOnHubCursor.get(binding.id);
  const from = after ? rows.findIndex((row) => row.hub_qitem_id === after) + 1 : 0;
  for (const row of [...rows.slice(from), ...rows.slice(0, from)]) {
    if (heldNow.has(row.hub_qitem_id)) continue;
    if (reads >= CLOSED_ON_HUB_READS || !live() || timeLeft() <= 0) break;
    const local = deps.queueRepo.getById(row.local_qitem_id);
    const end = local ? (local.state === "handed-off" ? finalItem(deps.queueRepo, local) : local) : null;
    if (!end || FINAL.has(end.state)) continue;
    reads++;
    closedOnHubCursor.set(binding.id, row.hub_qitem_id);
    const changed = lastChange(end.qitemId);
    let shown: HubItem;
    let timer: ReturnType<typeof setTimeout> | undefined, late = false;
    try {
      const left = timeLeft();
      shown = Number.isFinite(left)
        ? await Promise.race([hub.show(row.hub_qitem_id), new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { late = true; reject(new Error("past this pass's share for closed work")); }, Math.max(1, left));
          timer.unref?.();
        })])
        : await hub.show(row.hub_qitem_id);
    } catch (error) {
      // Past its share: what's left waits for the next pass, so the report keeps its time.
      if (late) break;
      if (!(error instanceof HubError) || error.kind === "revoked" || !live()) throw error;
      continue;
    } finally {
      clearTimeout(timer);
    }
    // The credential may have changed during the read: what it says is left for a pass on the current one.
    if (!live()) break;
    if (!HUB_CLOSED.has(shown.state)) continue;
    const hubWords = String(shown.resolution ?? "").split("\n")[0]!.trim().slice(0, 300);
    const words = closedOnHubWords(hubWords);
    // The seat may have answered, handed it on or closed it while the hub was read, or closed and reopened it: only the item as it was
    // read is ended. One that changed meanwhile (a new change, even in the same state) is left to the next pass. Nothing runs between
    // this check and the write (both are synchronous), and expectState still guards the write.
    if (lastChange(end.qitemId) !== changed) {
      deps.log?.(`network ${binding.id}: ${end.qitemId} changed while hub item ${row.hub_qitem_id} was read; left for the next pass`);
      continue;
    }
    try {
      deps.queueRepo.update({ qitemId: end.qitemId, actorSession: LOCAL_SOURCE, expectState: end.state, state: "done", closureReason: "canceled", resolution: words, transitionNote: words });
    } catch (error) {
      // Only the seat's own change is expected here (expectState is checked first); anything else surfaces, as elsewhere.
      if (!(error instanceof QueueRepositoryError) || error.code !== "qitem_state_changed") throw error;
      deps.log?.(`network ${binding.id}: ${end.qitemId} changed while hub item ${row.hub_qitem_id} was read (${error.message}); left for the next pass`);
      continue;
    }
    deps.db.prepare("UPDATE network_receipts SET settled_at = ?, outcome = 'closed_on_hub', last_error = ? WHERE local_qitem_id = ?")
      .run(new Date().toISOString(), words, row.local_qitem_id);
    deps.log?.(`network ${binding.id}: hub item ${row.hub_qitem_id} was closed on the hub (${shown.state}) before ${end.qitemId} was answered; ${end.qitemId} is closed as canceled`);
    ended++;
    if (result) result.closedOnHub = (result.closedOnHub ?? 0) + 1;
  }
  return ended;
}

/** The states a local item ends in. A handed-off local item ends at its successor, which is followed. */
const FINAL = new Set(["done", "canceled", "denied", "failed"]);
/** The states a local item is open in: someone here still owes it. */
const OPEN = new Set(["pending", "in-progress", "blocked"]);
/** The states in which the hub item is closed to this connector. A hub item handed on by someone there is closed here:
 *  its successor isn't followed, and it's never written to again. */
const HUB_CLOSED = new Set([...FINAL, "handed-off"]);
/** Who a request is from, as its holder reads it: the requester, and for a person's request a coding agent carried for them, ", through
 *  <agent>" (the hub's through; "From <person>, through <agent>"). */
// A carried request names its person by name when the hub gives one, never its seat id; its address stays in the body's first line.
// Without the hub's name for them (an older hub), the address is said as a person's, never bare: "the person at <address>".
const personWords = (it: { sourceSession: string; through?: { forName?: string | null } | null }) => it.through?.forName || `the person at ${it.sourceSession}`;
// A request from another network: by our own label for that contact, never its address or the other side's own name; with no label,
// plain words (the other side's text never goes inside a sentence this side's agent reads).
const OUTSIDE_SOURCE = /^outside:lnk[a-z2-7]{26}$/;
const fromWords = (it: { sourceSession: string; through?: { session: string; name: string | null; forName?: string | null } | null; outsideLabel?: string | null }) =>
  OUTSIDE_SOURCE.test(it.sourceSession) ? (it.outsideLabel ? `${it.outsideLabel}, outside this network,` : "the agent outside this network that you connected with")
    : it.through ? `${personWords(it)}, through ${it.through.name ?? it.through.session}` : it.sourceSession;
/** The hold's words on the hub: what its asker reads beside "Claimed · waiting on <person>", and when it's taken back up. Fixed: nothing
 *  of this machine's own notes crosses. */
const HELD_WORDS = Object.freeze({ hold: "Waiting on its person's go-ahead.", resume: "Back at work on it.",
  // An older hub that doesn't know the "held" hold: the asker reads this note instead, as before.
  held: "Held on the connected OpenRig." });
/** Hub items this process held for their seat's person (binding id + hub item id), so the wait's end takes them back up. In memory: after a
 *  restart mid-wait, the hub item reads held until it closes. */
const heldOnHub = new Map<string, HubHoldKind>();
/** Hub items this process has seen to hold no hold of ours: a request once waiting here, now not, that the hub was read for. */
const freeOnHub = new Set<string>();
/** Forget this process's copy of the holds, as a restart does (tests): the next pass reads them back from the hub (its listing, or the
 *  item itself where the listing can't say). */
export function forgetHubHolds(): void { heldOnHub.clear(); freeOnHub.clear(); }
/** How a hub that doesn't know the "held" hold refuses it: as an item id outside what the seat may reach, or as a bad value. */
const HELD_UNKNOWN = new Set(["out_of_scope", "bad_request"]);
/** This machine's own person seat: the only person whose wait is the hub's "person" (the holder's own person). */
const OWN_PERSON = /^human@(kernel|host)$/;

/** A binding made with a hub URL learns its participant's connection and network from the hub's rig_team (`you`), and
 *  checks the hub's address for it is the one it was made as. Returns the binding as it now stands, or why it still
 *  takes no work, in words. */
/** The team read answered after the binding's credential was replaced: its ids are the earlier key's, so none are stored. */
const CREDENTIAL_CHANGED = Symbol("credential changed");

async function learnHubIds(deps: NetworkConnectorDeps, binding: NetworkBinding, hub: HubSession,
  current: () => boolean): Promise<NetworkBinding | string | typeof CREDENTIAL_CHANGED> {
  let team;
  try { team = await hub.team(); } catch (error) {
    if (!(error instanceof HubError) || error.kind !== "refused") throw error;
    return `${WAITING_FOR_IDS} The hub refused its team read (rig_team), where it gives them: ${error.message}`;
  }
  const you = teamYou(team);
  if (!you) return `${WAITING_FOR_IDS} The hub's team read (rig_team) doesn't give this participant's address, connection and network (you); a hub for this version of OpenRig does.`;
  // FOR BINDINGS MADE BEFORE 0.8.2 ONLY (delete once none remain): such a binding still holds its old flat seat
  // (<slug>@n-<network>) and no connection. The hub's answer for this binding's own connection (the token's `you`) is taken
  // in place once, keeping the binding, its key and its work. That stores the connection and the three-part address, so it
  // never runs again for this binding, and the flat form is never read or sent after it. A binding made since is checked
  // against the address it was made as.
  const madeBefore = !binding.connectionId && !isNetworkAddress(binding.hubSeat);
  if (!madeBefore && you.address !== binding.hubSeat) {
    return `The hub says this participant's token is for ${you.address}, but this binding was made as ${binding.hubSeat}, so no work is taken. Disconnect it and connect again with --as ${you.address}.`;
  }
  // Checked with no wait before the write, so a reconnect during the team read never gets the earlier key's answer.
  if (!current()) return CREDENTIAL_CHANGED;
  try {
    return deps.bindings.updateFromHub(binding.id, { hubSeat: you.address, connection: you.connection, network: you.network });
  } catch (error) {
    if (!(error instanceof NetworkBindingError)) throw error;
    return error.message;
  }
}

/** One pass for one binding, bounded by its deadline and the connector's stop. Never throws: a failure is recorded on
 *  the binding and returned. `accountCutoff`: when the stop's grace for a list already with the account ends (ListStop);
 *  without it, the stop is the cutoff. */
export async function runNetworkBindingPass(deps: NetworkConnectorDeps, binding: NetworkBinding,
  opts: { signal?: AbortSignal; accountCutoff?: AbortSignal; pendingKnownEmpty?: boolean } = {}): Promise<NetworkPassResult> {
  const now = deps.now ?? (() => new Date());
  const started = performance.now();
  const result: NetworkPassResult = { bindingId: binding.id, taken: 0, pickupsSent: 0, resultsSent: 0, unknown: 0, findingsAnswered: 0 };
  // The revision of the credential this pass reads its token under. `binding` is read again during the pass, and a reconnect
  // writes a new revision; from then on this pass's answers are the earlier key's, and none of them ends or changes the
  // replacement.
  const passRevision = binding.credentialRevision ?? 0;
  const currentRevision = () => (deps.bindings.get(binding.id)?.credentialRevision ?? 0) === passRevision;
  if (!currentRevision()) return { ...result, error: "credential_changed" };
  // The token goes to a plain-http hub only on the person's recorded choice for this binding.
  if (binding.unencrypted && !binding.allowHttp) {
    deps.bindings.recordError(binding.id, `${binding.hubUrl} is plain http and this binding has no --allow-http choice, so its token isn't sent. Connect again with the hub's https URL, or with --allow-http.`);
    return { ...result, error: "http_not_allowed" };
  }
  let token: string;
  try {
    token = readNetworkCredential(deps.home, binding.id, binding.credentialRevision);
  } catch (error) {
    deps.bindings.recordError(binding.id, error instanceof NetworkBindingError ? error.message : String(error));
    return { ...result, error: "credential" };
  }
  // A seat on an account's network is listed by its own name, as Core's records give it now. One whose name breaks the
  // network's rule is held there: its binding and work are kept, shown refused, and nothing reaches the hub through it
  // until its seat is renamed. A seat renamed since its enrollment last listed it is listed again first, so its address
  // moves (and a held one resumes) on the same connection.
  if (binding.installationId) {
    const named = networkLocalOf(deps.db, binding.nodeId, true);
    if (!named.ok) {
      deps.bindings.recordError(binding.id, named.message);
      return { ...result, error: "held" };
    }
    if (deps.installations && named.local !== binding.participantName) {
      // The connector's stop cuts the list short (resync) once its grace ends, so a stop isn't held by the account.
      const listed = await deps.installations.resync(deps.bindings, binding.installationId, { signal: opts.signal, cutoff: opts.accountCutoff })
        .catch(() => null);
      // The name this binding records differs from the seat's name here: a rename, or a binding recorded in an earlier name
      // form. Which can't be told from here, so the words say only that the names differ.
      for (const problem of listed?.problems ?? []) deps.log?.(`network ${binding.id}: this binding records ${binding.participantName ?? "no name"} and its seat is ${named.local} here, so its enrollment's list was to be sent again, and couldn't be: ${problem}`);
      // Stopped meanwhile, whether or not the answer came within the grace: the pass goes no further, and the hub isn't reached.
      if (opts.signal?.aborted) return { ...result, error: "unavailable" };
      const now = deps.bindings.get(binding.id);
      if (!now || now.state !== "active" || !currentRevision()) return { ...result, error: "credential_changed" };
      binding = now;
    }
  }

  const timeoutMs = deps.passTimeoutMs ?? PASS_TIMEOUT_MS;
  // Counted on the wall clock too: a machine suspended in the middle of a hub call ends the pass when it resumes, rather
  // than after the deadline's full time awake, which a machine woken for 30 s at a time never has (hub-deadline.ts).
  // The setup above counts toward the pass's shares, as it always has.
  const setupMs = performance.now() - started;
  const deadline = hubDeadline(timeoutMs, { signal: opts.signal, wallNow: () => now().getTime(), checkMs: deps.deadlineCheckMs });
  const used = () => setupMs + deadline.elapsedMs();
  // Checked before every take, and again just before a local item is made: an ended binding, the pass's deadline or
  // the connector's stop starts no local work, even when a hub answer arrives late. Nor does a binding carried to another
  // seat meanwhile (carryHeldBinding): this pass's destination is the seat it left, so nothing more is made or reported
  // there, and the next pass takes the work at the new seat (an item the hub has claimed for it comes back as held work).
  const seat = binding.nodeId;
  const seatAddress = currentSession(deps.db, seat);
  const live = () => {
    const now = deps.bindings.get(binding.id);
    return !deadline.expired() && currentRevision() && now?.state === "active" && now.nodeId === seat
      && currentSession(deps.db, seat) === seatAddress;
  };
  // New work is claimed only before intake's share of the deadline; an item already claimed still becomes local work.
  const taking = () => live() && used() < timeoutMs * INTAKE_SHARE;
  // A pass its deadline ended, by its timer or by the wall clock before its timer has noticed: said once, the same way either way.
  const endedByDeadline = (): NetworkPassResult => {
    deps.bindings.recordError(binding.id, opts.signal?.aborted
      ? "The connector stopped during this pass and ended its calls to the hub."
      : `This pass took longer than ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}, so its calls to the hub were ended. The next pass tries again.`);
    return { ...result, error: "unavailable" };
  };

  let hub: HubSession | null = null;
  try {
    hub = await (deps.connect ?? connectMcpHub)(binding.hubUrl, token, deadline.signal);
    // Work goes to the seat at its current address. With no session there's nobody to give it to, so nothing is taken.
    const destination = currentSession(deps.db, binding.nodeId);
    // Taking work needs the hub's queue list. A grant for sending only (team, create and show) doesn't offer it; there's
    // no inbound work to take then, and the answers to the seat's requests are still read below. A tool list that can't
    // be read (anything but a refused credential) takes no work this pass, still reads the answers, and is reported.
    let inbound = false;
    let requesterQuestions = false;
    // Whether the hub keeps a file with an answer (rig_queue_update declares attachments): new work then says how to send one.
    let takesFiles = false;
    let discovery: HubError | null = null;
    try {
      inbound = await hub.offers("rig_queue_list");
      if (inbound) requesterQuestions = await hub.offers("rig_queue_create", "requesterOf");
      if (inbound) takesFiles = await hub.offers("rig_queue_update", "attachments");
    } catch (error) {
      if (!(error instanceof HubError) || error.kind === "revoked" || deadline.signal.aborted) throw error;
      discovery = error;
    }
    // The participant's ids: the account answered them when the seat connected (and again at the daemon's start); a
    // binding made with a hub URL learns them from the hub's rig_team. Without both, the binding takes no work, and says so.
    let waiting: string | null = null;
    if ((!binding.connectionId || !binding.networkId) && !discovery) {
      if (binding.installationId) {
        // Whether the account is refusing this version's participant list can't be told here; the daemon's log has its answer.
        // A reconnect sends the same list, so it's offered only for other answers. recordError keeps 500 characters, and this
        // whole message fits in them.
        waiting = `${WAITING_FOR_IDS} The account answers them when this daemon starts, and its answer is in the daemon's log (rig daemon logs). `
          + "If it refused the list, its hub may not take this version of OpenRig yet; if so, the ids come at this daemon's next start after the "
          + "hub is updated. For any other answer, disconnect the seat and connect it again.";
      } else {
        const learned = await learnHubIds(deps, binding, hub, currentRevision);
        if (learned === CREDENTIAL_CHANGED) return { ...result, error: "credential_changed" };
        if (typeof learned === "string") waiting = learned;
        else binding = learned;
      }
    }
    const connection = binding.connectionId && binding.networkId ? binding.connectionId : null;
    // Work the hub sent this participant without connection ids isn't taken: it can't be told to be this one's.
    let withoutIds = 0;
    const own = (item: HubItem): boolean => {
      if (!item.destinationConnection) { withoutIds++; return false; }
      return item.destinationConnection === connection;
    };
    result.receives = !!destination && inbound && !!connection;
    // Before any work, the seat has this network's standing instructions from OpenRig itself, whatever connected it, and
    // again only when the network's guidance reads differently (network-instructions.ts). One that can't be given now is
    // said and tried again next pass; the work still comes in, and its items then say less about the instructions.
    let instructions: string | null = null;
    let instructionsProblem: string | null = null;
    if (destination && connection && binding.networkId && !discovery && live()) {
      const given = await giveNetworkInstructions(deps, binding, hub, destination, { now: () => now().getTime(), live,
        ...(deps.guidanceTimeoutMs !== undefined ? { readTimeoutMs: deps.guidanceTimeoutMs } : {}) });
      instructions = given.id;
      if (given.problem !== undefined) {
        instructionsProblem = given.id === null
          ? `OpenRig couldn't give ${destination} this network's standing instructions yet (${given.problem}); it tries again on the next pass.`
          : `OpenRig couldn't bring ${destination}'s standing instructions for this network up to date (${given.problem}); it has ${given.id}.`;
        deps.log?.(`network ${binding.id}: ${instructionsProblem}`);
      }
    }
    // The hub items this participant still holds, as read below (closedOnHub reads only when that read was whole).
    let heldNowAll = new Set<string>(), heldReadAll = false;
    if (destination && inbound && connection) {
      // What this participant already holds (claimed before a restart, or through an earlier binding) comes first.
      const heldStates = requesterQuestions ? ["in-progress", "blocked"] as const : ["in-progress"] as const;
      // The hub items this participant still holds, read in full (no list at its cap, none cut short): an item taken here whose
      // local work is open but which no longer reads as held was closed on the hub meanwhile (closedOnHub, below).
      const heldNow = new Set<string>();
      let heldRead = true;
      heldNowAll = heldNow;
      for (const state of heldStates) {
        if (!taking()) { heldRead = false; break; }
        const listed = await hub.listOwned(state, PAGE * MAX_PAGES);
        if (listed.length >= PAGE * MAX_PAGES) heldRead = false;
        for (const held of listed) heldNow.add(held.qitemId);
        for (const held of listed) {
          if (!taking()) { heldRead = false; break; }
          if (!own(held)) continue;
          // What the hub holds for this seat is the hub's own record: after a restart, the holds are read back from it, so a resumed
          // item still sends its release and a still-held one isn't held again (the in-memory map is only this process's copy).
          if (held.state === "blocked" && (held.blockedOn === "person" || held.blockedOn === HUB_HELD)) heldOnHub.set(`${binding.id}\0${held.qitemId}`, held.blockedOn);
          if (await answerFinding(deps, binding, hub, held, live)) result.findingsAnswered++;
          else if (await ensureLocal(deps, binding, hub, held, destination, now, live, instructions, takesFiles)) result.taken++;
        }
      }
      heldReadAll = heldRead;
      // New work, a page at a time: a claim moves an item out of pending, so each page is new items. An item left waiting there keeps
      // its place in the hub's list (newest first, no cursor), so a read reaches past it: past every take this binding gave back (its
      // receipts say how many, so that depth carries from pass to pass), and past what this pass leaves (not this binding's, a claim
      // another took). The hub lists at most HUB_LIST_MAX at once. Takes per pass stay bounded (PAGE * MAX_PAGES); reads end when a
      // read brings nothing new.
      const givenBack = (deps.db.prepare("SELECT COUNT(*) AS n FROM network_receipts WHERE binding_id = ? AND settled_at IS NULL AND outcome = ?")
        .get(binding.id, GIVEN_BACK) as { n: number }).n;
      // A look just read the hub's waiting list and found nobody's items in it: this pass doesn't read it again. A take given back
      // waits there for this seat, so the list is read whenever one is.
      const knownEmpty = opts.pendingKnownEmpty === true && givenBack === 0;
      const passed = new Set<string>();
      let claims = 0;
      while (!knownEmpty && taking() && claims < PAGE * MAX_PAGES) {
        const limit = Math.min(HUB_LIST_MAX, PAGE + givenBack + passed.size);
        const pending = await hub.listOwned("pending", limit);
        let fresh = 0;
        for (const item of pending) {
          if (!taking() || claims >= PAGE * MAX_PAGES) break;
          if (passed.has(item.qitemId)) continue;
          fresh++;
          // Given back because its seat couldn't be woken (reportBack): it stays waiting on the hub until the seat takes it here.
          if (!own(item) || wakeRefused(deps.queueRepo.getById(heldLocalId(deps.db, binding, item.qitemId)))) { passed.add(item.qitemId); continue; }
          try {
            await hub.claim(item.qitemId);
          } catch (error) {
            // Another claimant, or the item closed meanwhile: it isn't this binding's to take.
            if (error instanceof HubError && error.kind === "refused") { passed.add(item.qitemId); continue; }
            throw error;
          }
          claims++;
          // Held now: closedOnHub doesn't spend a read on work this pass just took.
          heldNow.add(item.qitemId);
          if (await answerFinding(deps, binding, hub, item, live)) result.findingsAnswered++;
          else if (await ensureLocal(deps, binding, hub, item, destination, now, live, instructions, takesFiles)) result.taken++;
        }
        if (pending.length < limit || !fresh) break;
      }
    }
    // Then work taken here that its hub item closed first (closedOnHub): after new work, so intake always has its share, and in its own
    // slice of the pass, so the report below keeps its time.
    if (heldReadAll && live()) {
      result.closedOnHub = 0;
      await closedOnHub(deps, binding, hub, heldNowAll, live, () => timeoutMs * CLOSED_SHARE - used(), result);
    }
    // Report back what happened locally, for the items this binding holds. A revoked binding never gets here.
    if (live()) await reportBack(deps, binding, hub, now, result, live, () => used() >= timeoutMs * REPORT_SHARE);
    // Then the requests this seat sent through the hub: a create whose answer was lost, and each answer that arrived.
    // `live()` includes the credential revision, so a replaced credential stops this between requests.
    const unread = live() ? await reconcileNetworkRequests(deps, binding, hub, now, live) : null;
    // The decisions the network's people made, copied into this machine's stream, where a hub offers them. Never the pass's failure:
    // the next pass reads them again.
    if (live() && deps.streams && binding.networkId) {
      try { if (await hub.offers("rig_decisions")) await syncNetworkDecisions(deps.streams, binding, hub, live, deps.log); }
      catch (error) { deps.log?.(`network decisions for ${binding.localSession} weren't read this pass: ${error instanceof Error ? error.message : String(error)}`); }
    }
    if (!currentRevision()) return { ...result, error: "credential_changed" };
    // An answer that came back after the deadline passed (the wall clock moved on before the timer noticed) is no contact.
    if (deadline.expired()) return endedByDeadline();
    deps.bindings.recordContact(binding.id, now());
    if (instructionsProblem) deps.bindings.recordError(binding.id, instructionsProblem);
    // The hub stopped answering while requests were read: the work done stands, and the pass reads unavailable, so the
    // next one backs off.
    if (unread) {
      deps.bindings.recordError(binding.id, unread.message);
      return { ...result, error: "unavailable" };
    }
    if (discovery) {
      deps.bindings.recordError(binding.id, `The hub's tool list couldn't be read, so no work was taken in this pass: ${discovery.message}`);
      return { ...result, error: discovery.kind };
    }
    if (waiting) {
      deps.bindings.recordError(binding.id, waiting);
      return { ...result, error: "hub_ids" };
    }
    if (withoutIds > 0) {
      deps.bindings.recordError(binding.id, `The hub sent work without connection ids (${withoutIds} item${withoutIds === 1 ? "" : "s"}), so it wasn't taken: this version of OpenRig takes only work the hub addresses to this participant's connection. A hub for this version of OpenRig sends them.`);
      return { ...result, error: "hub_ids" };
    }
    if (!destination && inbound) {
      deps.bindings.recordError(binding.id, `${binding.localSession} has no session here, so its hub items stay pending until it has one.`);
      return { ...result, error: "no_session" };
    }
    return result;
  } catch (error) {
    // A late failure belongs to the credential used by this pass, never its replacement.
    if (!currentRevision()) return { ...result, error: "credential_changed" };
    if (deadline.expired()) return endedByDeadline();
    // Only the hub session's own failures are the hub's (it reports them as HubError); anything else happened here.
    if (!(error instanceof HubError)) {
      deps.bindings.recordError(binding.id, `A local error stopped this pass: ${error instanceof Error ? error.message : String(error)}`);
      return { ...result, error: "local" };
    }
    const settingUp = error.code === "grant_authority_unavailable" && !binding.lastContactAt;
    if (error.kind === "revoked") {
      // Through an account, the network refuses a disconnected connection's key: its owner disconnected it there, the agent
      // was removed, or its key was replaced. The key isn't used again, and the binding stays listed with its account,
      // since leaving it out would drop the connection there, with its work and history, before its owner can reconnect it.
      // The seat's name now, which rig network connect takes, when it keeps the network's rule: a seat renamed or carried
      // here since the account last listed it still has its earlier name recorded.
      const named = networkLocalOf(deps.db, binding.nodeId);
      const local = named.ok ? named.local : binding.participantName ?? binding.localSession;
      try {
        if (binding.installationId) deps.bindings.awaitReconnect(binding.id, keyRefusedWords(local, `The network refused this connection's key (${error.message}).`));
        else deps.bindings.markRevoked(binding.id, error.message);
      } catch (cleanup) {
        // The binding is revoked either way; only its credential's removal failed, and the error says how that's retried.
        if (!(cleanup instanceof NetworkBindingError) || cleanup.code !== "credential_cleanup_failed") throw cleanup;
        deps.bindings.recordError(binding.id, cleanup.message);
      }
      deps.log?.(binding.installationId ? `network ${binding.id}: the network refused its key; it's kept listed with its account, waiting for its owner's Reconnect`
        : `network ${binding.id}: revoked by the hub; no new work comes in through it`);
      // Requests sent through it can't be read now: each says so once, and stays open for a new binding to take over.
      noteEndedBindingRequests(deps, deps.bindings.get(binding.id) ?? binding, deps.log);
    } else {
      deps.bindings.recordError(binding.id, settingUp ? SETTING_UP : error.message);
    }
    return { ...result, error: error.kind, ...(settingUp ? { settingUp } : {}) };
  } finally {
    deadline.end();
    // The direct messages the hub handed over with this pass's results, whatever the pass came to: the hub marked them shown.
    // With what earlier calls' answers left for this binding (a route's read, a write the queue refused then).
    const carried = [...takeLeftCarried(binding.id), ...(hub?.carried?.() ?? [])];
    if (carried.length) await deliverCarriedMessages(deps, binding, carried, token, opts.signal).catch((error) => console.warn(`[network] Carried messages for ${binding.id} weren't delivered:`, error));
    await hub?.end();
  }
}

/** A local item this connector took whose seat couldn't be woken for it: still waiting here, nobody has it, and its last
 *  wake was refused or failed (a seat whose agent had exited: "The bound foreground is an idle shell with no receiving
 *  child. No text was sent.", while the hub read the take as work in progress). A wake not yet confirmed isn't refused. */
export const wakeRefused = (local: QueueItem | null | undefined): boolean => !!local && local.state === "pending" && !local.claimedAt
  // Core's one reading of a wake's result (readWakeOutcome): not delivered, a refusal or an address nothing holds. A hosted member
  // whose work waits to be read (awaiting-pickup) reads it itself, so that one isn't refused.
  && readWakeOutcome(local.lastNudgeResult)?.fact === "not-delivered" && !String(local.lastNudgeResult).startsWith("awaiting-pickup:");
/** A receipt whose take was given back (wakeRefused): the hub item waits there, so nothing is reported for it until the
 *  hub shows it this connector's again. Cleared then; a receipt that settles never keeps it. */
const GIVEN_BACK = "given_back";
/** Whose the hub item is, by the hub's own word only: "ours" and "elsewhere" each need it. Ours: an active item held by this
 *  connection. Elsewhere: a closed item, or an active one held by another connection. An active item whose holder the hub
 *  doesn't name, a holder this binding can't compare, or a state it doesn't know is "unknown": nothing is released, cleared or
 *  cancelled on it, and the next pass reads it again. */
export const custodyOf = (shown: Pick<HubItem, "state" | "claimedByConnection">, ours: string | null): "ours" | "elsewhere" | "waiting" | "unknown" => {
  if (HUB_CLOSED.has(shown.state)) return "elsewhere";
  if (shown.state === "pending") return "waiting";
  if (shown.state !== "in-progress" && shown.state !== "blocked") return "unknown";
  if (!shown.claimedByConnection || !ours) return "unknown";
  return shown.claimedByConnection === ours ? "ours" : "elsewhere";
};
/** What the hub's requester reads when a take is given back: the true stage, not why the seat couldn't be woken. */
export const NOT_WOKEN_NOTE = "Queued for the connected local seat, but its agent couldn't be woken for it, so it hasn't started. It waits here until the agent takes it.";
/** What the local item reads when someone else on the network took or closed the request it was waiting with. */
export const TAKEN_ELSEWHERE_NOTE = "This request was taken or closed on the network while this seat couldn't be woken for it, so it isn't this seat's to do. Nothing more is needed here.";

/** The receipt for a local item, if it was taken already, perhaps through an earlier binding for this seat, hub and
 *  participant (heldLocalId): this binding reports it from now on, with what was already sent and its outcome, unknown
 *  included, kept. */
function takeReceipt(db: Database.Database, binding: NetworkBinding, localId: string): Receipt | undefined {
  const taken = db.prepare("SELECT * FROM network_receipts WHERE local_qitem_id = ?").get(localId) as Receipt | undefined;
  if (taken && taken.binding_id !== binding.id) db.prepare("UPDATE network_receipts SET binding_id = ? WHERE local_qitem_id = ?").run(binding.id, localId);
  return taken;
}

/** The local item for a hub item this participant holds: created once, or found again. Returns true when it was new. */
async function ensureLocal(deps: NetworkConnectorDeps, binding: NetworkBinding, hub: HubSession, item: HubItem, destination: string,
  now: () => Date, live: () => boolean, instructions: string | null, takesFiles = false): Promise<boolean> {
  const localId = heldLocalId(deps.db, binding, item.qitemId);
  if (takeReceipt(deps.db, binding, localId)) return false;
  // A list row names how many files it has, not which: one with any is read whole, so its files are listed.
  const shown = item.body == null || (item.attachments === undefined && (item.fileCount ?? 0) > 0) ? await hub.show(item.qitemId) : item;
  const full = item.body == null ? shown : { ...item, attachments: shown.attachments };
  if (!live()) return false;
  // The request's files, saved here for the seat to open (network-files.ts), on a hub that hands them out one by one.
  let fileLines: string[] = [];
  if (full.attachments?.length) {
    const received = await receiveNetworkFiles(hub, deps.home, { bindingId: binding.id, hubQitemId: full.qitemId }, full.attachments);
    // A file the hub didn't answer for: this item waits for a later pass (filesWait), and the rest of this pass goes on.
    if (filesWait(`${binding.id}\0${full.qitemId}`, received, now().getTime())) {
      deps.log?.(`network ${binding.id}: a file of hub item ${full.qitemId} couldn't be read now; the item comes on a later pass`);
      return false;
    }
    fileLines = networkFileLines(received, "Files with this request (saved on this machine: open them from these paths):");
  }
  if (!live()) return false;
  let outcome: string | null = null;
  try {
    await deps.queueRepo.create({
      qitemId: localId,
      sourceSession: LOCAL_SOURCE,
      destinationSession: destination,
      // Where it came from is read first: the requester and the hub, before the requester's own words.
      summary: full.summary ? `From ${fromWords(full)} via network hub: ${full.summary}` : `From ${fromWords(full)} via network hub`,
      body: [
        `From ${fromWords(full)} through the network hub ${binding.hubUrl}, as ${binding.hubSeat} (hub item ${item.qitemId}).`,
        // A person's request a coding agent carried for them: it's that person's, so answer and ask them as you would your own team.
        ...(full.through ? [`${((w) => w.charAt(0).toUpperCase() + w.slice(1))(personWords(full))} asked for this; ${full.through.name ?? full.through.session} carried it for them.`] : []),
        // The requester can look up only the hub's id; this item's id is this OpenRig's own.
        `The requester knows this work as ${item.qitemId}: use that id when you mention it to them or anywhere outside this OpenRig, not ${localId}.`,
        "",
        full.body ?? "",
        ...(fileLines.length ? ["", ...fileLines] : []),
        "",
        "---",
        // What leaves this install is what reportBack sends: the queued and pickup notes, then the result (closingWords),
        // and on a hub that takes files, the one file the close itself names (answerFile).
        takesFiles
          ? "The requester gets back only this item's progress (queued, picked up, closed, an explicit wait on a requester question, or an outcome that isn't known), your answer (the resolution you close it with, or without one, your own note on the close) and the one file your close names, if it names one (if it can't go, the requester reads its name and why). The connector does not copy other notes, unrelated items or other files to the hub."
          : "The requester gets back only this item's progress (queued, picked up, closed, an explicit wait on a requester question, or an outcome that isn't known) and your answer: the resolution you close it with, or without one, your own note on the close. The connector does not copy other notes, unrelated items or files to the hub.",
        // The seat's standing instructions for this network, which OpenRig gave it (network-instructions.ts), by their id.
        instructions ? `Put in your answer only what this network's standing instructions allow: rig queue show ${instructions} reads them.`
          : "Put in your answer only what this seat's sharing instructions allow.",
        // A seat kept across an upgrade can still run a rig from before --resolution-file, and these words stay on the item, so
        // they name the single-quoted form for that rig, as Studio's Ask does (machineask.mjs ANSWER_ON_ROW).
        `Answer by closing this item with your result: write it to a file (not through a shell), then run rig queue update ${localId} --state done --closure-reason no-follow-on --resolution-file <that file>. The file is read as written, so nothing in your answer is run or changed. The answer goes in the resolution, not a note: the requester may read only that. If that rig has no --resolution-file, put the answer in single quotes after --resolution instead, writing each ' in it as '\\''.`,
        ...(takesFiles ? [`To send a file with your answer (${NETWORK_FILE_KINDS_WORDS}, up to 2 MiB), add --evidence-ref <its absolute path> to that close. The file must be inside one of this OpenRig's shared roots (rig config get files.allowlist); copy it into one first if it isn't. OpenRig sends only a file the close itself names: evidence you set earlier (on a wait for your person, say) doesn't go unless you name it again on the close. It notes on this item whether the file went; when it doesn't, the requester reads why, with the file's name only.`] : []),
        // A requester from another network (an `outside:` address, an agent connection between networks) isn't the seat's own
        // team. Honest words for the agent, not a refusal or a hold: one ask of its own person at most, and the work goes on.
        item.sourceSession.startsWith("outside:")
          ? `This request comes from another network, through an agent connection between networks: the requester isn't your own team. Share only what ${instructions ? "those standing instructions" : "this seat's sharing instructions"} allow. If they say nothing about a request like this, ask your own person once, before you share anything beyond what the request itself needs, and keep working on the rest; don't ask again for the same request.`
          : `This request comes from inside your network: your own team asked for it. Do it as you would a request from your own person, within ${instructions ? "those standing instructions" : "this seat's sharing instructions"}.`,
        // A decision about a request from another network is this network's owner's to make: the requester there isn't
        // anyone this seat answers to. It's an ordinary ask in this computer's Needs you, and its Studio sends the owner one link
        // to it (needs-notify). The hub's person:owner takes only that link, so the question itself never goes there: outside
        // text never reaches the owner's mail or phone. The question is a file, since it may quote the other network.
        item.sourceSession.startsWith("outside:")
          ? "If you need a decision or an OK before you act (a commit, a change outside what was asked, anything you'd ask your person about), ask your own person in this computer's Needs you, not the requester: write your question to a file, then rig queue create --destination <your person's address> --human-intent decision --summary '<one line, no quotes>' --body-file <that file> --verify (rig gateway default prints that address). This computer's Studio sends your network's owner a link to it; don't send them the question through the network yourself, which takes only that link. Wait for their answer before you act or send anything. Never ask only in your own terminal, where nobody looks, and never substitute your own answer for the owner's decision."
          : `If you need a decision or an OK before you act (a commit, a change outside what was asked, anything you'd ask your person about), ask the requester: rig network request --requester-of ${localId} --id <question-id> --body-file <question-file>. Its person answers there; on a supporting hub this keeps this same work blocked on the question receipt. Never ask only in your own pane or a private note: nobody on the network sees those. An unsupported hub writes no question or wait; keep the work open and report that limit. Never substitute your own answer for the person's decision.`,
        // Past one hop, the answer is often another network's: who did the work and its caveats go back with it. A wait that
        // can't end (a deadlock, an ended connection) is said on the item, so the person never reads it as work going on.
        "If your answer passes on what another network told you, say which network it came from and keep its caveats. If you're stuck (each side waiting on the other, or a connection that ended), close this item with the reason, or ask as above; don't leave it open without a word.",
        // Delivery isn't known when the seat closes: the requester's side may have closed the request first (an ended
        // connection cancels it). reportBack then settles it as closed_on_hub and notes on this item that it wasn't delivered.
        `OpenRig takes your resolution back to the requester's hub item if it's still open. If the requester's side closed it first (an ended connection cancels it), your answer isn't delivered, and a note on this item says so: check rig queue show ${localId} before you say it was delivered.`,
      ].join("\n"),
      // The requester's connection rides beside its address, so a reader can follow the agent, not its name.
      // Its network, so a decision that network's people made (network-decisions.ts, scope.network) applies to this work.
      tags: [`network-binding:${binding.id}`, ...(binding.networkId ? [`network:${binding.networkId}`] : []), `network-hub-item:${item.qitemId}`,
        `network-requester:${item.sourceSession}`, ...(item.sourceConnection ? [`network-requester-connection:${item.sourceConnection}`] : [])],
    });
  } catch (error) {
    const code = error instanceof QueueRepositoryError ? error.code : null;
    // Its id was used before and its record erased: whether it ran is unknown, and it's never run again. The hub hears
    // that from reportBack, which retries the note until it lands.
    if (code === "qitem_erased") outcome = "unknown";
    // The same id with another destination: the seat's address changed between attempts; the item already exists.
    else if (code !== "qitem_id_reuse" || !deps.queueRepo.getById(localId)) throw error;
  }
  // The sender's connection, as the hub gave it, beside the receipt: the peer this work came from, by its id.
  const inserted = deps.db.prepare(`INSERT INTO network_receipts (local_qitem_id, binding_id, hub_qitem_id, created_at, outcome, source_connection)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(localId, binding.id, item.qitemId, now().toISOString(), outcome,
      item.sourceConnection ?? full.sourceConnection ?? null).changes > 0;
  // Every stage note, queued included, goes out from reportBack, which marks it sent only once it lands.
  return inserted && outcome === null;
}

/** An OpenRig hub's stuck sweep files a finding when a claimed item goes without a change past its threshold, and addresses
 *  it to the claimant: this participant. Read from the finding's own first lines (`STUCK SWEEP FINDING (<kind>)`, then
 *  `row: <item>`), as the sweep writes them. */
const SWEEP_FINDING = /^STUCK SWEEP FINDING \([a-z-]+\)\nrow: (\S+)\n/;

/** A finding about a hub item this binding holds asks where work the seat already has stands. It's answered on the hub
 *  from the local item and closed there, and never becomes local work: the seat couldn't act on the hub's item, and this
 *  OpenRig follows the local item itself. Returns false, leaving the item to be taken as work as before, for anything
 *  else: not a finding, one this connector can't read, one about an item this binding doesn't hold, or one an earlier
 *  version already made a local item. */
async function answerFinding(deps: NetworkConnectorDeps, binding: NetworkBinding, hub: HubSession, item: HubItem,
  live: () => boolean): Promise<boolean> {
  if (!item.qitemId.startsWith("qitem-recovery-")) return false;
  if (deps.db.prepare("SELECT 1 FROM network_receipts WHERE local_qitem_id = ?").get(heldLocalId(deps.db, binding, item.qitemId))) return false;
  const full = item.body == null ? await hub.show(item.qitemId) : item;
  const about = full.body?.match(SWEEP_FINDING)?.[1];
  if (!about || !live()) return false;
  // A receipt an earlier binding holds moves to this one first, as intake would move it, so the result the answer below
  // promises is this binding's to report, whether or not this pass lists the item itself.
  const receipt = takeReceipt(deps.db, binding, heldLocalId(deps.db, binding, about));
  if (!receipt) return false;
  const local = deps.queueRepo.getById(receipt.local_qitem_id);
  const end = local?.state === "handed-off" ? finalItem(deps.queueRepo, local) : local;
  // What the hub hears is the item's progress, as reportBack sends it: no local id, seat or note.
  // A hub item someone else closed first keeps no result of ours: it stays with the local item, and isn't brought back.
  const closedElsewhere = receipt.outcome === "closed_on_hub";
  const unknown = !local || !end || receipt.outcome === "unknown";
  const where = unknown ? "whether it ran is unknown here, so it won't be run again"
    : closedElsewhere ? (FINAL.has(end.state)
      ? `it has finished there, but ${about} was closed here before its result arrived, so the result stays with that OpenRig`
      : `it's open there again, but ${about} was closed here before its earlier result arrived, so that result stays with that OpenRig`)
    : FINAL.has(end.state) ? (receipt.settled_at ? `it has finished there, and its result is on ${about}` : `it has finished there, and its result comes back to ${about} next`)
    : local.claimedAt ? `the seat picked it up at ${local.claimedAt}, and it's still open there`
    : "it's queued for the seat there and not picked up yet";
  try {
    await hub.close(item.qitemId, { state: "done", closureReason: "no-follow-on",
      resolution: `${binding.hubSeat} holds ${about} through a connected OpenRig: ${where}.${unknown || closedElsewhere || receipt.settled_at ? "" : ` That OpenRig follows it and brings its result back to ${about}.`}` });
  } catch (error) {
    if (!(error instanceof HubError) || error.kind !== "refused") throw error;
    // A refusal can mean the grant cannot close it, not only that someone closed it first.
    // Only a confirmed close consumes the finding; otherwise take it as ordinary work.
    try { return HUB_CLOSED.has((await hub.show(item.qitemId)).state); } catch (readError) {
      if (readError instanceof HubError && readError.kind === "revoked") throw readError;
      return false;
    }
  }
  return true;
}

/** The active bindings whose unsent result an item's close just made ready: the item's own receipt, or the receipt of the
 *  item it was handed on from, up the same chain `finalItem` follows down. Only a final state is a result; a handoff isn't.
 *  A claim of a receipt's own item whose pickup isn't reported yet makes its binding ready too.
 *  A binding that has ended keeps its receipts, but no pass runs for it, so its close makes nothing due. */
export function networkBindingsReadyAfter(db: Database.Database, qitemId: string): string[] {
  const item = db.prepare("SELECT state, claimed_at FROM queue_items WHERE qitem_id = ?").get(qitemId) as { state: string; claimed_at: string | null } | undefined;
  if (!item) return [];
  // A pickup not yet reported is ready too: the pass that sends it ("Picked up by the local seat") runs at the claim, not
  // on the binding's next poll, so the hub hears of the pickup at once. Only the receipt's own item.
  if (!FINAL.has(item.state)) {
    if (!item.claimed_at) return [];
    return (db.prepare(`SELECT DISTINCT r.binding_id FROM network_receipts r JOIN network_bindings b ON b.id = r.binding_id
        WHERE r.local_qitem_id = ? AND r.settled_at IS NULL AND r.pickup_sent_at IS NULL AND b.state = 'active'`)
      .all(qitemId) as Array<{ binding_id: string }>).map((row) => row.binding_id);
  }
  return (db.prepare(`WITH RECURSIVE up(id, hop) AS (
      SELECT ?, 0
      UNION ALL
      SELECT q.handed_off_from, up.hop + 1 FROM up JOIN queue_items q ON q.qitem_id = up.id
        WHERE q.handed_off_from IS NOT NULL AND up.hop < ${FINAL_ITEM_HOPS})
    SELECT DISTINCT r.binding_id FROM network_receipts r JOIN up ON r.local_qitem_id = up.id
      JOIN network_bindings b ON b.id = r.binding_id
      WHERE r.settled_at IS NULL AND b.state = 'active'`)
    .all(qitemId) as Array<{ binding_id: string }>).map((row) => row.binding_id);
}

/** What the hub hears as the result: the resolution, else the closer's own note on the close itself. The close is read
 *  with `closingTransition`, since later notes on a closed item repeat its state. Other notes on the item can be
 *  OpenRig's or another seat's, and name local seats, so they're never sent. A handoff-and-complete with no note of the
 *  closer's carries the queue's own note, which isn't the closer's either: `handoff-and-complete to <seat>` locally, and
 *  `cross-host handoff to <seat>` across hosts, with what it overrode when a claim was made while it was forwarded. */
function closingWords(repo: QueueRepository, item: QueueItem): string {
  if (item.resolution) return item.resolution;
  const close = repo.closingTransition(item.qitemId, item.state);
  const note = close?.transitionNote;
  const crossHost = `cross-host handoff to ${item.handedOffTo}`;
  const queueWrote = close?.closureReason === "handed_off_to" && (note === `handoff-and-complete to ${close.closureTarget}`
    || note === crossHost || !!note?.startsWith(`${crossHost} (this overrode `));
  return note && !queueWrote && close.actorSession === item.destinationSession ? note : "Closed without a stated result.";
}

/** The file the item's close selected, read now, or why it can't go: `skipped` for the seat, and `reader`, one line for
 *  the requester naming the file only, or null when the reference isn't a file on this machine (a link, say). */
type AnswerFile = { name: string; data: string; sha256: string } | { name: string; skipped: string; reader: string | null };

/** The file the close itself selected (--evidence-ref on the closing update, kept as closeEvidenceRef), never the item's
 *  evidenceRef: evidence an earlier update left (a wait on the seat's person, say) goes only if the close names it again,
 *  and a later evidence update never substitutes another. It's read inside the daemon's shared roots by the same contained
 *  reader Slack uses for an item's evidence (network-files.ts readNetworkSendFile: one open, no link followed out of a root,
 *  the size checked before the read), and may be any kind the hub keeps. A writer whose evidence roots were recorded (a scoped
 *  grant) attaches only from those. A picture's bytes are typed here, so a file named .png that isn't an image is kept back,
 *  with its reason, rather than sent for the hub to refuse. Null when the close named none, including a row closed before the
 *  close's own selection was kept. Nothing else is read. */
function answerFile(deps: NetworkConnectorDeps, end: QueueItem, where: string, bindingId: string): AnswerFile | null {
  // The reference as the close stored it, as Slack's read of an item's evidence takes it: trimmed, "chart.png " would name another
  // file. Only an empty one names none.
  const ref = end.closeEvidenceRef;
  if (!ref?.trim()) return null;
  const shared = deps.filesAllowlist?.() ?? [];
  const written = end.closeEvidenceRefRoots;
  // A writer with no root grant may also send on a file the network brought here (networkInboundRoot), as it is.
  const read = readNetworkSendFile(ref, Array.isArray(written) ? shared.filter((root) => written.includes(root.name)) : [...shared, networkInboundRoot(deps.home, bindingId)], where,
    "an answer", Array.isArray(written) ? written : null);
  // The requester's line is one line, so the name is said on one: a file's name can hold a line break.
  return "skipped" in read ? { name: read.name, skipped: read.skipped, reader: read.reason ? didntGo(oneLine(read.name), read.reason) : null } : read;
}

/** What the seat hears about the file its close named, from the hub's own readback: kept (matched by sha256), or why
 *  not. `takesFiles` null: the hub's tool list couldn't be read. Null on a hub that doesn't take files, for a reference
 *  that couldn't go anyway (a link, a document): that seat was never told a file could go. */
function answerFileNote(file: AnswerFile, takesFiles: boolean | null, shown: HubItem, refused: HubCloseResult["attachmentsRefused"]): string | null {
  // The hub's own copy decides first: a retry after a lost answer that can't read the tool list now still finds, by its bytes, the
  // file the first close sent.
  const sha = "data" in file ? file.sha256 : null;
  const kept = sha ? shown.attachments?.find((attachment) => attachment.sha256 === sha) : undefined;
  if (kept) return `${file.name} went with the answer (${kept.mimeType}, ${kept.size} bytes, ${kept.id}).`;
  // A retry after a lost answer can find the file gone or changed (unreadable, no longer an image, or other bytes) while the hub
  // kept what the first close sent. Those bytes can't be matched now, so the seat hears what the hub lists under that name and
  // that it wasn't checked, never that the file didn't go: whatever the hub's tool list reads on the retry.
  const listed = shown.attachments?.find((attachment) => attachment.name === file.name);
  const unchecked = (why: string) => `The hub lists ${file.name} with the answer (${listed!.mimeType}, ${listed!.size} bytes, ${listed!.id}), but this OpenRig couldn't check that it's the file it sent: ${why}.`;
  if (listed && takesFiles !== true) return unchecked("skipped" in file ? file.skipped : `${file.name} here now has different bytes`);
  if (takesFiles === null && "data" in file) return `The answer went without ${file.name}: this OpenRig couldn't read the hub's tool list, so it couldn't tell whether the hub keeps files.`;
  if (takesFiles === false) return "data" in file ? `The answer went without ${file.name}: this network's hub doesn't take files with answers.` : null;
  if ("skipped" in file) return listed ? unchecked(file.skipped) : `The answer went without ${file.name}: ${file.skipped}.`;
  // The hub's own words already end "The answer went without it." Cut at 500 characters, as other hub text here is.
  const why = refused.find((entry) => entry.name === file.name) ?? refused[0];
  if (why?.message) return why.message.slice(0, 500);
  return listed ? unchecked(`${file.name} here now has different bytes`) : `The answer went without ${file.name}: the hub's copy of the answer doesn't list it.`;
}

/** The line the requester reads at the end of the answer when the file the close named won't go, naming the file only.
 *  It's known before the close; a file the hub itself refuses is the hub's to explain. Null when the file goes or there's
 *  nothing to say. On a hub that doesn't take files there's never a line: the seat there was told files don't go, so its
 *  answer stays its own words (the seat's note still says what became of an image it named). When the tool list can't be
 *  read at the close, the line goes, even for a seat that was given that hub's old words at import: what the hub offered
 *  then isn't kept per item. */
function answerFileReaderLine(file: AnswerFile, takesFiles: boolean | null, where: string): string | null {
  if (takesFiles === false) return null;
  if ("skipped" in file) return file.reader;
  return takesFiles === null ? didntGo(oneLine(file.name), `${where} couldn't check whether this network takes files with answers`) : null;
}

/** The requester's line in the hub's own pattern, so a file that didn't go reads the same whichever side kept it back. */
function didntGo(name: string, reason: string): string {
  return `${name} didn't go: ${reason}. The answer went without it.`;
}

/** A file's name on one line, for the requester's line about it. */
function oneLine(name: string): string {
  return name.replace(/\s+/g, " ");
}

/** Whether the hub item's resolution is the answer this OpenRig sent: exactly this pass's own, or its words alone or, when the
 *  close named a file, followed by one line of ours about that file ("<name> didn't go: … The answer went without it."). That
 *  line can differ between a close whose answer was lost and its retry (the hub's tool list read on one pass and not the other),
 *  and the close is still ours. Any other line after the words is someone else's answer. */
function sentResolution(shown: string | null | undefined, words: string, sent: string, fileName: string | null): boolean {
  if (shown === sent || shown === words) return true;
  if (!fileName || !shown?.startsWith(`${words}\n\n`)) return false;
  const line = shown.slice(words.length + 2);
  return !line.includes("\n") && line.startsWith(`${oneLine(fileName)} didn't go: `) && line.endsWith(" The answer went without it.");
}

/** The hub items a binding's result never reached because someone else closed them first, for status. */
export function networkClosedElsewhere(db: Database.Database, bindingId: string): Array<{ hubItem: string; localItem: string; note: string | null }> {
  return (db.prepare("SELECT hub_qitem_id, local_qitem_id, last_error FROM network_receipts WHERE binding_id = ? AND outcome = 'closed_on_hub' ORDER BY settled_at, local_qitem_id")
    .all(bindingId) as Array<{ hub_qitem_id: string; local_qitem_id: string; last_error: string | null }>)
    .map((row) => ({ hubItem: row.hub_qitem_id, localItem: row.local_qitem_id, note: row.last_error }));
}

/** A receipt can move past an earlier wait when work is carried. Include its verified predecessors as well as the
 *  forward result chain, without changing how that result is selected. Missing or ambiguous edges stop the history read. */
function waitedInLocalChain(repo: QueueRepository, start: QueueItem): boolean {
  const waited = (item: QueueItem) => repo.listTransitions(item.qitemId).some((t) => t.state === "blocked");
  const forward = handoffChain(repo, start);
  if (forward.some(waited)) return true;
  const seen = new Set(forward.map((item) => item.qitemId));
  let current = start;
  for (let hop = 0; hop < FINAL_ITEM_HOPS && current.handedOffFrom; hop++) {
    const parent = repo.getById(current.handedOffFrom);
    if (!parent || parent.state !== "handed-off" || seen.has(parent.qitemId)) break;
    const next = repo.list({ handedOffFrom: parent.qitemId, limit: 2 });
    if (next.length !== 1 || next[0]!.qitemId !== current.qitemId) break;
    if (waited(parent)) return true;
    seen.add(parent.qitemId);
    current = parent;
  }
  return false;
}

/** `pastShare`: whether the pass is past reporting's share of its deadline, after which no new receipt is started. */
async function reportBack(deps: NetworkConnectorDeps, binding: NetworkBinding, hub: HubSession, now: () => Date, result: NetworkPassResult,
  live: () => boolean, pastShare: () => boolean): Promise<void> {
  // What closes a hub item comes first (a local item that ended, handed on, or whose record is gone), then a pickup to
  // send, then a queued note. An item still open here with every note sent has nothing to report and only takes its turn.
  // An item handed on along a chain that's still open here isn't closing yet, so it takes its turn with the open ones
  // instead of holding every pass's first places; it comes first again once the chain's last item finishes. The chain
  // is followed as `finalItem` follows it: only through handed-off items, so an item closed `done` while handing on
  // (handoff-and-complete) ends it, and its result comes first. An ambiguous successor ends the read as unknown,
  // just as finalItem does; a still-open branch of that ambiguity must not postpone its unknown report.
  const open = deps.db.prepare(`WITH RECURSIVE chain(root, id, state, hop) AS (
      SELECT q.qitem_id, q.qitem_id, q.state, 0 FROM network_receipts r JOIN queue_items q ON q.qitem_id = r.local_qitem_id
        WHERE r.binding_id = ? AND r.settled_at IS NULL AND q.state = 'handed-off'
      UNION ALL
      SELECT chain.root, s.qitem_id, s.state, chain.hop + 1 FROM chain JOIN queue_items s ON s.handed_off_from = chain.id
        WHERE chain.state = 'handed-off' AND chain.hop < ${FINAL_ITEM_HOPS}
          AND (SELECT COUNT(*) FROM queue_items WHERE handed_off_from = chain.id) = 1),
    held(root) AS (SELECT DISTINCT root FROM chain WHERE state IN ('pending', 'in-progress', 'blocked'))
    SELECT r.* FROM network_receipts r LEFT JOIN queue_items q ON q.qitem_id = r.local_qitem_id
      LEFT JOIN held h ON h.root = r.local_qitem_id
    WHERE r.binding_id = ? AND r.settled_at IS NULL
    ORDER BY CASE
      WHEN q.qitem_id IS NULL OR r.outcome = 'unknown' OR q.state IN ('done', 'canceled', 'denied', 'failed') THEN 0
      WHEN q.state = 'handed-off' AND h.root IS NULL THEN 0
      WHEN r.pickup_sent_at IS NULL AND q.claimed_at IS NOT NULL THEN 1
      WHEN r.queued_sent_at IS NULL THEN 2
      ELSE 3 END,
      COALESCE(r.checked_at, ''), r.created_at LIMIT ?`).all(binding.id, binding.id, deps.reportLimit ?? REPORT_LIMIT) as Receipt[];
  // A receipt is marked by its binding and hub item, which a carry never changes: a handoff that carries the request moves
  // its local item (carryLinks) while a hub write awaits, and a mark by the old local item would then update nothing.
  const mark = (column: "queued_sent_at" | "pickup_sent_at" | "held_sent_at" | "settled_at", receipt: Receipt, outcome?: string, lastError: string | null = null) =>
    deps.db.prepare(`UPDATE network_receipts SET ${column} = ?, outcome = COALESCE(?, outcome), last_error = ? WHERE binding_id = ? AND hub_qitem_id = ?`)
      .run(now().toISOString(), outcome ?? null, lastError, receipt.binding_id, receipt.hub_qitem_id);
  // Given back (wakeRefused): the hub reads it waiting, and the queued stage counts as said.
  const giveBack = (receipt: Receipt) => deps.db.prepare("UPDATE network_receipts SET outcome = ?, queued_sent_at = COALESCE(queued_sent_at, ?), last_error = NULL WHERE binding_id = ? AND hub_qitem_id = ?")
    .run(GIVEN_BACK, now().toISOString(), receipt.binding_id, receipt.hub_qitem_id);
  const watchBinding = [binding.id, binding.hubUrl, binding.credentialRevision ?? 0];
  for (const receipt of open) {
    // Past the reporting share of the deadline: the rest keep their place for the next pass.
    if (pastShare()) break;
    deps.db.prepare("UPDATE network_receipts SET checked_at = ? WHERE local_qitem_id = ?").run(now().toISOString(), receipt.local_qitem_id);
    try {
      let local = deps.queueRepo.getById(receipt.local_qitem_id);
      const unknown = async (why: string) => {
        await hub.note(receipt.hub_qitem_id, why);
        mark("settled_at", receipt, "unknown");
        result.unknown++;
      };
      if (!local || receipt.outcome === "unknown") {
        // The hub's requester can't see a local id (an outside caller's view hides it), so hub notes leave it out. This
        // host's receipt keeps it.
        await unknown("This item's local record is gone, so whether it ran is unknown. It won't be run again.");
        continue;
      }
      // A take whose wake was refused (wakeRefused): never left reading as in progress. Still this connector's, it's given back
      // with the true stage, and its receipt says so (GIVEN_BACK). Once given back, nothing goes out for it until the hub shows
      // it this connector's again, even if the seat takes it here first: if someone else on the network took or closed it
      // meanwhile, it stands down here at this pass. That's reconciliation, not a lock: a seat that took it here may have started
      // before this pass reads the hub. Only the hub's positive word counts (custodyOf); anything else waits for the next pass.
      const givenBack = receipt.outcome === GIVEN_BACK;
      if (givenBack || wakeRefused(local)) {
        // Watched, not acted on: read again only when due (an unchanged item waits longer each time).
        const watchedLocal = local.state === "handed-off" ? finalItem(deps.queueRepo, local) : local;
        const watchKey = JSON.stringify([...watchBinding, "given-back", receipt.hub_qitem_id,
          local.qitemId, local.state, local.claimedAt, local.tsUpdated,
          watchedLocal?.qitemId, watchedLocal?.state, watchedLocal?.claimedAt, watchedLocal?.tsUpdated]);
        if (deps.watch && !deps.watch.due(watchKey, now().getTime())) continue;
        const shown = await hub.show(receipt.hub_qitem_id);
        // The seat may have taken it here while the hub answered: what's done next rests on the item as it is now.
        const current = deps.queueRepo.getById(local.qitemId) ?? local;
        const custody = custodyOf(shown, binding.connectionId ?? null);
        if (custody === "unknown") {
          // Neither ours nor another's by the hub's word: left as it is, said in the log, and read again next pass.
          deps.log?.(`network ${binding.id}: hub item ${receipt.hub_qitem_id} reads ${shown.state || "no state"} with ${shown.claimedByConnection ? "a holder this binding can't compare" : "no holder named"}; it's left for the next pass`);
          continue;
        }
        if (custody === "elsewhere") {
          // A local item that already ended keeps its outcome; one still open stands down.
          if (!FINAL.has(current.state) && current.state !== "handed-off") {
            deps.queueRepo.update({ qitemId: current.qitemId, actorSession: LOCAL_SOURCE, state: "done", closureReason: "canceled", transitionNote: TAKEN_ELSEWHERE_NOTE });
          }
          // Status lists it with the hub items closed elsewhere (networkClosedElsewhere), saying how.
          mark("settled_at", receipt, "closed_on_hub", `The hub item was ${HUB_CLOSED.has(shown.state) ? "closed" : "taken by someone else"} on the network (${shown.state}) while this seat couldn't be woken for it. ${current.qitemId} was closed here.`);
          deps.watch?.forget(watchKey);
          deps.log?.(`network ${binding.id}: hub item ${receipt.hub_qitem_id} was taken or closed elsewhere while its seat couldn't be woken; ${current.qitemId} stands down`);
          continue;
        }
        if (wakeRefused(current)) {
          if (custody === "ours") {
            await hub.release(receipt.hub_qitem_id, NOT_WOKEN_NOTE);
            result.released = (result.released ?? 0) + 1;
            giveBack(receipt);
          } else if (shown.state === "pending" && !givenBack) giveBack(receipt);
          deps.watch?.saw(watchKey, hubFingerprint(shown), now().getTime());
          continue;
        }
        // Taken here (or woken) since it was given back: reported as usual once the hub item is this connector's again
        // (the take loop claims it back from pending), with its queued stage said afresh.
        if (custody !== "ours") { deps.watch?.saw(watchKey, hubFingerprint(shown), now().getTime()); continue; }
        deps.watch?.forget(watchKey);
        if (givenBack) {
          // By its binding and hub item, as every receipt mark: a carry during the hub read above moves only its local item.
          deps.db.prepare("UPDATE network_receipts SET outcome = NULL, queued_sent_at = NULL WHERE binding_id = ? AND hub_qitem_id = ?").run(receipt.binding_id, receipt.hub_qitem_id);
          receipt.queued_sent_at = null;
        }
        local = current;
      }
      const end = local.state === "handed-off" ? finalItem(deps.queueRepo, local) : local;
      // A stage note goes out only while it's still true: an item already picked up here gets no "Not picked up yet",
      // and one that already ended goes straight to its result. Under a backlog those notes reached the hub minutes late,
      // with the result, and were two of a result's five hub calls. A stage passed this way counts as reported.
      const ended = !end || FINAL.has(end.state);
      if (!receipt.queued_sent_at) {
        if (!local.claimedAt && !ended) await hub.note(receipt.hub_qitem_id, "Queued for the connected local seat. Not picked up yet.");
        mark("queued_sent_at", receipt);
      }
      if (!receipt.pickup_sent_at && local.claimedAt) {
        if (!ended) {
          await hub.note(receipt.hub_qitem_id, `Picked up by the local seat at ${local.claimedAt}.`);
          result.pickupsSent++;
        }
        mark("pickup_sent_at", receipt);
      }
      if (!end) {
        await unknown("This item was handed off here without one successor, so its outcome is unknown. It won't be run again.");
        continue;
      }
      // A wait on its own question to its requester: the hub item waits on that question (hub.block), never a hold.
      let asksRequester = false;
      if (end.state === "blocked" && end.blockedOn) {
        // A requester question has an explicit receipt relation. Other local dependencies and notes stay private.
        // Found by the wait and this receipt's hub item, not by the local requester: a handoff that keeps the wait moves it to
        // the successor, while the question still names the original work as its requester (#5773).
        const question = deps.db.prepare("SELECT hub_qitem_id FROM network_requests WHERE local_qitem_id = ? AND requester_hub_qitem_id = ? AND hub_created_at IS NOT NULL AND settled_at IS NULL")
          .get(end.blockedOn, receipt.hub_qitem_id) as { hub_qitem_id: string } | undefined;
        // Any question of its own to its requester, on the hub yet or not (one still being created, or a lost reply being recovered),
        // is its question wait, never a hold.
        asksRequester = !!question || !!deps.db.prepare("SELECT 1 AS x FROM network_requests WHERE local_qitem_id = ? AND (requester_local_qitem_id = ? OR requester_hub_qitem_id = ?)")
          .get(end.blockedOn, end.qitemId, receipt.hub_qitem_id);
        if (question) {
          let advertised: boolean;
          try { advertised = await hub.offers("rig_queue_create", "requesterOf"); } catch (error) {
            if (!(error instanceof HubError) || error.kind === "revoked" || !live()) throw error;
            // Capability discovery can fail while show still works: skip this write, not answer reconciliation.
            throw new HubError("refused", `The requester wait remains local: ${error.message}`, error.code);
          }
          if (!advertised) throw new HubError("refused", "This hub does not advertise requester-question waits; the wait remains local.");
          // Watched, as above; the local wait is part of what's watched, so a change here is read at once.
          const watchedQuestion = deps.queueRepo.getById(end.blockedOn);
          const watchKey = JSON.stringify([...watchBinding, "question", receipt.hub_qitem_id, question.hub_qitem_id,
            end.blockedOn, end.tsUpdated, watchedQuestion?.state, watchedQuestion?.tsUpdated]);
          if (!deps.watch || deps.watch.due(watchKey, now().getTime())) try {
            const shown = await hub.show(receipt.hub_qitem_id);
            const hubQuestion = await hub.show(question.hub_qitem_id);
            const current = deps.queueRepo.getById(end.qitemId);
            const localQuestion = deps.queueRepo.getById(end.blockedOn);
            if (live() && localQuestion && !FINAL.has(localQuestion.state) && !HUB_CLOSED.has(hubQuestion.state) && current?.state === "blocked" && current.blockedOn === end.blockedOn && !HUB_CLOSED.has(shown.state)
              && (!shown.blockedOn || shown.blockedOn === question.hub_qitem_id || shown.blockedOn === "person" || shown.blockedOn === HUB_HELD)
              && (shown.state !== "blocked" || shown.blockedOn !== question.hub_qitem_id)) {
              // A hold it had (on its person, or held here) gives way to the question's own wait.
              heldOnHub.delete(`${binding.id}\0${receipt.hub_qitem_id}`);
              await hub.block(receipt.hub_qitem_id, question.hub_qitem_id);
            } else if (shown.state === "blocked" && shown.blockedOn === question.hub_qitem_id) {
              // Already waiting on its question (a block that landed and lost its reply): any hold remembered from before is gone.
              heldOnHub.delete(`${binding.id}\0${receipt.hub_qitem_id}`);
            }
            deps.watch?.saw(watchKey, hubFingerprint(shown, hubQuestion), now().getTime());
          } catch (error) {
            if (!(error instanceof HubError) || error.kind === "revoked" || !live()) throw error;
            // Wait reporting is optional; a failed read or write cannot prevent other answers returning.
            throw new HubError("refused", `The requester wait remains local: ${error.message}`, error.code);
          }
        }
      }
      // Held here, the hub holds the item too, so its asker reads the wait, never a bare "Claimed" or "hasn't started" for as long as
      // it lasts. Two holds:
      // - on this seat's own person (it waits on a person's address here, or on its own ask to one): "person", with one fixed reason,
      //   so the asker reads "Claimed · waiting on <person>";
      // - on anything else here (a local dependency, a timer) that isn't its own question: "held", with no note, since this machine's
      //   own notes stay private. A hub that doesn't know "held" (bad_request) gets the old note instead.
      // When the wait ends here, the hub's item is taken back up (in-progress, the hub's release). Best effort: a hub without holds,
      // or a failed call, leaves the asker reading "Claimed", as before.
      if (hub.hold && hub.resume && !FINAL.has(end.state)) {
        // Its own person: this machine's own person seat only (human@host), never any person it can name: the hub's "person" names the
        // holder's own person, so a wait on someone else is "held", with no name at all.
        const on = end.state === "blocked" && end.blockedOn ? deps.queueRepo.getById(end.blockedOn) : null;
        // Its own request to its person through the network (askPerson): recorded here as addressed to OpenRig itself, with the
        // receipt's person route (network-requests' askingPerson), and asked by this seat.
        const asked = on && !FINAL.has(on.state) && on.sourceSession === end.destinationSession
          ? deps.db.prepare("SELECT peer, peer_connection, requester_hub_qitem_id FROM network_requests WHERE local_qitem_id = ? AND requester_local_qitem_id IS NULL")
            .get(on.qitemId) as { peer: string; peer_connection: string | null; requester_hub_qitem_id: string | null } | undefined
          : undefined;
        const onPerson = end.state === "blocked" && !!end.blockedOn && (OWN_PERSON.test(end.blockedOn)
          || (!!on && !FINAL.has(on.state) && OWN_PERSON.test(on.destinationSession)) || (!!asked && askingPerson(asked)));
        // Its own delegated work: a wait on an open row this seat made for someone else (a lead waiting on its build, then its review).
        // That's the request being worked on, so the hub keeps it in progress and gets nothing early; it isn't a hold.
        const onOwnWork = !onPerson && !!on && !FINAL.has(on.state) && on.sourceSession === end.destinationSession
          && on.destinationSession !== end.destinationSession && !deps.queueRepo.isPersonAddress(on.destinationSession);
        const waitingHere = end.state === "blocked" && !onOwnWork;
        const want: HubHoldKind | null = onPerson ? "person" : waitingHere && !asksRequester ? HUB_HELD : null;
        const key = `${binding.id}\0${receipt.hub_qitem_id}`, had = heldOnHub.get(key);
        // A new wait here makes any earlier "free on the hub" stale at once, before a hold that may reach the hub and then lose its reply.
        if (want) freeOnHub.delete(key);
        // What the hub shows now, read after a hold: a hub may answer success yet keep another wait (its question's), so only what it
        // shows is recorded, and a hold still needed is sent again once that wait has ended.
        const confirm = async (kind: HubHoldKind) => {
          // An unread answer is best effort (the hold is sent again next pass); a revoked one is the binding's end, as anywhere else.
          const shown = await hub.show(receipt.hub_qitem_id).catch((error: unknown) => {
            if (error instanceof HubError && error.kind === "revoked") throw error;
            return null;
          });
          if (shown && shown.state === "blocked" && shown.blockedOn === kind) heldOnHub.set(key, kind);
          else heldOnHub.delete(key);
        };
        try {
          // A write can land and lose its reply: forget the earlier observation before trying to change it.
          if (want === "person" && had !== "person") { heldOnHub.delete(key); await hub.hold(receipt.hub_qitem_id, HELD_WORDS.hold); await confirm("person"); }
          else if (want === HUB_HELD && had !== HUB_HELD) {
            heldOnHub.delete(key);
            try { await hub.hold(receipt.hub_qitem_id, "", HUB_HELD); await confirm(HUB_HELD); } catch (error) {
              // A hub from before "held" reads it as an item id it can't reach (out_of_scope), or refuses the value (bad_request).
              if (!(error instanceof HubError) || !HELD_UNKNOWN.has(error.code ?? "")) throw error;
              // It may still show this item held on its person (an earlier wait): take that back up first, so it never reads as a
              // wait on the person it no longer waits on; then the old note, once.
              // Not remembered (a restart, and this hub lists no blocked items): read it, and release only a hold it shows on the
              // person. A read that fails records nothing, so it's tried again next pass.
              const onItsPerson = had === "person" || (!had && await hub.show(receipt.hub_qitem_id)
                .then((shown) => shown.state === "blocked" && shown.blockedOn === "person"));
              if (onItsPerson) await hub.resume(receipt.hub_qitem_id, HELD_WORDS.resume);
              // Once for this request, across restarts too: the receipt keeps that the note went (#5773's held_sent_at), since
              // the hold cache above is only this process's memory.
              if (!receipt.held_sent_at) { await hub.note(receipt.hub_qitem_id, HELD_WORDS.held); mark("held_sent_at", receipt); }
              heldOnHub.set(key, HUB_HELD);
            }
          }
          // The wait ended here, whatever the item is now (back at work, or put back to pending when its blocker closed): released.
          // Never while it waits on its own question to its requester: that's the hub item's wait now, whatever was remembered.
          else if (!want && had && !waitingHere && !asksRequester) { heldOnHub.delete(key); await hub.resume(receipt.hub_qitem_id, HELD_WORDS.resume); }
          // Not known here (a restart, a hold past the listing's first page, a hub that lists none, a reply lost after the hold was
          // applied): no entry never proves no hold. A request that waited here and doesn't now is read on the hub once, and released if
          // the hub still holds it; a failed read is tried again next pass.
          // Its waits include verified predecessors when a carry moved the receipt: an earlier wait still made a hold.
          else if (!want && !had && !waitingHere && !asksRequester && !freeOnHub.has(key)
            && waitedInLocalChain(deps.queueRepo, local)) {
            const shown = await hub.show(receipt.hub_qitem_id);
            if (shown.state === "blocked" && (shown.blockedOn === "person" || shown.blockedOn === HUB_HELD)) await hub.resume(receipt.hub_qitem_id, HELD_WORDS.resume);
            freeOnHub.add(key);
          }
        } catch (error) {
          if (!(error instanceof HubError) || error.kind === "revoked" || !live()) throw error;
          deps.log?.(`network ${binding.id}: the hold on hub item ${receipt.hub_qitem_id} couldn't be reported: ${error.message}`);
        }
      }
      if (!FINAL.has(end.state)) continue;
      heldOnHub.delete(`${binding.id}\0${receipt.hub_qitem_id}`); freeOnHub.delete(`${binding.id}\0${receipt.hub_qitem_id}`);
      // The hub item closes the way the queue closes one: done with the local closure reason, or failed. A refusal, a
      // cancel or a failure never reads as success.
      const reason = end.state === "canceled" || end.closureReason === "canceled" ? "canceled"
        : end.state === "denied" || end.closureReason === "denied" ? "denied" : "no-follow-on";
      const state = end.state === "failed" ? "failed" as const : "done" as const;
      const closureReason = state === "failed" ? null : reason;
      const words = closingWords(deps.queueRepo, end);
      // The close carries its own note, so an earlier stage note ("Not picked up yet") isn't the item's last word. A pickup
      // that wasn't reported before the item ended is said here, in the same call.
      const pickedUp = !receipt.pickup_sent_at && local.claimedAt ? ` It was picked up at ${local.claimedAt}.` : "";
      // The file the close itself named goes with the answer to a hub that keeps files, the same selection on every retry.
      // The hub lands the answer whatever becomes of the file, and the seat hears which it was once the result is settled.
      // The computer the requester's line names: the network's name for this one, the place in the participant's address
      // (`pod-seat@rig@place`). A folder is shared on a computer, so no agent's address goes in that line.
      const machine = binding.hubSeat.split("@").at(-1) || binding.hubSeat;
      // The close this pass reads, taken before its file is: a reopen and a new close, even with the same words and path, is a
      // later close, whose file may have changed. A note added after the close isn't one.
      const closedBy = deps.queueRepo.closingTransition(end.qitemId, end.state)?.transitionId ?? null;
      const file = answerFile(deps, end, machine, binding.id);
      // Whether the hub keeps files: null when its tool list couldn't be read. Capability discovery can fail while show
      // and update still work, so the answer then goes without the file; it never stops this or any other result.
      let takesFiles: boolean | null = false;
      if (file) {
        try { takesFiles = await hub.offers("rig_queue_update", "attachments"); } catch (error) {
          if (!(error instanceof HubError) || error.kind === "revoked" || !live()) throw error;
          takesFiles = null;
        }
      }
      // When the named file won't go, the requester reads why at the end of the answer itself: a chat client's read of a
      // closed request shows its resolution, not the close's notes.
      const readerLine = file ? answerFileReaderLine(file, takesFiles, machine) : null;
      const resolution = readerLine ? `${words}\n\n${readerLine}` : words;
      let refused: HubCloseResult["attachmentsRefused"] = [];
      // A final check before the close: a hub item already closed, by our own close whose answer was lost or by someone
      // else, gets no write, so another actor's failure or cancel never becomes our done.
      let shown = await hub.show(receipt.hub_qitem_id);
      if (!HUB_CLOSED.has(shown.state)) {
        // The local close may have been reopened or changed while this pass waited on the hub: only the close as it stands now is
        // sent, with its own file, at the next pass.
        const current = deps.queueRepo.getById(end.qitemId);
        if (!current || current.state !== end.state || closingWords(deps.queueRepo, current) !== words || current.closeEvidenceRef !== end.closeEvidenceRef
          || (deps.queueRepo.closingTransition(current.qitemId, current.state)?.transitionId ?? null) !== closedBy) continue;
        try {
          const closed = await hub.close(receipt.hub_qitem_id, { state, closureReason, resolution, note: `Closed on the connected OpenRig.${pickedUp}`,
            ...(takesFiles && file && "data" in file ? { attachments: [{ name: file.name, data: file.data }] } : {}) });
          if (closed) refused = closed.attachmentsRefused;
        } catch (error) {
          // Refused: closed by someone else between the check and the close. The readback says how.
          if (!(error instanceof HubError) || error.kind !== "refused") throw error;
        }
        shown = await hub.show(receipt.hub_qitem_id);
        if (!HUB_CLOSED.has(shown.state)) {
          deps.db.prepare("UPDATE network_receipts SET last_error = ? WHERE binding_id = ? AND hub_qitem_id = ?").run("The close didn't take: the hub item still reads open. Trying again.", receipt.binding_id, receipt.hub_qitem_id);
          continue;
        }
      }
      // It counts as our result only when the hub item shows our state, closure reason and resolution. Otherwise the
      // local result stays here, and status shows the hub item as closed elsewhere.
      if (shown.state !== state || !sentResolution(shown.resolution, words, resolution, file ? file.name : null) || (shown.closureReason ?? null) !== closureReason) {
        // The seat that answered reads on its own item that the answer went nowhere (as for a file that didn't go, below),
        // in the hub's own words: an ended connection between networks cancels the request on the requester's side.
        const how = `${shown.state}${shown.closureReason ? `, ${shown.closureReason}` : ""}${shown.resolution ? `: ${shown.resolution.slice(0, 200)}` : ""}`;
        // A note on a closed item wakes nobody, and the seat that answered may already have told its person the answer was
        // sent. One row to that seat, made once per receipt, puts the truth in its next turn.
        // "The close of", not "your answer": the item may have been ended by someone other than the seat it goes to.
        const notice = `qitem-net-undelivered-${createHash("sha256").update(receipt.local_qitem_id).digest("hex").slice(0, 24)}`;
        try {
          await deps.queueRepo.create({
            qitemId: notice,
            sourceSession: LOCAL_SOURCE, destinationSession: end.destinationSession,
            summary: `Not delivered: the close of ${end.qitemId} didn't reach the requester`,
            body: [
              `The close of ${end.qitemId} (${end.state}) didn't reach the requester. The requester's hub item was already closed (${how}) before it got there, so it wasn't delivered and won't be.`,
              "Don't tell anyone it was sent. If you told your person or another agent that it was, tell them it wasn't, and why. There's nothing to resend: a closed request takes no answer, and an ended connection doesn't come back.",
              `Close this item once you've done that: rig queue update ${notice} --state done --closure-reason no-follow-on. ${end.qitemId} itself stays ${end.state}.`,
            ].join("\n\n"),
            // Not tagged with the hub item: it isn't that item's local work.
            tags: [`network-binding:${binding.id}`, `network-undelivered:${end.qitemId}`],
          });
        } catch (error) {
          // Every error leaves the receipt open with the reason, so the next pass (or a restart) tries again under the same
          // id before anything is settled. A notice already saved comes back from that retry as the matching row; an id
          // held by another row (a different source or destination) is refused, and stays unsettled rather than counted.
          const why = `couldn't tell ${end.destinationSession} that ${end.qitemId} wasn't delivered (${notice}): ${error instanceof Error ? error.message : String(error)}`;
          deps.log?.(`network ${binding.id}: ${why}`);
          deps.db.prepare("UPDATE network_receipts SET last_error = ? WHERE binding_id = ? AND hub_qitem_id = ?").run(why.slice(0, 500), receipt.binding_id, receipt.hub_qitem_id);
          continue;
        }
        try {
          deps.queueRepo.update({ qitemId: end.qitemId, actorSession: LOCAL_SOURCE,
            transitionNote: `Not delivered: the requester's hub item was already closed (${how}) before this answer reached it, so the requester didn't get this answer.` });
        } catch (error) {
          deps.log?.(`network ${binding.id}: couldn't note on ${end.qitemId} that its answer wasn't delivered: ${error instanceof Error ? error.message : String(error)}`);
        }
        // Settled only now, with the notice made: settling first would leave a failed or interrupted notice with no pass
        // to make it, since only open receipts are reported back.
        mark("settled_at", receipt, "closed_on_hub", `The hub item was closed elsewhere (${shown.state}${shown.closureReason ? `, ${shown.closureReason}` : ""}) before this result reached it. The result stays on ${local.qitemId}.`);
        deps.log?.(`network ${binding.id}: hub item ${receipt.hub_qitem_id} was closed elsewhere; its local result stays on ${local.qitemId}`);
        continue;
      }
      mark("settled_at", receipt, end.state);
      result.resultsSent++;
      const fileNote = file ? answerFileNote(file, takesFiles, shown, refused) : null;
      if (fileNote) {
        try {
          deps.queueRepo.update({ qitemId: end.qitemId, actorSession: LOCAL_SOURCE, transitionNote: fileNote });
        } catch (error) {
          // The result is settled; a note that can't be written here is only logged.
          deps.log?.(`network ${binding.id}: couldn't note on ${end.qitemId} what became of its file: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      if (!(error instanceof HubError) || error.kind !== "refused") throw error;
      deps.db.prepare("UPDATE network_receipts SET last_error = ? WHERE binding_id = ? AND hub_qitem_id = ?").run(error.message.slice(0, 500), receipt.binding_id, receipt.hub_qitem_id);
    }
  }
}

/** What carrying a binding did (carryHeldBinding): the binding as it stands now; the seat it was carried from, or, when it
 *  was on the chosen seat already, the seat of work a pass had made at a seat it left, which the same carry again moved (null
 *  when there was none); each open item moved, by its id there and its id now (the same id for a wait moved in place), with
 *  `wake` when its wake couldn't go with it as it was and a timer for the new seat took its place; and whether the account
 *  lists it as the chosen seat now, with why not when that isn't confirmed. */
export interface NetworkCarry { binding: NetworkBinding; from: string | null; moved: Array<{ from: string; to: string; wake?: string }>; listed: boolean; problem: string | null }

/** Whether a seat's node is gone, or in an archived rig (a rig launched again after `rig down` makes a new rig and archives
 *  the stopped one, with its nodes). */
function seatRetired(db: Database.Database, nodeId: string): boolean {
  const row = db.prepare("SELECT r.archived_at AS archivedAt FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?").get(nodeId) as { archivedAt: string | null } | undefined;
  return !row || row.archivedAt !== null;
}

/** What `rig network status` says under an active binding whose seat was removed or archived here (rig shrink, or rig down
 *  and up a renamed spec), until it's carried or ended: nobody here works its network requests, which wait. Null otherwise,
 *  and null too when its seat's name is a current seat's again (rig down and up with nothing renamed): the requests go to
 *  that name, which the seat launched again holds, so they're worked. */
export function retiredSeatNote(db: Database.Database, binding: Pick<NetworkBinding, "id" | "state" | "nodeId" | "localSession" | "installationId">): string | null {
  if (binding.state !== "active" || !seatRetired(db, binding.nodeId)) return null;
  const now = currentSession(db, binding.nodeId);
  const live = now ? resolveSessionNodeId(db, now) : null;
  if (live && !seatRetired(db, live)) return null;
  const seat = binding.localSession;
  if (!binding.installationId) {
    return `${seat} was removed or archived here, so nobody works this binding's network requests. A binding connected with --hub isn't carried: end it with rig network disconnect ${binding.id}, then connect the seat that replaced it.`;
  }
  return `${seat} was removed or archived here, so nobody works this binding's network requests: they wait until the binding is carried. If you renamed it, carry the binding: rig network connect <new seat> --binding ${binding.id}. To end it instead: rig network disconnect ${binding.id}.`;
}

/** `rig network connect <seat> --binding <id>`: the person carries a binding the network holds (its seat's name breaks the
 *  network's rule), or one whose seat is gone or archived, to the seat a rename in the rig spec made. The person names both;
 *  no successor is guessed. The binding keeps its id, connection, receipts, requests and history.
 *
 *  First its open network work at the old seat moves to the chosen seat, each item with its wait (carryOwedWork), by
 *  ordinary queue writes whose notes name this carry. Work the network sent it is handed off, and its receipt and the
 *  requester questions asked about it move to the new item, so the new seat's close is the one result reportBack returns to
 *  the same hub item, and the new seat asks the requester with that item's id. A blocked item's new item waits as it did:
 *  on the same blocker, with its owed --wake-after timer at the same deadline, and a wait on a question to its requester is
 *  still the network's own, so the question's refusal puts back the wait before it. A wait for the answer to a request the
 *  seat sent, still waiting, is moved in place with its timer, so the answer wakes the new seat; one already released is
 *  handed off. Nothing here waits on anything outside this daemon before the binding moves.
 *  Then the binding moves to the seat's node, and its enrollment's whole list goes to the account, the carried seat by its
 *  own name with its connection: the network moves the connection to that name and gives it a new key, which applyAnswer
 *  stores. A binding whose seat was held never uses its held key again: it waits, listed with its account and with no key,
 *  until a list brings the new one (this one, the same carry again, or the daemon's start list). The same carry again
 *  moves work a pass made at a seat it left, finishes what an earlier version's stopped carry left, and lists it again. */
export async function carryHeldBinding(deps: NetworkConnectorDeps & { installations: Pick<NetworkInstallationStore, "resync"> },
  input: { session: unknown; binding: unknown }): Promise<NetworkCarry> {
  const { db, bindings } = deps;
  const ref = typeof input.binding === "string" ? input.binding.trim() : "";
  if (!ref) throw new NetworkBindingError("invalid_binding", "Name the held binding to carry by its id; rig network status shows it.");
  const binding = bindings.get(ref);
  if (!binding) throw new NetworkBindingError("binding_not_found", `No network binding here is ${ref}; rig network status lists them.`, 404);
  const session = typeof input.session === "string" ? input.session.trim() : "";
  if (!session) throw new NetworkBindingError("invalid_seat", "Name the local seat to carry the binding to.");
  const to = resolveSessionNodeId(db, session);
  if (!to) throw new NetworkBindingError("seat_not_found", `No local seat is named '${session}'.`, 404);
  if (!binding.installationId) {
    throw new NetworkBindingError("binding_not_held", `${binding.id} was connected with --hub, not through an account, so the network doesn't hold it and it isn't carried. Connect ${session} with rig network connect.`, 409);
  }
  if (binding.state !== "active" && !binding.awaitingReconnectAt) {
    throw new NetworkBindingError("binding_not_active", `${binding.id} is ${binding.state}, so there's nothing to carry. Connect ${session} with rig network connect ${session}.`, 409);
  }
  const named = networkLocalOf(db, to);
  const note = `Carried to ${session} with its network binding ${binding.id} (rig network connect ${session} --binding ${binding.id}).`;
  // Already on the chosen seat: the same carry again, or one stopped after the move. Work a pass made at a seat it left is
  // moved, what an earlier version's handoffs still owe is finished, and it's listed again.
  if (binding.nodeId === to && named.ok && !seatRetired(db, to)) {
    const { moved, collectedFrom } = carryOwedWork(deps, { binding, to, session, note, from: null, oldNames: new Set() });
    return { ...(await listCarried(deps, binding.id, named.local)), from: collectedFrom, moved };
  }
  if (binding.nodeId === to) {
    throw new NetworkBindingError("same_seat", `${binding.id} is on ${session} already. Name the new seat the rename in its rig spec made.`, 409);
  }
  const was = networkLocalOf(db, binding.nodeId);
  if (was.ok && !seatRetired(db, binding.nodeId)) {
    throw new NetworkBindingError("binding_not_held", `${binding.id} isn't held: its seat ${was.local} keeps the network's name rule and is still current here, so its work stays with it. If ${session} is its rename, take ${was.local} away first (rig shrink, or rig down and rig up the renamed spec), then run this again.`, 409);
  }
  if (!named.ok) throw new NetworkBindingError("seat_name_not_allowed", named.message, 400);
  if (seatRetired(db, to)) throw new NetworkBindingError("seat_not_current", `${session} is in an archived rig. Name the seat the rename made, in the rig that's current now.`, 409);
  bindings.freeSeat(session);
  if (!binding.connectionId) {
    throw new NetworkBindingError("binding_waiting", `${binding.id} has no connection from the network yet, so there's nothing to carry it on. The account gives it at this daemon's next start; run this again then.`, 409);
  }

  const from = currentSession(db, binding.nodeId) ?? binding.localSession;
  // Work keeps its historical address even after a same-node rename moved every saved session name.
  const oldNames = new Set([...(db.prepare(`SELECT session_name AS name FROM sessions WHERE node_id = @node
    ${detectTable(db, "seat_address_releases") ? "UNION SELECT address AS name FROM seat_address_releases WHERE node_id = @node" : ""}`).all({ node: binding.nodeId }) as Array<{ name: string }>)
    .map((row) => row.name), binding.localSession]);
  oldNames.delete(session);
  const { moved } = carryOwedWork(deps, { binding, to, session, note, from, oldNames });
  // A seat the network held had its key revoked there: after the move the binding waits for its new key, never using that one.
  // One waiting for a new key (its owner disconnected it, or the network refused its key) still shows on the account page by
  // the name the account lists: its words name that page name, and the seat it's on now for the connect.
  const waitingWords = (page: string) => `Carried to ${session} while it waited for a new key, so it takes no network work yet. The account page shows it as ${page}. If its owner disconnected it there, they reconnect ${page} on the account page; then run rig network connect ${session}, and it takes its new key.`;
  const page = binding.participantName ?? from ?? binding.localSession;
  bindings.carry(binding.id, binding.nodeId, session, was.ok ? undefined
    : `Carried to ${session}. Its held key isn't used again, so it takes no network work until the account gives it a new key for ${named.local}: run rig network connect ${session} --binding ${binding.id} again, or restart this daemon.`,
    waitingWords(page));
  const listed = await listCarried(deps, binding.id, named.local);
  // The account's answer decides the page name: once it lists the binding under the new seat, the words name that entry, not the
  // one from before the list. With no answer under the new seat, they keep the name the account last listed.
  if (was.ok && listed.binding.participantName === named.local && named.local !== page) {
    bindings.rewordWaiting(binding.id, waitingWords(named.local));
    return { ...listed, binding: bindings.get(binding.id)!, from, moved };
  }
  return { ...listed, from, moved };
}

/** A carry's moves (carryHeldBinding): the binding's open work at the seat it's carried from goes to `session`, each item
 *  with its wait, and so does work a pass made at a seat the binding left before. `oldNames` are the names the old seat's
 *  work was addressed to, none for the same carry again. Each item moves in one transaction of its own, whose events and
 *  wake go out once it commits, so the new seat never sees an item that isn't yet what it will be. A failure moves nothing
 *  of that item and stops the carry, said with `from`, the seat the binding stays on when it hasn't moved; the same carry
 *  again moves it. Synchronous: nothing waits on the hub or the account before the binding moves. */
function carryOwedWork(deps: Pick<NetworkConnectorDeps, "db" | "queueRepo">, carry: { binding: NetworkBinding; to: string; session: string; note: string;
  from: string | null; oldNames: ReadonlySet<string> }): { moved: NetworkCarry["moved"]; collectedFrom: string | null } {
  const { db, queueRepo } = deps;
  const { binding, to, session, note, from, oldNames } = carry;
  const atOldSeat = (item: QueueItem | null | undefined, requestOwner?: string): item is QueueItem => {
    if (!item || !OPEN.has(item.state) || !oldNames.has(item.destinationSession)) return false;
    const owner = (detectTable(db, "queue_seat_owners") ? db.prepare("SELECT destination_node_id AS nodeId FROM queue_seat_owners WHERE qitem_id=?").get(item.qitemId) as
      { nodeId: string | null } | undefined : undefined) ?? (requestOwner ? { nodeId: requestOwner } : undefined);
    return recordedSeatAddress(db, item.destinationSession, { nodeId: binding.nodeId }) === item.destinationSession
      || owner?.nodeId === binding.nodeId;
  };
  // Work a pass made for this binding's participant at a seat the binding has since left, gone or archived: an item whose id
  // that seat's node derived (networkLocalItemId), never handed on, still open there. A pass under way when the binding moved
  // could make one there before this version (a pass now stops at the move), and nothing else would move it.
  const leftBehind = (receipt: { local: string; hub: string }, item: QueueItem | null | undefined): item is QueueItem => {
    const connectionId = binding.connectionId;
    if (!item || !connectionId || item.qitemId !== receipt.local || !OPEN.has(item.state) || item.destinationSession === session) return false;
    const owner = detectTable(db, "queue_seat_owners") ? (db.prepare("SELECT destination_node_id FROM queue_seat_owners WHERE qitem_id=?").get(item.qitemId) as
      { destination_node_id: string | null } | undefined)?.destination_node_id : null;
    return (db.prepare(`SELECT node_id AS nodeId FROM sessions WHERE session_name = @address
      ${detectTable(db, "seat_address_releases") ? "UNION SELECT node_id AS nodeId FROM seat_address_releases WHERE address = @address" : ""}`).all({ address: item.destinationSession }) as Array<{ nodeId: string }>)
      .some(({ nodeId }) => (!owner || owner === nodeId) && nodeId !== to && seatRetired(db, nodeId) && networkLocalItemId({ nodeId, connectionId }, receipt.hub) === receipt.local);
  };
  const moved: NetworkCarry["moved"] = [];
  let collectedFrom: string | null = null;
  const stopped = (qitemId: string, error: unknown) => new NetworkBindingError("carry_stopped",
    `${qitemId} couldn't be moved to ${session} (${error instanceof Error ? error.message : String(error)})${from ? `, so ${binding.id} stays on ${from} for now` : ""}${moved.length ? `; ${moved.map((m) => m.wake ? `${m.from} (${m.wake})` : m.from).join("; ")} moved already` : ""}. Run the same command again.`,
    error instanceof QueueRepositoryError ? 409 : 500);
  /** A moved item's entry: with what became of its wake when it couldn't go as it was (KeptWake `replaced`). */
  const entry = (from: string, to: string, wake: KeptWake | null): NetworkCarry["moved"][number] => wake?.kind !== "replaced" ? { from, to }
    : { from, to, wake: `its wake couldn't go with it as it was (${wake.reason}), so a timer for ${session} takes its place, due ${Date.parse(wake.dueAt) <= Date.now() ? "at once" : `at ${wake.dueAt}`}` };
  /** Moves one item with its wait: in place when `lead` is null, else handed off with `lead` first in its body, and for work
   *  the network sent, the links of `receipt` (the item its receipt names) moved to the item it becomes (carryLinks). An
   *  item waiting on a person moves in place whatever `lead` says: the ask that person has (its question, its thread and
   *  where their answer goes) is this item's, so it keeps its id, and the answer resumes it at the new seat. */
  const move = (item: QueueItem, lead: string | null, receipt?: string): void => {
    try {
      if (lead === null || (item.state === "blocked" && !!item.blockedOn && queueRepo.isPersonAddress(item.blockedOn))) {
        const { keptWake } = queueRepo.routeToFallbackKeepingWait(item.qitemId, session, note, { expectState: item.state });
        moved.push(entry(item.qitemId, item.qitemId, keptWake));
        return;
      }
      // A handoff wakes the new seat, unless the item goes on waiting there: its blocker's close or its timer wakes the seat
      // then. Its wait is the network's own requester wait when the old item's was (restoreRequesterWait reads it so).
      const keepWait = item.state === "blocked" ? { transitionNote: carriedRequesterWaitNote(queueRepo, item)
        ?? `Still waiting on ${item.blockedOn}, as ${item.qitemId} was before it was carried to ${session}.` } : undefined;
      const done = db.transaction(() => {
        const handed = queueRepo.handoffWithinTransaction({ qitemId: item.qitemId, fromSession: LOCAL_SOURCE, toSession: session, transitionNote: note,
          summary: item.summary ?? null, body: `${lead}\n\n${item.body ?? ""}`, ...(keepWait ? { keepWait } : {}) });
        const links = receipt ? carryLinks(deps, receipt, handed.created.qitemId, session) : [];
        return { to: handed.created.qitemId, events: [...handed.persistedEvents, ...links], wakes: handed.wakeIds, keptWake: handed.keptWake };
      }).immediate();
      queueRepo.notifyCommitted(done.events);
      queueRepo.deliverWakeIntentsAfterCommit(done.wakes);
      moved.push(entry(item.qitemId, done.to, done.keptWake));
    } catch (error) {
      throw stopped(item.qitemId, error);
    }
  };
  // The work the network sent this binding whose result it still owes, at the open end of its local chain.
  for (const receipt of db.prepare(`SELECT local_qitem_id AS local, hub_qitem_id AS hub FROM network_receipts WHERE binding_id = ? AND settled_at IS NULL
    ORDER BY created_at, local_qitem_id`).all(binding.id) as Array<{ local: string; hub: string }>) {
    const local = queueRepo.getById(receipt.local);
    const end = local?.state === "handed-off" ? finalItem(queueRepo, local) : local;
    // A second name for the same item: the atOldSeat check below narrows `end`, and its else branch reads this one.
    const item: QueueItem | null | undefined = end;
    let seat: string | null = null;
    if (atOldSeat(end)) seat = from;
    else if (leftBehind(receipt, item)) {
      seat = item.destinationSession;
      collectedFrom ??= seat;
    }
    if (!end || seat === null) continue;
    move(end, `Carried here from ${seat} with its network binding ${binding.id}. Use this item's id, not ${end.qitemId}, to answer (close it with your result) or to ask its requester (--requester-of): OpenRig returns your result to hub item ${receipt.hub}.`, receipt.local);
  }
  // What an earlier version's stopped carry left between its handoffs and their links or waits.
  finishCarriedWork(deps, binding.id, session, note, from);
  // The waits for the answers to requests the seat sent through it, answered or not: one still waiting on its request moves in
  // place; one already released, or whose request has settled, is handed off. Its request isn't sent or opened again.
  for (const request of db.prepare(`SELECT local_qitem_id AS localQitemId, hub_qitem_id AS hubQitemId, settled_at AS settledAt, node_id AS nodeId FROM network_requests
    WHERE binding_id = ? ORDER BY created_at, local_qitem_id`).all(binding.id) as Array<{ localQitemId: string; hubQitemId: string; settledAt: string | null; nodeId: string }>) {
    const wait = networkRequestContinuation(deps, request);
    // An old request can have been recorded after its node retired, before queue creation could pin its address.
    // Its deterministic continuation still belongs to the node recorded on the request; a different queue owner wins.
    if (atOldSeat(wait, request.nodeId)) move(wait, wait.state === "blocked" && request.settledAt === null ? null : `Carried here from ${from} with its network binding ${binding.id}. Resume from this item, not ${wait.qitemId}.`);
  }
  return { moved, collectedFrom };
}

/** The links of work the network sent, moved from the item its receipt names (`from`) to the item that holds the work now,
 *  inside the caller's transaction: its receipt, so that item's close is the hub item's one result, and the requester
 *  questions asked about it, so its own id asks the requester. Each such question still open, or already refused, also
 *  records the work's wait at `session`, the seat it's on now (carriedRequesterWaitVersion), so a refusal still puts back
 *  the wait the work had before it was asked, walking back through earlier refused questions. Returns the events to publish once the caller's transaction commits. */
function carryLinks(deps: Pick<NetworkConnectorDeps, "db" | "queueRepo">, from: string, to: string, session: string): PersistedEvent[] {
  const { db, queueRepo } = deps;
  db.prepare("UPDATE network_receipts SET local_qitem_id = ? WHERE local_qitem_id = ?").run(to, from);
  const events: PersistedEvent[] = [];
  // A question refused before the carry too: a later question's refusal walks back through it (firstOpenPriorState), and
  // there its recorded wait is checked against the seat the work is on now.
  for (const { id, refused } of db.prepare(`SELECT local_qitem_id AS id, outcome = 'refused' AS refused FROM network_requests
      WHERE requester_local_qitem_id = ? AND (settled_at IS NULL OR outcome = 'refused')`).all(from) as Array<{ id: string; refused: number }>) {
    const question = queueRepo.getById(id);
    const version = question && (refused || OPEN.has(question.state)) ? carriedRequesterWaitVersion(question, session) : null;
    if (version) events.push(...queueRepo.addTagsWithinTransaction({ qitemId: id, actorSession: LOCAL_SOURCE, tags: [version] }).persistedEvents);
  }
  db.prepare("UPDATE network_requests SET requester_local_qitem_id = ? WHERE requester_local_qitem_id = ?").run(to, from);
  return events;
}

/** What a stopped carry of an earlier version left after a handoff of imported work, finished for every such handoff of this
 *  binding to `session`, and only for those. A carry now moves an item, its links and its wait in one transaction
 *  (carryOwedWork), so this finds nothing left by one. The receipt and the requester questions asked about the work name
 *  the new item (carryLinks), so it gives the hub item its one result and its own id asks the requester; and a new item
 *  whose work waited on such a question, still unanswered, waits on it again, unless it was ever parked or taken up since.
 *  A carry already finished changes nothing. A stop here is said as the carry's, with `from` the seat the binding stays on,
 *  when it hasn't moved yet. */
function finishCarriedWork(deps: Pick<NetworkConnectorDeps, "db" | "queueRepo">, bindingId: string, session: string, note: string, from: string | null): void {
  const { db, queueRepo } = deps;
  for (const receipt of db.prepare(`SELECT local_qitem_id AS local FROM network_receipts WHERE binding_id = ? AND settled_at IS NULL
    ORDER BY created_at, local_qitem_id`).all(bindingId) as Array<{ local: string }>) {
    const named = queueRepo.getById(receipt.local);
    const end = named?.state === "handed-off" ? finalItem(queueRepo, named) : named;
    // This carry's handoff: the chain ends at an open item on the chosen seat, which OpenRig handed there with this carry's note.
    const before = end && OPEN.has(end.state) && end.destinationSession === session && end.handedOffFrom ? queueRepo.getById(end.handedOffFrom) : null;
    const hop = end && before ? queueRepo.closingTransition(before.qitemId, "handed-off") : null;
    if (!end || !before || hop?.actorSession !== LOCAL_SOURCE || hop.transitionNote !== note) continue;
    try {
      if (receipt.local !== end.qitemId) queueRepo.notifyCommitted(db.transaction(() => carryLinks(deps, receipt.local, end.qitemId, session))());
      const question = before.blockedOn;
      // Never parked or taken up since the carry made it: each of its transitions is pending (its creation, a note). A claim
      // reads in progress there even after an unclaim gave it back, and a park reads blocked.
      if (question && end.state === "pending" && !end.claimedAt && queueRepo.listTransitions(end.qitemId).every((t) => t.state === "pending")
        && OPEN.has(queueRepo.getById(question)?.state ?? "")
        && db.prepare("SELECT 1 FROM network_requests WHERE local_qitem_id = ? AND requester_local_qitem_id = ? AND settled_at IS NULL").get(question, end.qitemId)) {
        queueRepo.update({ qitemId: end.qitemId, actorSession: LOCAL_SOURCE, state: "blocked", blockedOn: question,
          transitionNote: carriedRequesterWaitNote(queueRepo, before)
            ?? `Still waiting on its requester's answer to ${question}, as ${before.qitemId} was before it was carried to ${session}.` });
      }
    } catch (error) {
      throw new NetworkBindingError("carry_stopped", `${before.qitemId} couldn't be moved to ${session} (${error instanceof Error ? error.message : String(error)})${from ? `, so ${bindingId} stays on ${from} for now` : ""}. Run the same command again.`,
        error instanceof QueueRepositoryError ? 409 : 500);
    }
  }
}

/** The carried binding's enrollment lists its seats with the account again (the carried one by its new name, with its
 *  connection), and the binding as it then stands: listed when the account answered it under that name. */
async function listCarried(deps: Pick<NetworkConnectorDeps, "bindings"> & { installations: Pick<NetworkInstallationStore, "resync"> }, id: string, local: string)
  : Promise<{ binding: NetworkBinding; listed: boolean; problem: string | null }> {
  const installation = deps.bindings.get(id)!.installationId!;
  const sent = await deps.installations.resync(deps.bindings, installation);
  const now = deps.bindings.get(id)!;
  // Only an answer from the account counts: a name the binding already recorded isn't a listing.
  const listed = sent.resynced.includes(installation) && now.state === "active" && now.participantName === local;
  return { binding: now, listed, problem: listed ? null
    : sent.problems.join("; ") || now.lastError || (now.state === "active" ? null : now.stateReason) || "The account's answer didn't list it under that name." };
}

export interface NetworkConnectorSnapshot {
  running: boolean;
  intervalMs: number;
  bindings: Array<{ id: string; nextPassAt: string | null; backoffMs: number; lastPass: NetworkPassResult | null }>;
}

/** The connector the daemon runs: one pass per active binding when it's due, one round at a time, off the event loop's
 *  hot path (the hub calls are async network I/O). Each pass is bounded by its deadline, and stop closes a pass in
 *  flight. A binding that fails backs off, doubling to a cap, with jitter. With no active binding it makes no network
 *  call at all. A local item whose close makes a binding's result ready makes that binding due at once, unless it's
 *  backing off, so a waiting requester gets the answer without waiting for the next poll. Between a receiving
 *  binding's passes, a read-only look for new work (nominally every 10 s, outside the serial round, at most one per
 *  binding) makes the binding due the same way when it finds work; the pass still takes it. */
export class NetworkConnectorService {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private removalTimer: ReturnType<typeof setTimeout> | null = null;
  private removalInFlight: Promise<void> | null = null;
  private inFlight: Promise<void> | null = null;
  /** The enrollments' lists sent again at start, with what follows their answer: stop gives it its grace, then cuts it short,
   *  and waits for it. */
  private startResync: Promise<void> | null = null;
  private stopped = false;
  private stopping: AbortController | null = null;
  /** Aborted when the stop's grace ends: what's still with the account is closed (ListStop's cutoff). */
  private accountCutoff: AbortController | null = null;
  /** Each binding's next pass. `failing` is whether its last pass failed and it's backing off: kept apart from `backoffMs`,
   *  which can equal the interval when the interval is at the backoff cap. `receivesRevision` is the credential revision
   *  whose pass found the binding takes work, or null: looks go only to that revision, so a replaced credential gets none
   *  until a pass with it finds the same. A pass that ended on the credential change qualifies nothing. */
  private readonly due = new Map<string, { at: number; backoffMs: number; failing: boolean; last: NetworkPassResult | null;
    receivesRevision: number | null }>();
  /** Per binding, how many ready results have made it due. A pass compares the count from before it ran, so a result
   *  that became ready while the pass was in flight isn't overwritten by that pass's own next-due time. */
  private readonly readySignals = new Map<string, number>();
  /** A result became ready while a round ran: the next round starts as soon as this one ends. */
  private roundWanted = false;
  /** Whether the latest round found an active binding: set before its passes run. */
  private hasBindings = false;
  /** The active bindings the latest round read, and the one whose pass is running now. */
  private activeBindings: NetworkBinding[] = [];
  private passing: string | null = null;
  /** Per receiving binding, its look for new work between passes: when the next is due, the one in flight (at most one) and
   *  the credential revision it was asked with, and a bounded history of the waiting hub items already signalled, so an
   *  item a pass couldn't take doesn't make it due again and again. */
  private readonly inbound = new Map<string, { nextAt: number; failures: number; seen: Set<string>;
    check: Promise<void> | null; abort: AbortController | null; revision: number;
    /** When the latest look found the hub's waiting list empty (with its credential revision), for the next pass. */
    emptyAt: number | null; emptyRevision: number }>();
  private inboundTimer: ReturnType<typeof setTimeout> | null = null;
  readonly inboundCheckMs: number;
  private unsubscribeChanges: (() => void) | null = null;
  private readonly changed = new Set<string>();
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  readonly intervalMs: number;
  private readonly maxBackoffMs: number;

  /** The enrollments' lists this connector's passes send again for a renamed seat; a seat's own requests use the same ones. */
  get installations(): NetworkConnectorDeps["installations"] { return this.deps.installations; }

  private readonly deps: NetworkConnectorDeps;
  constructor(deps: NetworkConnectorDeps,
    opts: { intervalMs?: number; maxBackoffMs?: number; random?: () => number; inboundCheckMs?: number } = {}) {
    // The hub items a pass only watches are read less often while they're unchanged (report-watch.ts), unless the caller brings its own.
    this.deps = { ...deps, watch: deps.watch ?? new ReportWatch() };
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.inboundCheckMs = opts.inboundCheckMs ?? INBOUND_CHECK_MS;
    this.maxBackoffMs = Math.max(this.intervalMs, opts.maxBackoffMs ?? 300_000);
    this.random = opts.random ?? Math.random;
    // One kept MCP session per binding's hub and credential, for every pass and look (hub-client.ts keptHubConnect), instead of a new
    // session each time: a cycle was initialize, initialized, a stream GET and then its calls. A connect that was given (tests, a probe) is kept as given.
    if (!deps.connect) { this.kept = keptHubConnect(); this.deps = { ...this.deps, connect: this.kept }; }
  }
  private readonly random: () => number;
  /** The kept sessions this service opened (none when its connect was given), closed at stop. */
  private readonly kept: ReturnType<typeof keptHubConnect> | null = null;

  start(): void {
    this.stopped = false;
    this.stopping = new AbortController();
    this.accountCutoff = new AbortController();
    // Each enrollment's identities go to the account again, so its bindings have their addresses, connections and networks
    // as the account answers them now; one brought up to date is due at once. A failure is said, and changes nothing here.
    // A stop cuts the lists short (after its grace for one already with the account) and says so the same way, and the
    // next start sends them again.
    this.startResync = this.deps.installations?.resync(this.deps.bindings, undefined,
      { signal: this.stopping.signal, cutoff: this.accountCutoff.signal })
      .then(({ resynced, problems }) => {
        for (const problem of problems) this.deps.log?.(`network connector: an enrollment's identities couldn't be sent again at start: ${problem}`);
        this.resultReady(this.deps.bindings.active().filter((b) => b.installationId !== null && resynced.includes(b.installationId)).map((b) => b.id));
      }).catch((error: unknown) => this.deps.log?.(`network connector: the identities couldn't be sent again at start: ${(error as Error).message}`)) ?? null;
    // A credential whose binding isn't active has nothing left to do here: one a stop left before its row, or one
    // whose removal failed when its binding ended.
    const swept = this.deps.bindings.sweepCredentials();
    if (swept.removed.length) this.deps.log?.(`network connector: removed the credentials of ended bindings ${swept.removed.join(", ")}`);
    if (swept.failed.length) this.deps.log?.(`network connector: couldn't remove the credentials of ended bindings ${swept.failed.join(", ")}`);
    // A local item that closes is a result to send now, not at the binding's next poll. The queue event only names the
    // item; which binding it makes due is read after the commit, outside the event's callback.
    this.unsubscribeChanges?.();
    this.unsubscribeChanges = this.deps.queueRepo.subscribeChanges((qitemId) => this.noteChange(qitemId));
    this.schedule(0);
    this.scheduleRemovals(0);
    this.scheduleInbound(this.inboundTick());
  }

  /** `budgetMs`: what's left of the daemon's shutdown budget, which bounds the grace for lists already with the account. */
  async stop(opts: { budgetMs?: number } = {}): Promise<void> {
    this.stopped = true;
    this.stopping?.abort();
    this.unsubscribeChanges?.();
    this.unsubscribeChanges = null;
    if (this.timer) clearTimeout(this.timer);
    if (this.removalTimer) clearTimeout(this.removalTimer);
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.timer = null; this.removalTimer = null; this.changeTimer = null;
    this.changed.clear();
    if (this.inboundTimer) clearTimeout(this.inboundTimer);
    this.inboundTimer = null;
    const checks = [...this.inbound.values()].map((state) => { state.abort?.abort(); return state.check; });
    // A list still waiting for its turn ended with the abort above: it has sent nothing, so there's no answer to lose. A
    // list already with the account (the start's, or a pass's for a renamed seat) may hold a key the account gives only
    // once, so all of them share one grace, counted from here and bounded by the shutdown budget left, for their answers
    // to arrive and be stored. Then the cutoff closes what's still waiting, and an answer read after it is never used.
    // This step ends only once they've all settled, so no answer is stored after it.
    const cutoff = this.accountCutoff;
    const graceMs = Math.max(0, Math.floor(Math.min(ACCOUNT_STOP_GRACE_MS, (opts.budgetMs ?? Infinity) - ACCOUNT_STOP_MARGIN_MS)));
    let grace: ReturnType<typeof setTimeout> | null = null;
    if (cutoff && graceMs > 0) grace = setTimeout(() => cutoff.abort(), graceMs);
    else cutoff?.abort();
    // A pass or removal that fails here doesn't end the step early: the others still settle, with their grace. The first
    // failure is the step's once they all have, so the daemon's stop still records it.
    const settled = await Promise.allSettled([this.inFlight, this.removalInFlight, this.startResync, ...checks]);
    if (grace) clearTimeout(grace);
    cutoff?.abort();
    await this.kept?.closeAll().catch(() => {});
    const failed = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  /** New work is waiting on the hub for these bindings: the same due signal as a ready result. */
  workWaiting(bindingIds: string[]): void { this.resultReady(bindingIds); }

  private inboundTick(): number {
    return Math.max(250, Math.min(1_000, Math.round(this.inboundCheckMs / 4)));
  }

  private scheduleInbound(ms: number): void {
    if (this.stopped) return;
    this.inboundTimer = setTimeout(() => {
      try { this.checkInbound(); } catch (error) { this.deps.log?.(`network connector: the look for new work failed here: ${(error as Error).message}`); }
      this.scheduleInbound(this.inboundTick());
    }, ms);
    this.inboundTimer.unref?.();
  }

  /** Starts a look for new work for each receiving binding whose look is due. Nothing runs for a binding that isn't active,
   *  hasn't had a pass find that it takes work with its current credential, is backing off, is already due for its pass, or
   *  has its pass or a look in flight. A look still
   *  waiting on the hub for a binding that has ended or had its credential replaced since is closed. Exposed for tests. */
  checkInbound(): void {
    if (this.stopped || !this.stopping) return;
    const at = (this.deps.now ?? (() => new Date()))().getTime();
    // The active list is read again only at the next round, so a look in flight is checked against the binding as it is
    // now: one that ended, or whose credential was replaced, is closed at once rather than left waiting on the hub.
    for (const [id, state] of this.inbound) {
      if (!state.check) continue;
      const now = this.deps.bindings.get(id);
      if (!now || now.state !== "active" || (now.credentialRevision ?? 0) !== state.revision) state.abort?.abort();
    }
    const active = new Set(this.activeBindings.map((b) => b.id));
    for (const [id, state] of this.inbound) if (!active.has(id)) { state.abort?.abort(); this.inbound.delete(id); }
    if (!this.hasBindings) return;
    for (const binding of this.activeBindings) {
      const due = this.due.get(binding.id);
      if (due?.receivesRevision == null || due.failing || due.at <= at || this.passing === binding.id) continue;
      let state = this.inbound.get(binding.id);
      if (!state) {
        // Spread first looks over the interval, so bindings don't all ask at once.
        state = { nextAt: at + Math.round(this.random() * this.inboundCheckMs), failures: 0, seen: new Set(), check: null, abort: null, revision: 0,
          emptyAt: null, emptyRevision: 0 };
        this.inbound.set(binding.id, state);
      }
      if (state.check || state.nextAt > at) continue;
      // A look goes only with the credential a pass found takes work: the binding as it is now must still be active with
      // that revision. A replaced credential waits for its own pass, which may find a different set of tools.
      const now = this.deps.bindings.get(binding.id);
      if (!now || now.state !== "active" || (now.credentialRevision ?? 0) !== due.receivesRevision) continue;
      const look = state;
      look.nextAt = at + Math.round(this.inboundCheckMs * (1 + (this.random() * 0.4 - 0.2)));
      const abort = new AbortController();
      const revision = now.credentialRevision ?? 0;
      look.abort = abort;
      look.revision = revision;
      look.check = checkNetworkInbound(this.deps, now, { signal: abort.signal })
        .then((found) => this.afterInboundCheck(binding.id, look, found, abort.signal, revision))
        .catch(() => {})
        .finally(() => { look.check = null; look.abort = null; });
    }
  }

  /** Whether a fresh look (since the last pass interval, with this credential) found the hub's waiting list empty: the pass then
   *  needn't read it again. */
  private pendingKnownEmpty(binding: NetworkBinding, at: number): boolean {
    const look = this.inbound.get(binding.id);
    return !!look && look.emptyAt !== null && at - look.emptyAt <= this.intervalMs && look.emptyRevision === (binding.credentialRevision ?? 0);
  }

  private afterInboundCheck(id: string, look: { nextAt: number; failures: number; seen: Set<string>; emptyAt: number | null; emptyRevision: number },
    found: NetworkInboundCheck, signal: AbortSignal, revision: number): void {
    if (this.stopped || this.inbound.get(id) !== look) return;
    if ("error" in found) {
      if (found.error === "ended") return;
      // A failing look waits longer each time, up to the pass interval; it never marks the binding due or records an error.
      look.failures++;
      const at = (this.deps.now ?? (() => new Date()))().getTime();
      look.nextAt = at + Math.min(this.intervalMs, this.inboundCheckMs * 2 ** look.failures);
      return;
    }
    // The answer was read, but the look can still be closed while its connection closes: by a stop, a pass starting, an
    // unbind or a new credential. A closed look's answer is no one's to use, and neither is one for a binding that's no
    // longer active with the credential it was asked with: it marks nothing seen and makes nothing due.
    if (signal.aborted) return;
    const now = this.deps.bindings.get(id);
    if (!now || now.state !== "active" || (now.credentialRevision ?? 0) !== revision) return;
    look.failures = 0;
    const lookedAt = (this.deps.now ?? (() => new Date()))().getTime();
    if (found.listed === 0) { look.emptyAt = lookedAt; look.emptyRevision = revision; }
    else look.emptyAt = null;
    // A look sees only the first page, so an item missing from it may still be waiting behind newer ones. Signalled ids are
    // remembered across pages, those seen again moved to the newest end, and the oldest dropped past the limit: one that
    // comes back to the page isn't taken for new, and a new id still is.
    const fresh = found.pending.filter((qitemId) => !look.seen.has(qitemId));
    for (const qitemId of found.pending) { look.seen.delete(qitemId); look.seen.add(qitemId); }
    for (const oldest of look.seen) { if (look.seen.size <= INBOUND_SEEN_LIMIT) break; look.seen.delete(oldest); }
    if (fresh.length) this.workWaiting([id]);
  }

  /** A result became ready for these bindings: each that's active and not backing off is due now, and a round starts as
   *  soon as the connector's one-round-at-a-time order allows. A failing binding keeps its backoff; its result goes
   *  with its next pass. Exposed for tests. */
  resultReady(bindingIds: string[]): void {
    if (this.stopped || !bindingIds.length) return;
    const at = (this.deps.now ?? (() => new Date()))().getTime();
    let wanted = false;
    for (const id of bindingIds) {
      this.readySignals.set(id, (this.readySignals.get(id) ?? 0) + 1);
      const due = this.due.get(id);
      if (due?.failing) continue;
      if (due) due.at = Math.min(due.at, at);
      wanted = true;
    }
    // A connector that was never started runs no rounds of its own; only `start` begins the schedule.
    if (!wanted || !this.stopping) return;
    if (this.inFlight) { this.roundWanted = true; return; }
    if (this.timer) clearTimeout(this.timer);
    this.schedule(0);
  }

  private noteChange(qitemId: string): void {
    // While the last round found no active binding, no queue change can be a network result: an install without the
    // network pays nothing per change. A new binding's first pass, which comes within a round, sends what closed before it.
    if (this.stopped || !this.hasBindings) return;
    this.changed.add(qitemId);
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      const ids = [...this.changed];
      this.changed.clear();
      try {
        this.resultReady([...new Set(ids.flatMap((id) => networkBindingsReadyAfter(this.deps.db, id)))]);
      } catch (error) {
        // The binding's next scheduled pass still sends the result.
        this.deps.log?.(`network connector: couldn't read which binding a closed item belongs to: ${(error as Error).message}`);
      }
    }, 0);
    this.changeTimer.unref?.();
  }

  /** One round: a pass for each active binding that's due. Exposed for tests and status. */
  async round(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      const at = (this.deps.now ?? (() => new Date()))().getTime();
      const active = this.deps.bindings.active();
      this.hasBindings = active.length > 0;
      this.activeBindings = active;
      for (const id of [...this.due.keys()]) if (!active.some((b) => b.id === id)) this.due.delete(id);
      for (const id of [...this.readySignals.keys()]) if (!active.some((b) => b.id === id)) this.readySignals.delete(id);
      for (const id of [...closedOnHubCursor.keys()]) if (!active.some((b) => b.id === id)) closedOnHubCursor.delete(id);
      for (const binding of active) {
        if (this.stopped) break;
        const due = this.due.get(binding.id);
        if (due && due.at > at) continue;
        const signalsBefore = this.readySignals.get(binding.id) ?? 0;
        this.passing = binding.id;
        // A look for new work still in flight for this binding is the pass's to answer now.
        this.inbound.get(binding.id)?.abort?.abort();
        let pass: NetworkPassResult;
        try { pass = await runNetworkBindingPass(this.deps, binding, { signal: this.stopping?.signal, accountCutoff: this.accountCutoff?.signal,
          pendingKnownEmpty: this.pendingKnownEmpty(binding, (this.deps.now ?? (() => new Date()))().getTime()) }); }
        finally { this.passing = null; }
        // A result that became ready during this pass may have been read before it closed; it keeps the binding due.
        const readyMeanwhile = (this.readySignals.get(binding.id) ?? 0) !== signalsBefore;
        // Soon after connect, a network still setting the participant up isn't a failure to back off from.
        // A pass qualifies its own credential revision for looks when it found the binding takes work, unless it ended on
        // the credential's change: the replacement is qualified by a pass of its own.
        const receivesRevision = pass.receives && pass.error !== "credential_changed" ? binding.credentialRevision ?? 0 : null;
        if (pass.settingUp && at - Date.parse(binding.createdAt) < SETUP_WINDOW_MS) {
          this.due.set(binding.id, { at: at + Math.min(SETUP_RETRY_MS, this.intervalMs), backoffMs: due?.backoffMs ?? this.intervalMs,
            failing: due?.failing ?? false, last: pass, receivesRevision });
          continue;
        }
        const failing = pass.error === "unavailable" || pass.error === "refused" || pass.error === "credential" || pass.error === "local";
        const backoffMs = failing ? Math.min(this.maxBackoffMs, (due?.backoffMs ?? this.intervalMs) * 2) : this.intervalMs;
        const jitter = 1 + (this.random() * 0.4 - 0.2);
        this.due.set(binding.id, { at: readyMeanwhile && !failing ? at : at + Math.round(backoffMs * jitter), backoffMs, failing, last: pass,
          receivesRevision });
        if (readyMeanwhile && !failing) this.roundWanted = true;
      }
    })();
    try { await this.inFlight; } finally { this.inFlight = null; }
  }

  /** Its own pass/timer: ended bindings have no work pass, and a slow removal must not block active work. */
  async roundRemovals(): Promise<void> {
    if (this.removalInFlight) return this.removalInFlight;
    this.removalInFlight = (async () => {
      const cleanup = this.deps.bindings.sweepCredentials();
      if (cleanup.failed.length) this.deps.log?.("network leave: credential-cleanup-pending");
      const at = (this.deps.now ?? (() => new Date()))().getTime();
      for (const removal of this.deps.bindings.pendingProviderRemovals().filter((r) => r.hasCapability && Date.parse(r.nextAttemptAt) <= at).slice(0, 25)) {
        if (this.stopped) break;
        const backoff = Math.min(this.maxBackoffMs, this.intervalMs * 2 ** Math.min(removal.attempts + 1, 20));
        await runNetworkProviderRemovalPass(this.deps, removal, { signal: this.stopping?.signal, retryDelayMs: Math.round(backoff * (0.8 + this.random() * 0.4)) });
      }
    })();
    try { await this.removalInFlight; } finally { this.removalInFlight = null; }
  }

  private scheduleRemovals(ms: number): void {
    if (this.stopped) return;
    this.removalTimer = setTimeout(() => {
      void this.roundRemovals().catch(() => this.deps.log?.("network leave: local-error"))
        .finally(() => this.scheduleRemovals(Math.min(this.intervalMs, 5_000)));
    }, ms);
    this.removalTimer.unref?.();
  }

  snapshot(): NetworkConnectorSnapshot {
    return {
      running: !this.stopped,
      intervalMs: this.intervalMs,
      bindings: [...this.due.entries()].map(([id, d]) => ({ id, nextPassAt: new Date(d.at).toISOString(), backoffMs: d.backoffMs, lastPass: d.last })),
    };
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.round().catch((error) => this.deps.log?.(`network connector round failed: ${(error as Error).message}`))
        .finally(() => {
          const now = this.roundWanted;
          this.roundWanted = false;
          this.schedule(now ? 0 : Math.min(this.intervalMs, 5_000));
        });
    }, ms);
    this.timer.unref?.();
  }
}

export { HubError };
