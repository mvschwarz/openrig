// A bound seat asking a peer through its hub. The request is recorded here first, as a queue item under the seat's own
// request id, from the seat to OpenRig, parked on the hub item, and only then created on the hub. It's addressed to
// OpenRig, not the seat: the seat owes nothing on it, so it isn't one of the seat's obligations, and an idle seat isn't
// woken about a park it can't act on (a held row with no live wake reads unhealthy to the parked-owner consumer).
// The hub item's id is derived from what the request is (the seat's node, the hub, the participant and the request id),
// so a retry, a restart or a new binding for the same seat, hub and participant always names the same hub item, and the
// hub's same-id absorption keeps it one item. A create whose answer was lost is found again by that id on the connector's next pass, or created again
// under it. Each pass reads the open hub items and, when one closes, closes the local item with the hub's answer and who
// gave it. A hub item handed on to one this participant can't read stays open here: its answer isn't visible, which is
// not an answer.
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { parseHumanQuestions, type HumanQuestion } from "@openrig/work-rules/human-questions";
import { QueueRepositoryError, type QueueItem, type QueueRepository } from "../queue-repository.js";
import { OPENRIG_SENDER } from "../../lib/pane-envelope.js";
import { NetworkBindingError, readNetworkCredential, type NetworkBinding, type NetworkBindingStore } from "./network-bindings.js";
import { connectMcpHub, HubError, type HubConnect, type HubItem, type HubSession, type HubTeam } from "./hub-client.js";
import type { NetworkWait } from "../queue-waiting.js";
import { networkContinuationBlocker } from "./network-continuation-blocker.js";

export interface NetworkRequestDeps {
  db: Database.Database;
  queueRepo: QueueRepository;
  bindings: NetworkBindingStore;
  home: string;
  connect?: HubConnect;
  now?: () => Date;
  /** How long a create or a team read may wait on the hub; a create past it reads unknown and the next pass checks it. */
  hubTimeoutMs?: number;
}

export type NetworkRequestState = "sent" | "unknown" | "refused";

export interface NetworkRequestResult {
  localQitemId: string;
  hubQitemId: string;
  /** The ordinary seat-owned continuation, when this request created one. */
  continuationQitemId?: string;
  peer: string;
  state: NetworkRequestState;
  message: string;
  /** The hub's own answer to a refused call, as it came, for diagnosis; `message` is the explanation to show. */
  hubDetail?: string;
}

interface RequestRow {
  local_qitem_id: string; binding_id: string; node_id: string; hub_url: string; hub_seat: string; peer: string; hub_qitem_id: string;
  body_sha256: string; created_at: string; hub_created_at: string | null; checked_at: string | null;
  settled_at: string | null; outcome: string | null; last_error: string | null;
  requester_local_qitem_id?: string | null;
  requester_hub_qitem_id?: string | null;
  remote_wait?: string | null;
}

const HUB_TIMEOUT_MS = 30_000;
/** Open requests read per pass, the least recently read first, so a long backlog still gives every request a turn. */
const REQUEST_LIMIT = 50;
/** The states a hub item ends in. A handed-off one ends at its successor, which is followed while it can be read. */
const HUB_FINAL = new Set(["done", "canceled", "denied", "failed"]);
const LOCAL_CLOSED = new Set(["done", "canceled", "denied", "failed", "handed-off"]);
/** The closure reasons a local done close takes from the hub's. Any other reads as no-follow-on, with the hub's reason in
 *  the note: escalation and handed_off_to need a closure target here, which a hub item can't give. */
const CLOSURE_REASONS = new Set(["no-follow-on", "canceled", "denied"]);
const HANDED_ON_UNREADABLE = "The hub item was handed off to an item this connection can't read, so its answer isn't visible here. The outcome is unknown, and this item stays open.";
const BINDING_ENDED = "The network binding this request was sent through has ended, so its answer can't be read here. The outcome is unknown; this item stays open, and a new binding for the same seat, hub and participant picks it up again.";

/** The hub item for a request, by what it is. A retry, a restart or a new binding for the same seat, hub and
 *  participant names the same hub item. */
export function networkHubRequestId(binding: Pick<NetworkBinding, "nodeId" | "hubUrl" | "hubSeat">, requestId: string): string {
  return `qitem-netout-${createHash("sha256").update([binding.nodeId, binding.hubUrl, binding.hubSeat, requestId].join("\n")).digest("hex").slice(0, 20)}`;
}

/** What a request's local item waits on: the hub item, outside this daemon. */
export function networkRequestBlocker(hubQitemId: string): string {
  return `external:network-request/${hubQitemId}`;
}


/** One ordinary continuation per request identity, independent of bindings and caller aliases. */
function continuationId(hubQitemId: string): string {
  return `qitem-netwait-${sha256(hubQitemId).slice(0, 20)}`;
}

function continuation(deps: NetworkRequestDeps, receipt: Pick<RequestRow, "hub_qitem_id" | "local_qitem_id">): QueueItem | null {
  const item = deps.queueRepo.getById(continuationId(receipt.hub_qitem_id));
  return item?.sourceSession === OPENRIG_SENDER && item.tags?.includes(`network-request:${receipt.local_qitem_id}`) ? item : null;
}

/** Normally closure auto-unparks the waiter. Repair only this recorded, still-blocked continuation if a dead/missing
 * blocker was observed (including an old lost propagation or a custom id the queue reads as a typed gate).
 * Its transition and ordinary wake intent commit together; a consumed, canceled or deliberately moved wait stays put. */
function releaseDeadContinuation(deps: NetworkRequestDeps, receipt: Pick<RequestRow, "hub_qitem_id" | "local_qitem_id">, stoppedReason?: string): void {
  const released = deps.db.transaction(() => {
    const wait = continuation(deps, receipt);
    if (!wait || wait.state !== "blocked" || wait.blockedOn !== networkContinuationBlocker(receipt.local_qitem_id, receipt.hub_qitem_id, id => deps.queueRepo.isPersonAddress(id))) return null;
    const local = deps.queueRepo.getById(receipt.local_qitem_id);
    if (local && !LOCAL_CLOSED.has(local.state) && !stoppedReason) return null;
    const changed = deps.queueRepo.updateWithinTransaction({ qitemId: wait.qitemId, actorSession: OPENRIG_SENDER, state: "pending",
      transitionNote: stoppedReason ? `Network request recovery stopped: ${stoppedReason} Its outcome is unknown; resume with that limit.`
        : local ? `The local network request is ${local.state}. Read its actual disposition; a local close does not prove a remote answer.`
        : "The local network request is missing. Its outcome is unknown; resume the original purpose with that limit." });
    deps.queueRepo.stageHandoffWake(wait.qitemId, OPENRIG_SENDER, wait.destinationSession, null, undefined, "openrig");
    return { wait, events: changed.persistedEvents };
  })();
  if (!released) return;
  try { deps.queueRepo.notifyCommitted(released.events); }
  catch (error) { console.warn(`[network] Notification failed for continuation ${released.wait.qitemId}; continuing delivery`, error); }
  void deps.queueRepo.deliverWakeForSuccessor(released.wait.qitemId, released.wait.destinationSession, undefined, OPENRIG_SENDER)
    .catch(error => console.warn(`Network continuation ${released.wait.qitemId}: ${error instanceof Error ? error.message : String(error)}`));
}

/** A requester question's record of the work's wait when it was asked, as tags on OpenRig's own question item written
 *  by its first create: a version for the recovery check, and the wait itself, so a refused question can put it back. */
function requesterWaitVersion(work: { state: string; blockedOn?: string | null; destinationSession: string }): string {
  return `network-requester-state:${sha256(JSON.stringify([work.state, work.blockedOn ?? null, work.destinationSession]))}`;
}
const PRIOR_WAIT = "network-requester-prior:";
const REQUESTER_WAIT_NOTE = "Waiting on the requester's explicit answer through the network question receipt.";
/** How a refused question's restore of the work's earlier state begins: the network's own write, like its wait. */
const REQUESTER_REFUSED_NOTE = "The network hub refused the requester question ";
function requesterPriorTag(work: Pick<QueueItem, "state" | "blockedOn">): string {
  return `${PRIOR_WAIT}${work.state}:${work.blockedOn ?? ""}`;
}
function requesterPrior(tags: readonly string[] | null | undefined): { state: string; blockedOn: string | null } | null {
  const tag = (tags ?? []).find((value) => value.startsWith(PRIOR_WAIT));
  if (!tag) return null;
  const rest = tag.slice(PRIOR_WAIT.length);
  const at = rest.indexOf(":");
  return at > 0 ? { state: rest.slice(0, at), blockedOn: rest.slice(at + 1) || null } : null;
}

/** The seat's current address: the node's latest session, as the connector reads it. */
function currentSession(db: Database.Database, nodeId: string): string | null {
  const row = db.prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(nodeId) as { session_name: string } | undefined;
  return row?.session_name ?? null;
}

/** The participant's token, once the binding can carry a request: active, its plain-http choice recorded where needed. */
function usableToken(deps: Pick<NetworkRequestDeps, "home">, binding: NetworkBinding): string {
  if (binding.state !== "active") throw new NetworkBindingError("binding_not_active", `${binding.id} is ${binding.state}, so nothing can be sent through it.`, 409);
  if (binding.unencrypted && !binding.allowHttp) {
    throw new NetworkBindingError("http_not_allowed", `${binding.hubUrl} is plain http and this binding has no --allow-http choice, so its token isn't sent.`, 409);
  }
  return readNetworkCredential(deps.home, binding.id);
}

/** A hub failure as the routes report it. */
function hubRefusal(error: unknown): unknown {
  if (!(error instanceof HubError)) return error;
  if (error.kind === "unavailable") return new NetworkBindingError("hub_unavailable", error.message, 503);
  if (error.kind === "revoked") return new NetworkBindingError("hub_revoked", error.message, 502);
  return new NetworkBindingError("hub_refused", error.code ? `${error.message} (${error.code})` : error.message, 502);
}

/** One call on the hub as this binding's participant, bounded: past the deadline the connection closes and the call
 *  reads unavailable. */
async function withHub<T>(deps: Pick<NetworkRequestDeps, "connect" | "hubTimeoutMs">, binding: NetworkBinding, token: string,
  use: (hub: HubSession) => Promise<T>): Promise<T> {
  const timeoutMs = deps.hubTimeoutMs ?? HUB_TIMEOUT_MS;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  timer.unref?.();
  let hub: HubSession | null = null;
  try {
    hub = await (deps.connect ?? connectMcpHub)(binding.hubUrl, token, deadline.signal);
    return await use(hub);
  } catch (error) {
    if (deadline.signal.aborted) throw new HubError("unavailable", `The hub didn't answer within ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}.`);
    throw error;
  } finally {
    clearTimeout(timer);
    await hub?.end();
  }
}

/** The peers this binding's participant may address, as the hub's rig_team answers: a member grant names its rig, which
 *  is the rig part of the participant's own hub address. */
export async function listNetworkPeers(deps: Pick<NetworkRequestDeps, "home" | "connect" | "hubTimeoutMs">, binding: NetworkBinding)
  : Promise<{ bindingId: string; hubSeat: string; team: HubTeam }> {
  const token = usableToken(deps, binding);
  const rig = binding.hubSeat.slice(binding.hubSeat.lastIndexOf("@") + 1);
  try {
    return { bindingId: binding.id, hubSeat: binding.hubSeat, team: await withHub(deps, binding, token, (hub) => hub.team(rig || undefined)) };
  } catch (error) {
    throw hubRefusal(error);
  }
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** A hub URL as queue text and whoami show it. A query string or a fragment can carry a credential the person pasted, so
 *  both are hidden there, as rig network status hides them; the full URL stays only in the binding, the connection and
 *  the receipt. A URL with only a query reads as it always has, so request items recorded before still match. */
export function shownHubUrl(hubUrl: string): string {
  try {
    const url = new URL(hubUrl);
    const hidden = [url.search && "query", url.hash && "fragment"].filter(Boolean).join(" and ");
    if (!hidden) return hubUrl;
    url.search = "";
    url.hash = "";
    return `${url.toString()} (${hidden} hidden)`;
  } catch {
    return hubUrl;
  }
}

/** How a hub URL was shown before fragments were hidden: the query hidden, a fragment left in. Request items recorded
 *  then carry it in their head, and still read back; nothing new is written this way. */
function priorShownHubUrl(hubUrl: string): string {
  try {
    const url = new URL(hubUrl);
    if (!url.search) return hubUrl;
    url.search = "";
    return `${url.toString()} (query hidden)`;
  } catch {
    return hubUrl;
  }
}

/** The local item's text around the request, built from the receipt's fields, so the request reads back out of the local
 *  item: the receipt keeps only its hash, and erasing the local item erases the only copy. */
const requestHead = (r: Pick<RequestRow, "peer" | "hub_url" | "hub_seat" | "hub_qitem_id">, shown = shownHubUrl): string =>
  `To ${r.peer} through the network hub ${shown(r.hub_url)}, as ${r.hub_seat} (hub item ${r.hub_qitem_id}).\n\n`;
const requestFoot = (requestId: string): string =>
  `\n\n---\nWhen the hub item closes, OpenRig closes this item with its answer and says who gave it. Read it with rig queue show ${requestId}.`;
const summaryLead = (peer: string): string => `To ${peer} via network hub`;
/** A question's options for the person, kept on the local item after the request's words, so a retry or a pass sends the
 *  same ones and erasing the item erases them; the receipt keeps only their hash, with the body's (requestHash). */
const CHOICES_LEAD = "\n\n---\nOptions for the person to click (humanQuestions): ";
const requestChoices = (questions: readonly HumanQuestion[] | null): string => questions ? `${CHOICES_LEAD}${JSON.stringify(questions)}` : "";
/** The receipt's hash of a request: its body, or its body and options. A request without options hashes as before. One with
 *  options is tagged: a body can end in the same text as another request's options, and a body-only hash is never tagged, so
 *  the two can't be taken for the same request. */
const requestHash = (body: string, questions: readonly HumanQuestion[] | null): string =>
  questions ? `options:${sha256(`${body}\n${JSON.stringify(questions)}`)}` : sha256(body);
/** The hash a request with options was recorded under before that tag: its body, a newline and the options. It's read only
 *  with the local item holding those options after the request's words, which a request without options doesn't hold even
 *  when its words end in the same text. So a question recorded then still sends and reads its own answer. */
const untaggedOptionsHash = (body: string, questions: readonly HumanQuestion[]): string => sha256(`${body}\n${JSON.stringify(questions)}`);
/** Whether a request read from its local item (requestPayload) is this one: the same words and the same options or none. */
const sameRequest = (recorded: RequestPayload, body: string, questions: readonly HumanQuestion[] | null): boolean =>
  recorded.body === body && JSON.stringify(recorded.humanQuestions) === JSON.stringify(questions);

type RequestPayload = { body: string; summary: string | null; humanQuestions: HumanQuestion[] | null };

/** A request's options in words, after its own words on the hub. They go the same way whether this hub takes options to
 *  click, doesn't offer them, or drops them, so a retry sends the bytes an earlier attempt sent and any reader sees the
 *  choices. Only the hub's copy carries them: the local item and the receipt's hash keep the request as recorded. */
const choicesInWords = (questions: readonly HumanQuestion[]): string => `\n\nOptions:\n${questions.map((q) =>
  `${q.question}\n${q.options.map((o) => `- ${o.label}${o.recommended ? " (recommended)" : ""}`).join("\n")}`).join("\n\n")}`;
const hubBody = (payload: RequestPayload): string =>
  payload.humanQuestions ? `${payload.body}${choicesInWords(payload.humanQuestions)}` : payload.body;

/** Whether the hub's item under this request's id is this request: its words, as sent now or (before the options went in
 *  words) the request's own words with options asked for, and either this request's options or none (an attempt whose
 *  connection didn't offer them, or a hub that dropped them). Other words, or other options, are another request. */
function holdsThisRequest(item: HubItem, payload: RequestPayload): boolean {
  const words = item.body === hubBody(payload) || (payload.humanQuestions !== null && item.body === payload.body);
  if (!words || !item.humanQuestions?.length) return words;
  const held = parseHumanQuestions(item.humanQuestions);
  return payload.humanQuestions !== null && held.ok && JSON.stringify(held.questions) === JSON.stringify(payload.humanQuestions);
}

/** What a create sends: the request's body, summary and any options, read from its local item. Null when that text is gone
 *  (the item was erased) or isn't the request the receipt names; such a request is never sent. */
function requestPayload(local: QueueItem, receipt: RequestRow): RequestPayload | null {
  const foot = requestFoot(receipt.local_qitem_id), all = local.body ?? "";
  // Today's head, or the one written before fragments were hidden (the same text for a URL without a fragment).
  const head = [requestHead(receipt), requestHead(receipt, priorShownHubUrl)].find((h) => all.startsWith(h));
  if (!head || all.length < head.length + foot.length || !all.endsWith(foot)) return null;
  let body = all.slice(head.length, all.length - foot.length);
  let humanQuestions: HumanQuestion[] | null = null;
  if (sha256(body) !== receipt.body_sha256) {
    const at = body.lastIndexOf(CHOICES_LEAD);
    let parsed: unknown;
    try { parsed = at < 0 ? null : JSON.parse(body.slice(at + CHOICES_LEAD.length)); } catch { return null; }
    const checked = parseHumanQuestions(parsed);
    if (!checked.ok) return null;
    const words = body.slice(0, at);
    // A question recorded before option hashes were tagged has the untagged hash of these same words and options.
    if (requestHash(words, checked.questions) !== receipt.body_sha256 && untaggedOptionsHash(words, checked.questions) !== receipt.body_sha256) return null;
    body = words;
    humanQuestions = checked.questions;
  }
  const lead = `${summaryLead(receipt.peer)}: `;
  return { body, summary: local.summary?.startsWith(lead) ? local.summary.slice(lead.length) : null, humanQuestions };
}

/** A hub item that was handed on there: handed off, or closed done by a handoff-and-complete. Its answer is its successor's. */
const handedOn = (item: HubItem): boolean => item.state === "handed-off" || (item.state === "done" && item.closureReason === "handed_off_to");

/** For a request with options: `not-offered`, this hub's tool list doesn't offer them, so only the words went; `not-kept`,
 *  they went but the hub's item doesn't hold them (an older hub can drop an argument it doesn't know); `none-to-click`, the
 *  hub's item holds neither the options nor them in its words (one made before the options went in words). */
type ChoicesLost = "not-offered" | "not-kept" | "none-to-click";
type CreateOutcome = { kind: "created"; item: HubItem; choicesLost?: ChoicesLost } | { kind: "found"; item: HubItem; choicesLost?: ChoicesLost }
  | { kind: "refused"; error: HubError } | { kind: "unknown"; error: HubError };

/** A requester question is confirmed only with the hub's persisted relation, including on same-id readback. */
function confirmedQuestion(receipt: RequestRow, item: HubItem, kind: "created" | "found", choicesLost?: ChoicesLost): CreateOutcome {
  if (receipt.requester_hub_qitem_id && item.requesterOf !== receipt.requester_hub_qitem_id) {
    return { kind: "unknown", error: new HubError("unavailable", "The hub did not confirm the question's original-work relation. No name-based fallback was sent.") };
  }
  return { kind, item, ...(choicesLost ? { choicesLost } : {}) };
}

/** What the person is told to expect when the options didn't reach the hub's item: the question still stands, in words. */
const CHOICES_LOST: Record<ChoicesLost, string> = {
  "not-offered": "This hub doesn't offer options to click, so the options went in the request's words; the answer comes back in words.",
  "not-kept": "The hub didn't keep the options to click; they're in the request's words, and the answer comes back in words.",
  "none-to-click": "The hub's item has no options to click; the answer comes back in words.",
};

/** What's said when the hub's item doesn't hold this request's options: that they're in its words only when its words are
 *  the ones sent with them (`hubBody`); otherwise only that it has none to click. Undefined when nothing is missing. */
function choicesLostOn(item: HubItem, payload: RequestPayload, offered: boolean): ChoicesLost | undefined {
  if (payload.humanQuestions === null || item.humanQuestions?.length) return undefined;
  if (item.body !== hubBody(payload)) return "none-to-click";
  return offered ? "not-kept" : "not-offered";
}

/** Create the request on the hub under its derived id. A refusal with the hub's own code, or the hub holding a different
 *  request under that id, is definite; anything else (a timeout, a lost connection, an answer that can't be read) leaves
 *  the outcome unknown. A revoked credential is thrown, for the caller to handle. Options go when `optionsOffered`: this
 *  connection's own tool list offers them now (the caller asks before its last check, so nothing waits between that
 *  check and this create). */
async function createOnHub(hub: HubSession, receipt: RequestRow, payload: RequestPayload, optionsOffered: boolean): Promise<CreateOutcome> {
  const offered = payload.humanQuestions !== null && optionsOffered;
  try {
    const route = receipt.requester_hub_qitem_id ? { requesterOf: receipt.requester_hub_qitem_id } : { destination: receipt.peer };
    const created = await hub.create({ qitemId: receipt.hub_qitem_id, ...route, body: hubBody(payload), summary: payload.summary,
      ...(offered ? { humanQuestions: payload.humanQuestions! } : {}) });
    const lost = choicesLostOn(created, payload, offered);
    // The hub returned the item it already holds under this id. Two attempts of this request can overlap, their connections
    // disagreeing about options: the item one of them created is this request, found, not a refusal. Its answer still comes back.
    if (created.createWarning) {
      if (!holdsThisRequest(created, payload)) return { kind: "refused", error: new HubError("refused", "The hub already holds a different request under this id.", created.createWarning) };
      return confirmedQuestion(receipt, created, "found", lost);
    }
    return confirmedQuestion(receipt, created, "created", lost);
  } catch (error) {
    if (!(error instanceof HubError) || error.kind === "revoked") throw error;
    // The id is taken: another create of this request (a command retry and a pass can overlap) may have landed first and
    // been moved on there since. That isn't a refusal of this request, so it's read back by the same id; if it can't be
    // read, the outcome stays unknown, a refused credential included: the hub may hold the request all the same.
    if (error.kind === "refused" && error.code === "qitem_id_reuse") {
      try {
        // The item read back must be this request, by the matching a create's answer gets (holdsThisRequest); another
        // request under the id is refused, not adopted. Options asked for that it doesn't hold are said, as on a create's answer.
        const shown = await hub.show(receipt.hub_qitem_id);
        if (!holdsThisRequest(shown, payload)) {
          return { kind: "refused", error: new HubError("refused", "The hub already holds a different request under this id.", "qitem_id_reuse") };
        }
        return confirmedQuestion(receipt, shown, "found", choicesLostOn(shown, payload, offered));
      } catch (shown) {
        if (!(shown instanceof HubError)) throw shown;
        return { kind: "unknown", error: shown };
      }
    }
    return { kind: error.kind === "refused" && error.code ? "refused" : "unknown", error };
  }
}

/** What stops a create just before it starts: the binding no longer active, or the local item closed or erased here. */
type CreateStop = "binding" | "closed" | "erased" | "requester";
type BeforeCreate = { kind: "ready"; payload: RequestPayload } | { kind: "stopped"; stop: CreateStop };

/** Read right before a remote create, never from a copy taken before an await: the binding the create goes through and the
 *  local item, with the request's payload from that item as it is now. A close, erasure or disconnect here meanwhile
 *  stops the create. */
function beforeCreate(deps: NetworkRequestDeps, bindingId: string, receipt: RequestRow, live: () => boolean): BeforeCreate {
  if (!live() || deps.bindings.get(bindingId)?.state !== "active") return { kind: "stopped", stop: "binding" };
  const local = deps.queueRepo.getById(receipt.local_qitem_id);
  if (local && LOCAL_CLOSED.has(local.state)) return { kind: "stopped", stop: "closed" };
  if (receipt.requester_local_qitem_id) {
    const work = deps.queueRepo.getById(receipt.requester_local_qitem_id);
    if (!work || LOCAL_CLOSED.has(work.state) || work.destinationSession !== currentSession(deps.db, receipt.node_id)) {
      return { kind: "stopped", stop: "requester" };
    }
  }
  const payload = local ? requestPayload(local, receipt) : null;
  return payload ? { kind: "ready", payload } : { kind: "stopped", stop: "erased" };
}

type Reached = CreateOutcome | { kind: "stopped"; stop: CreateStop };

/** The request's hub item, read before any create. With `showFirst` (a request the hub may already hold), it's shown by
 *  its id first, and only a refusal with qitem_not_found, for a request the hub never confirmed, goes on to the create
 *  under that id; any other answer to the show (unavailable whatever its code, out of scope, unreadable) leaves the
 *  outcome unknown. The command's
 *  retry and the connector's pass both go through here. A revoked credential is thrown. */
async function reachOnHub(deps: NetworkRequestDeps, hub: HubSession, bindingId: string, receipt: RequestRow, showFirst: boolean,
  live: () => boolean = () => true): Promise<Reached> {
  if (showFirst) {
    try {
      const shown = await hub.show(receipt.hub_qitem_id);
      // First confirmed by this read (its create's answer was lost): the hub's item under this id must be this request, by the
      // matching a create's answer gets (holdsThisRequest); another request there is refused, as a create's would be. Options
      // asked for that the hub's item doesn't hold are said.
      const local = !receipt.hub_created_at ? deps.queueRepo.getById(receipt.local_qitem_id) : null;
      const asked = local ? requestPayload(local, receipt) : null;
      if (asked && !holdsThisRequest(shown, asked)) {
        return { kind: "refused", error: new HubError("refused", "The hub already holds a different request under this id.", "qitem_id_reuse") };
      }
      return confirmedQuestion(receipt, shown, "found", asked ? choicesLostOn(shown, asked, true) : undefined);
    } catch (error) {
      if (!(error instanceof HubError) || error.kind === "revoked") throw error;
      if (receipt.hub_created_at || error.kind !== "refused" || error.code !== "qitem_not_found") return { kind: "unknown", error };
    }
  }
  if (receipt.requester_hub_qitem_id && !await hub.offers("rig_queue_create", "requesterOf")) {
    return { kind: "unknown", error: new HubError("unavailable", "This hub no longer advertises requester questions; no create or name-based fallback was sent.") };
  }
  // Options go only when this connection's own tool list offers them now: a cached answer could be an older hub's. It's
  // asked before the last check, so a close, erasure or disconnect while the tool list is read stops the create.
  const local = deps.queueRepo.getById(receipt.local_qitem_id);
  let optionsOffered = false;
  if (local && requestPayload(local, receipt)?.humanQuestions) {
    try { optionsOffered = await hub.offers("rig_queue_create", "humanQuestions"); }
    catch (error) {
      if (!(error instanceof HubError) || error.kind === "revoked") throw error;
      return { kind: "unknown", error };
    }
  }
  const ready = beforeCreate(deps, bindingId, receipt, live);
  if (ready.kind === "stopped") return ready;
  return createOnHub(hub, receipt, ready.payload, optionsOffered);
}

/** Why a create didn't start, on the receipt. A close or erasure here settles the request; an ended binding leaves it open
 *  for a new binding for the same seat, hub and participant to take over. */
function stopBeforeCreate(deps: NetworkRequestDeps, receipt: RequestRow, stop: CreateStop, now: () => Date): void {
  if (stop === "requester") refuse(deps, receipt, new HubError("refused", "The original work is no longer active for this seat; no requester question was sent.", "requester_unreachable"), now);
  else if (stop === "closed") settle(deps, receipt, "local_closed", now);
  else if (stop === "erased") settle(deps, receipt, "unknown", now, "The request's text is gone here, so it can't be sent.");
  else noteError(deps, receipt, "The binding wasn't active at the create, so nothing was sent through it.");
}

/** Send a request to a peer through the binding's hub. It's recorded first, as an item from the seat to OpenRig under
 *  `requestId`, parked on the hub item; then created on the hub. A create the hub refused closes the local item failed
 *  with the hub's words; one whose outcome isn't known stays parked, and the connector's next pass finds or creates it by
 *  its id. The same `requestId` with the same request returns where it stands; with another request it's refused. A local
 *  item closed or erased here since it was recorded starts no peer work. */
export async function originateNetworkRequest(deps: NetworkRequestDeps, binding: NetworkBinding,
  input: { peer?: unknown; requesterOf?: unknown; requestId: unknown; body: unknown; summary?: unknown;
    /** Options for the person to click (Core's humanQuestions shape). The hub takes them on a question to a person; the
     *  words stay in `body` for every reader. */
    humanQuestions?: unknown;
    /** The route records the actual caller; direct/internal callers keep the binding seat as before. */
    caller?: Pick<Parameters<QueueRepository["create"]>[0], "sourceSession" | "identityProvenance" | "identityPrincipal" | "writerRuntime" | "returnRoute" | "returnRouteBasis" | "tags"> }): Promise<NetworkRequestResult> {
  const now = deps.now ?? (() => new Date());
  if (input.requesterOf !== undefined && !text(input.requesterOf)) {
    throw new NetworkBindingError("invalid_request_route", "--requester-of needs a non-empty work id; it never falls back to a named peer.");
  }
  const requesterLocal = text(input.requesterOf) || null;
  const peer = text(input.peer) || (requesterLocal ? `requester of ${requesterLocal}` : "");
  const requestId = text(input.requestId);
  const body = typeof input.body === "string" ? input.body : "";
  const summary = text(input.summary) || null;
  if (!peer) throw new NetworkBindingError("invalid_peer", "Name the peer as rig network peers lists it.");
  if (requesterLocal && text(input.peer)) throw new NetworkBindingError("invalid_request_route", "Choose a peer or --requester-of, not both.");
  if (!requestId || /\s/.test(requestId)) throw new NetworkBindingError("invalid_request_id", "Give the request an id of your own with no spaces, unique to this request; retry only with the same id.");
  if (!body.trim()) throw new NetworkBindingError("invalid_body", "The request needs a body: what to do and what to return.");
  let humanQuestions: HumanQuestion[] | null = null;
  if (input.humanQuestions !== undefined && input.humanQuestions !== null) {
    const parsed = parseHumanQuestions(input.humanQuestions);
    if (!parsed.ok) throw new NetworkBindingError("invalid_human_questions", `${parsed.error} Nothing was recorded or sent.`);
    humanQuestions = parsed.questions;
  }
  const token = usableToken(deps, binding);
  const session = currentSession(deps.db, binding.nodeId);
  if (!session) throw new NetworkBindingError("no_session", `${binding.localSession} has no session here, so there's no seat to record the request for.`, 409);
  const hubId = networkHubRequestId(binding, requestId);
  const bodySha = requestHash(body, humanQuestions);
  const reused = () => new NetworkBindingError("request_id_reused",
    `${requestId} already names another request or item here. Use a new id for a new request; the same id retries only the same request.`, 409);

  const localFailure = (error: unknown): unknown => {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" && code.startsWith("SQLITE_") ? new NetworkBindingError("local_request_failed",
      `The local request ${requestId} could not be saved (${code}). This call saved no request changes and did not attempt to create work on the hub. `
      + `Safe to retry with the same id (--id ${requestId}), caller, connection, peer or requester work, and unchanged body after the local database can read and write. Do not use a new id.`, 503) : error;
  };
  let notificationWarning = "";
  const reply = (receipt: RequestRow, state: NetworkRequestState, message: string): NetworkRequestResult => {
    releaseDeadContinuation(deps, receipt);
    const wait = continuation(deps, receipt);
    const hint = !wait ? " No automatic continuation is recorded for this request; rig network request --help shows the manual wait."
      : wait.state === "blocked" && wait.blockedOn !== networkContinuationBlocker(receipt.local_qitem_id, receipt.hub_qitem_id, id => deps.queueRepo.isPersonAddress(id))
        ? ` Continuation ${wait.qitemId} now waits on ${wait.blockedOn ?? "another dependency"}; this request finishing will not release that wait.`
      : wait.state === "blocked" ? ` Continuation ${wait.qitemId} belongs to ${wait.destinationSession}. OpenRig attempts to wake that seat when the local request finishes; a full held-message quota can prevent the wake even though the result is saved. If no wake arrives, check rig queue show ${wait.qitemId} directly; operators can inspect rig queue undelivered. Read rig queue show ${receipt.local_qitem_id} for the recorded outcome before resuming.`
      : LOCAL_CLOSED.has(wait.state) ? ` Continuation ${wait.qitemId} is already closed and was not reopened.`
      : ` Continuation ${wait.qitemId} is ready for ${wait.destinationSession}; read the request's actual disposition.`;
    return { ...result(receipt, state, message + notificationWarning + hint), ...(wait ? { continuationQitemId: wait.qitemId } : {}) };
  };
  let existing: RequestRow | undefined;
  // This lookup precedes all writes; later reads after commit must not claim nothing was saved.
  try { existing = deps.db.prepare("SELECT * FROM network_requests WHERE local_qitem_id = ?").get(requestId) as RequestRow | undefined; }
  catch (error) { throw localFailure(error); }
  if (!existing) {
    if (requesterLocal) {
      // Discovery precedes even the local receipt: old hubs may silently ignore unknown arguments.
      try {
        if (!await withHub(deps, binding, token, hub => hub.offers("rig_queue_create", "requesterOf"))) {
          throw new NetworkBindingError("requester_question_unsupported", "This network's hub does not support asking the requester. No question or wait was written; no name-based fallback was sent.", 409);
        }
      } catch (error) { throw hubRefusal(error); }
    }
    // Creation, the blocker, the recovery receipt and any requester wait are one local commit. A failed write cannot
    // leave a new queue item with no receipt for the connector to read. No hub create or subscriber runs in this transaction.
    const prepareLocal = deps.db.transaction(() => {
      // A caller may have completed preparation while requester discovery awaited the hub. Keep its original receipt.
      const raced = deps.db.prepare("SELECT * FROM network_requests WHERE local_qitem_id = ?").get(requestId) as RequestRow | undefined;
      const events: Parameters<QueueRepository["notifyCommitted"]>[0][number][] = [];
      if (raced) return { existing: raced, events };
      let requesterHub: string | null = null;
      let firstWaitVersion: string | undefined;
      let firstWaitPrior: string | undefined;
      if (requesterLocal) {
        const work = deps.queueRepo.getById(requesterLocal);
        const taken = deps.db.prepare("SELECT binding_id, hub_qitem_id FROM network_receipts WHERE local_qitem_id = ? AND settled_at IS NULL")
          .get(requesterLocal) as { binding_id: string; hub_qitem_id: string } | undefined;
        const origin = taken ? deps.bindings.get(taken.binding_id) : null;
        if (!work || LOCAL_CLOSED.has(work.state) || work.destinationSession !== session || !taken || !origin
          || origin.nodeId !== binding.nodeId || origin.hubUrl !== binding.hubUrl || origin.hubSeat !== binding.hubSeat) {
          throw new NetworkBindingError("requester_unreachable", "Name active network work this seat owns through this binding. No question or wait was written.", 409);
        }
        if (/^(fold:|auth:|external:)/.test(requestId)) throw new NetworkBindingError("invalid_request_id", "A question receipt needs an ordinary item id, not a gate reference.");
        requesterHub = taken.hub_qitem_id;
        firstWaitVersion = requesterWaitVersion(work);
        firstWaitPrior = requesterPriorTag(work);
      }
      const source = input.caller?.sourceSession ?? session;
      const request = { peer, hub_url: binding.hubUrl, hub_seat: binding.hubSeat, hub_qitem_id: hubId };
      const localBody = `${requestHead(request)}${body}${requestChoices(humanQuestions)}${requestFoot(requestId)}`;
      const priorLocalBody = `${requestHead(request, priorShownHubUrl)}${body}${requestChoices(humanQuestions)}${requestFoot(requestId)}`;
      let local = deps.queueRepo.getById(requestId);
      // Keep create()'s source/destination/body absorption rules when repairing an item written before this atomic path.
      if (local && (local.sourceSession !== source || local.destinationSession !== OPENRIG_SENDER
        || (local.body !== localBody && local.body !== priorLocalBody) || LOCAL_CLOSED.has(local.state))) throw reused();
      if (!local) {
        // createWithinTransaction doesn't perform create()'s late-answer delivery reservation check.
        if (deps.queueRepo.isBoundLateAnswerDelivery(requestId)) throw new QueueRepositoryError("late_answer_refused",
          "Use this delivery id from the selected lead as an update to the recorded person.");
        const created = deps.queueRepo.createWithinTransaction({
          qitemId: requestId, sourceSession: source,
          identityProvenance: input.caller?.identityProvenance,
          identityPrincipal: input.caller?.identityPrincipal,
          writerRuntime: input.caller?.writerRuntime,
          returnRoute: input.caller?.returnRoute,
          returnRouteBasis: input.caller?.returnRouteBasis,
          destinationSession: OPENRIG_SENDER,
          summary: summary ? `${summaryLead(peer)}: ${summary}` : summaryLead(peer),
          body: localBody,
          tags: [`network-binding:${binding.id}`, `network-peer:${peer}`, `network-hub-item:${hubId}`, "network-direction:outbound",
            ...(requesterLocal ? ["network-requester-question", firstWaitVersion!, firstWaitPrior!] : []), ...(input.caller?.tags ?? [])],
          nudge: false,
        });
        events.push(created.persistedEvent);
        local = deps.queueRepo.getById(requestId)!;

        const waitId = continuationId(hubId);
        const waitBody = [
          `Resume the purpose of your request to ${peer}.`,
          `Local request: ${requestId}. Continuation: ${waitId}.`,
          `Network hub: ${shownHubUrl(binding.hubUrl)}, as ${binding.hubSeat}; hub item: ${hubId}.`,
          `Read rig queue show ${requestId}, including its disposition, resolution and closing note, before deciding the next action.`,
          "Local cancellation does not cancel the hub task. A local close may precede dispatch, and a wake is not proof that a peer answered. Report an unknown or missing result as unknown.",
          `Original request: ${requestId}${requesterLocal ? ` (about imported work ${requesterLocal})` : ""}. Read its body for the question and context.`,
        ].join("\n\n");
        const previous = deps.queueRepo.getById(waitId);
        if (previous && (previous.sourceSession !== OPENRIG_SENDER || previous.destinationSession !== session
          || previous.body !== waitBody || !previous.tags?.includes(`network-request:${requestId}`)
          || !previous.tags.includes(`network-request-body:${bodySha}`))) throw reused();
        if (!previous) {
          const waiting = deps.queueRepo.createWithinTransaction({
            qitemId: waitId, sourceSession: OPENRIG_SENDER, destinationSession: session,
            summary: `Resume network request ${requestId}`, body: waitBody,
            tags: [`network-request:${requestId}`, `network-request-hub:${hubId}`, `network-request-body:${bodySha}`], nudge: false,
          });
          events.push(waiting.persistedEvent);
          events.push(...deps.queueRepo.updateWithinTransaction({ qitemId: waitId, actorSession: OPENRIG_SENDER,
            state: "blocked", blockedOn: networkContinuationBlocker(requestId, hubId, id => deps.queueRepo.isPersonAddress(id)), transitionNote: "Waiting for the local network request to finish." }).persistedEvents);
        }
      }
      // Recovery keeps the first observed work state, not a dependency the owner selected later.
      firstWaitVersion = (local.tags ?? []).find(tag => tag.startsWith("network-requester-state:"));
      const blocker = networkRequestBlocker(hubId);
      if (local.state !== "blocked" || local.blockedOn !== blocker) {
        events.push(...deps.queueRepo.updateWithinTransaction({ qitemId: requestId, actorSession: session, state: "blocked", blockedOn: blocker,
          transitionNote: `Waiting on ${peer}'s answer through the network hub (hub item ${hubId}).` }).persistedEvents);
      }
      deps.db.prepare(`INSERT INTO network_requests (local_qitem_id, binding_id, node_id, hub_url, hub_seat, peer, hub_qitem_id, body_sha256, created_at, requester_local_qitem_id, requester_hub_qitem_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(requestId, binding.id, binding.nodeId, binding.hubUrl, binding.hubSeat, peer, hubId, bodySha, now().toISOString(), requesterLocal, requesterHub);
      if (requesterLocal) {
        const work = deps.queueRepo.getById(requesterLocal);
        if (work && !LOCAL_CLOSED.has(work.state) && work.destinationSession === session && work.blockedOn !== requestId
          && firstWaitVersion === requesterWaitVersion(work)) {
          events.push(...deps.queueRepo.updateWithinTransaction({ qitemId: work.qitemId, actorSession: session, state: "blocked", blockedOn: requestId,
            transitionNote: REQUESTER_WAIT_NOTE }).persistedEvents);
        }
      }
      return { existing: undefined, events };
    });
    let committed: ReturnType<typeof prepareLocal>;
    for (let attempt = 1; ; attempt++) {
      try { committed = prepareLocal(); break; }
      catch (error) {
        if (error instanceof QueueRepositoryError && (error.code === "qitem_id_reuse" || error.code === "qitem_erased")) throw reused();
        const code = (error as { code?: unknown } | null)?.code;
        // Retrying an UPDATE within its stale WAL snapshot cannot succeed. The transaction must have rolled back;
        // a savepoint inside an outer transaction doesn't provide that fresh snapshot, so don't retry it here.
        if (code === "SQLITE_BUSY_SNAPSHOT" && !deps.db.inTransaction && attempt < 3) continue;
        throw localFailure(error);
      }
    }
    existing = committed.existing;
    try { deps.queueRepo.notifyCommitted(committed.events); }
    catch (error) {
      // These events are committed. EventBus's legacy fan-out does not guarantee replay if its watermark advances past
      // an undelivered event; the log retains it, but this request's hub delivery must not depend on notification success.
      console.warn(`[network] Notification failed for recorded request ${requestId}; continuing to the hub`, error);
      notificationWarning = " Notification of this recorded request failed; some local subscribers may not have received its events.";
    }
  }
  if (existing) {
    // A question recorded before option hashes were tagged has the untagged hash (untaggedOptionsHash), which a request
    // without options whose words end in the same text also has. Its local item says which request it is: the request read
    // from there has to be this one, words and options. With the local item gone there's nothing to send either way.
    const held = deps.queueRepo.getById(requestId);
    const recorded = held ? requestPayload(held, existing) : null;
    const digest = existing.body_sha256 === bodySha || (humanQuestions !== null && existing.body_sha256 === untaggedOptionsHash(body, humanQuestions));
    if (existing.node_id !== binding.nodeId || existing.hub_url !== binding.hubUrl || existing.hub_seat !== binding.hubSeat
      || existing.peer !== peer || !digest || (existing.requester_local_qitem_id ?? null) !== requesterLocal
      || (recorded && !sameRequest(recorded, body, humanQuestions))) throw reused();
    // Matched by the untagged hash alone, with no readable local item: the receipt could be another request's, without
    // options, so it isn't reported as this one, sent or refused.
    if (existing.body_sha256 !== bodySha && !recorded && (existing.outcome === "refused" || existing.hub_created_at)) {
      return reply(existing, "unknown", `${requestId}'s local item is gone, and its receipt alone can't tell this request from another one sent under the same id, so whether this request was ${existing.hub_created_at ? "sent" : "refused"} is unknown. Nothing new was sent by this retry.`);
    }
    if (existing.outcome === "refused") return reply(existing, "refused", `The hub refused this request earlier: ${existing.last_error ?? "no reason recorded"}. ${requestId} is closed failed.`);
    if (existing.hub_created_at) {
      // Report the actual local disposition and the separately recorded continuation.
      const closed = LOCAL_CLOSED.has(deps.queueRepo.getById(requestId)?.state ?? "");
      return reply(existing, "sent", `${requestId} was already sent to ${peer} as hub item ${hubId}. ${closed
        ? `It has closed; read its actual disposition with rig queue show ${requestId}.`
        : `Its answer comes back to ${requestId}: read it with rig queue show ${requestId}.`}`);
    }
    if (existing.settled_at) {
      return reply(existing, "unknown", `${requestId} was settled (${existing.outcome}) before the hub confirmed hub item ${hubId}, so nothing more is read for it. ${existing.last_error ?? ""}`.trim());
    }
  }
  const receipt = deps.db.prepare("SELECT * FROM network_requests WHERE local_qitem_id = ?").get(requestId) as RequestRow;

  // The payload comes from the local item, so a retry sends what the first attempt recorded, summary included.
  const local = deps.queueRepo.getById(requestId);
  const payload = local && !LOCAL_CLOSED.has(local.state) ? requestPayload(local, receipt) : null;
  if (!payload) {
    const closedHere = !!local && LOCAL_CLOSED.has(local.state);
    settle(deps, receipt, closedHere ? "local_closed" : "unknown", now, closedHere ? null : "The request's text is gone here, so it can't be sent.");
    return reply(receipt, "unknown", `${requestId} was ${closedHere ? "closed" : "erased"} here before the hub confirmed hub item ${hubId}, so it isn't sent.`);
  }
  /** A refused credential when the hub may hold the request anyway: it stays open and unknown, said once, for a new
   *  binding for the same seat, hub and participant to read. */
  const keptOpen = (error: HubError): NetworkRequestResult => {
    const note = `The hub refused this binding's credential, so whether it holds hub item ${hubId} is unknown. This item stays open; a new binding for the same seat, hub and participant reads it.`;
    if (receipt.last_error !== note && writeLocal(deps, receipt, now, () => deps.queueRepo.update({ qitemId: requestId, actorSession: OPENRIG_SENDER, transitionNote: note }))) noteError(deps, receipt, note);
    return reply(receipt, "unknown", `${note} (${error.message})`);
  };
  // A request recorded before whose create wasn't confirmed: its hub item is shown first, as the connector's pass does.
  let outcome: Reached;
  try {
    outcome = await withHub(deps, binding, token, (hub) => reachOnHub(deps, hub, binding.id, receipt, !!existing));
  } catch (error) {
    if (!(error instanceof HubError)) throw error;
    // The credential refused: nothing can be sent through this binding. For a new request whose own create was refused
    // that's definite. One whose earlier create wasn't confirmed may still be on the hub, so it stays open and unknown.
    if (error.kind === "revoked" && existing) return keptOpen(error);
    outcome = error.kind === "revoked" ? { kind: "refused", error } : { kind: "unknown", error };
  }
  if (outcome.kind === "stopped") {
    stopBeforeCreate(deps, receipt, outcome.stop, now);
    if (outcome.stop === "requester") return reply(receipt, "refused", "The original work is no longer active for this seat; no requester question was sent.");
    return reply(receipt, "unknown", outcome.stop === "binding"
      ? `${binding.id} wasn't active when ${requestId} was to be created on the hub, so nothing was sent. A new binding for the same seat, hub and participant picks it up.`
      : `${requestId} was ${outcome.stop === "closed" ? "closed" : "erased"} here before the hub confirmed hub item ${hubId}, so it isn't sent.`);
  }
  if (outcome.kind === "refused") {
    const why = refuse(deps, receipt, outcome.error, now);
    return { ...reply(receipt, "refused", `The hub refused it: ${why}. ${requestId} is closed failed with that reason.`),
      ...(outcome.error.detail ? { hubDetail: outcome.error.detail } : {}) };
  }
  if (outcome.kind === "unknown") {
    // A credential refused while reading back a taken id: the hub may already hold this request, even on a first try.
    if (outcome.error.kind === "revoked") return keptOpen(outcome.error);
    deps.db.prepare("UPDATE network_requests SET last_error = ? WHERE local_qitem_id = ?").run(outcome.error.message.slice(0, 500), requestId);
    return reply(receipt, "unknown", `${requestId} is recorded, and whether the hub has it yet is unknown (${outcome.error.message}). The connector checks hub item ${hubId} on its next pass and creates it there under the same id if it's missing. Retry only with the same --id.`);
  }
  const lost = noteChoicesLost(deps, receipt, now, outcome.choicesLost);
  if (lost !== null) deps.db.prepare("UPDATE network_requests SET hub_created_at = ?, last_error = NULL WHERE local_qitem_id = ?").run(now().toISOString(), requestId);
  return reply(receipt, "sent", `${outcome.kind === "found" ? `${requestId} is already on the hub as hub item ${hubId}` : `Sent to ${peer} as hub item ${hubId}`}. `
    + `Its answer comes back to ${requestId}: read it with rig queue show ${requestId}.${lost
      ?? ` ${CHOICES_LOST[outcome.choicesLost!]} That isn't noted on ${requestId} yet; the connector's next pass notes it.`}`);
}

/** Said on the local item when a request's options didn't reach the hub's item; returns the words for the caller. It's
 *  written before the receipt is confirmed, which is never read for it again: a write that fails or stops between the two
 *  leaves the request to be read and said again, not confirmed without it. Null when the queue refused the note and the
 *  item is still open: the caller leaves the receipt unconfirmed, so the next retry or pass reads it and says it then. */
function noteChoicesLost(deps: NetworkRequestDeps, receipt: RequestRow, now: () => Date, lost: ChoicesLost | undefined): string | null {
  if (!lost) return "";
  if (!writeLocal(deps, receipt, now, () => deps.queueRepo.update({ qitemId: receipt.local_qitem_id, actorSession: OPENRIG_SENDER, transitionNote: CHOICES_LOST[lost] }))) {
    const local = deps.queueRepo.getById(receipt.local_qitem_id);
    if (local && !LOCAL_CLOSED.has(local.state)) return null;
  }
  return ` ${CHOICES_LOST[lost]}`;
}

function result(receipt: RequestRow, state: NetworkRequestState, message: string): NetworkRequestResult {
  return { localQitemId: receipt.local_qitem_id, hubQitemId: receipt.hub_qitem_id, peer: receipt.peer, state, message };
}

function settle(deps: NetworkRequestDeps, receipt: RequestRow, outcome: string, now: () => Date, lastError: string | null = null): void {
  releaseDeadContinuation(deps, receipt, outcome === "unknown" ? lastError ?? "The request cannot be reconciled here." : undefined);
  deps.db.prepare("UPDATE network_requests SET settled_at = ?, outcome = ?, last_error = ? WHERE local_qitem_id = ?")
    .run(now().toISOString(), outcome, lastError, receipt.local_qitem_id);
}

function noteError(deps: NetworkRequestDeps, receipt: RequestRow, message: string): void {
  deps.db.prepare("UPDATE network_requests SET last_error = ? WHERE local_qitem_id = ?").run(message.slice(0, 500), receipt.local_qitem_id);
}

/** Only the hub's explicit wait travels. Arbitrary notes and question text never enter the receipt. */
async function retainNetworkWait(deps: NetworkRequestDeps, binding: NetworkBinding, hub: HubSession, receipt: RequestRow,
  shown: HubItem, now: () => Date, live: () => boolean): Promise<void> {
  if (!Object.hasOwn(receipt, "remote_wait")) return; // Older minimal databases have no requester-question schema.
  let wait: NetworkWait | null = shown.state === "blocked"
    ? { kind: "another-request", hubQitemId: null, localQitemId: null, blockerState: null, observedAt: now().toISOString() } : null;
  if (wait && shown.blockedOn) {
    try {
      const question = await hub.show(shown.blockedOn);
      if (question.requesterOf === shown.qitemId && question.destinationSession === binding.hubSeat) {
        const taken = deps.db.prepare("SELECT local_qitem_id FROM network_receipts WHERE binding_id = ? AND hub_qitem_id = ?")
          .get(binding.id, question.qitemId) as { local_qitem_id: string } | undefined;
        wait = { ...wait, kind: "requester-question", hubQitemId: question.qitemId,
          localQitemId: taken?.local_qitem_id ?? null, blockerState: question.state };
      }
    } catch (error) {
      // An unreadable blocker is an honest generic wait, never an excuse to expose its id or settle this work.
      if (!(error instanceof HubError) || error.kind === "revoked" || !live()) throw error;
    }
  }
  if (!live()) return;
  let prior: NetworkWait | null = null;
  try { prior = JSON.parse(receipt.remote_wait ?? "null") as NetworkWait | null; } catch { /* replace an unreadable cache */ }
  const state = (value: NetworkWait | null) => value ? { ...value, observedAt: undefined } : null;
  if (JSON.stringify(state(prior)) !== JSON.stringify(state(wait))) {
    if (!writeLocal(deps, receipt, now, () => deps.queueRepo.update({ qitemId: receipt.local_qitem_id, actorSession: OPENRIG_SENDER,
      transitionNote: wait?.kind === "requester-question" ? "The network work is waiting on a question to its requester."
        : wait ? "The network work is waiting on another request; its details are not visible here." : "The network work is no longer blocked on another request." }))) return;
  }
  deps.db.prepare("UPDATE network_requests SET remote_wait = ? WHERE local_qitem_id = ? AND settled_at IS NULL")
    .run(wait ? JSON.stringify(wait) : null, receipt.local_qitem_id);
  receipt.remote_wait = wait ? JSON.stringify(wait) : null;
}

/** A write to the local item that can't stop a pass. If the queue refuses it because someone here closed the item
 *  meanwhile, that close stands and the request settles as theirs; any other refusal is recorded on the receipt, and the
 *  next pass tries again. */
function writeLocal(deps: NetworkRequestDeps, receipt: RequestRow, now: () => Date, write: () => void, priorError?: string): boolean {
  try {
    write();
    return true;
  } catch (error) {
    if (!(error instanceof QueueRepositoryError)) throw error;
    const message = priorError ? `${priorError}. ${error.message}` : error.message;
    const local = deps.queueRepo.getById(receipt.local_qitem_id);
    if (!local || LOCAL_CLOSED.has(local.state)) settle(deps, receipt, local ? "local_closed" : "unknown", now, priorError ? message.slice(0, 500) : null);
    else noteError(deps, receipt, message);
    return false;
  }
}

/** The hub refused the request: the local item closes failed with the hub's words, and nothing more is read. A requester
 *  question's work first goes back to the state it had when the question was asked. Returns the explanation it recorded. */
function refuse(deps: NetworkRequestDeps, receipt: RequestRow, error: HubError, now: () => Date): string {
  const local = deps.queueRepo.getById(receipt.local_qitem_id);
  const restoreError = local && !LOCAL_CLOSED.has(local.state) ? restoreRequesterWait(deps, receipt, local, error) : null;
  const restoreDetail = restoreError ? `The earlier wait could not be restored: ${restoreError}`.slice(0, 200) : undefined;
  // Within 500 characters: the restore's reason, the code and complete id mappings first, then as much of the hub's words as fit.
  const tail = restoreDetail ? `. ${restoreDetail}` : "";
  let suffix = error.code ? ` (${error.code})` : "";
  for (const mapping of knownLocalIds(deps, receipt, error.message)) {
    if (suffix.length + mapping.length + 2 + tail.length <= 500) suffix += `; ${mapping}`;
  }
  const recorded = `${error.message.slice(0, Math.max(0, 500 - suffix.length - tail.length))}${suffix}${tail}`.slice(0, 500);
  if (local && !LOCAL_CLOSED.has(local.state) && !writeLocal(deps, receipt, now, () => deps.queueRepo.update({ qitemId: local.qitemId,
    actorSession: OPENRIG_SENDER, expectState: local.state, state: "failed", resolution: `The network hub refused this request: ${recorded}`,
    transitionNote: `Refused by the network hub ${shownHubUrl(receipt.hub_url)} (hub item ${receipt.hub_qitem_id}).` }), restoreDetail)) return recorded;
  settle(deps, receipt, "refused", now, recorded);
  return recorded;
}

type PriorState = { state: "blocked"; blockedOn: string } | { state: "in-progress" | "pending"; blockedOn: null };

/** The state a refused requester question's work goes back to: the state the question recorded when it was asked (in
 *  progress, pending, or a wait on an item still open here) or, when that was a wait on an earlier requester question of
 *  the same work that the hub refused too, the state that question recorded, and so on. Each recorded state must match
 *  the version its question recorded. Null when the walk ends anywhere else: a closed item that isn't one of this work's
 *  refused questions (an answered one released the work, or would have), any other state, an unreadable record, or a
 *  loop. */
function firstOpenPriorState(deps: NetworkRequestDeps, workId: string, destination: string, question: QueueItem, ownWaits: ReadonlySet<string>): PriorState | null {
  const seen = new Set([question.qitemId]);
  let asked = question;
  // Each closed hop is a distinct refused requester question of this work. The seen set bounds the walk by those saved questions.
  for (;;) {
    if (!ownWaits.has(asked.qitemId)) return null;
    const prior = requesterPrior(asked.tags);
    const version = (asked.tags ?? []).find((tag) => tag.startsWith("network-requester-state:"));
    if (!prior || !version || requesterWaitVersion({ ...prior, destinationSession: destination }) !== version) return null;
    if ((prior.state === "in-progress" || prior.state === "pending") && !prior.blockedOn) return { state: prior.state, blockedOn: null };
    if (prior.state !== "blocked" || !prior.blockedOn || seen.has(prior.blockedOn)) return null;
    const blocker = deps.queueRepo.getById(prior.blockedOn);
    if (!blocker || !LOCAL_CLOSED.has(blocker.state)) return { state: "blocked", blockedOn: prior.blockedOn };
    if (!deps.db.prepare("SELECT 1 FROM network_requests WHERE local_qitem_id = ? AND requester_local_qitem_id = ? AND outcome = 'refused'").get(blocker.qitemId, workId)) return null;
    seen.add(blocker.qitemId);
    asked = blocker;
  }
}

/** A refused requester question leaves its work as it was before it asked (firstOpenPriorState): in progress with its claim,
 *  pending, or waiting on an item still open here. That state is put back before the question closes, so the queue has no
 *  release to make and stages no wake: no answer came. The command that asked reports the refusal; one the connector's
 *  pass finds later is on the work's transitions, and a claimed row that then goes quiet is the stuck sweep's to raise.
 *  Only when the work still holds exactly this question's wait (an owner's later choice wins), and, for in progress, only
 *  when the claim is the seat's current occupant's. Anything else is left to the queue's ordinary release. */
function restoreRequesterWait(deps: NetworkRequestDeps, receipt: RequestRow, question: QueueItem, error: HubError): string | null {
  const workId = receipt.requester_local_qitem_id;
  if (!workId || !requesterPrior(question.tags)) return null;
  const session = currentSession(deps.db, receipt.node_id);
  try {
    const events = deps.db.transaction(() => {
      const work = deps.queueRepo.getById(workId);
      if (!work || !session || work.state !== "blocked" || work.blockedOn !== question.qitemId || work.destinationSession !== session) return [];
      // The same blocker can be an owner's later wait. A claim/unclaim ended the network's park even if they
      // then blocked on this question again, and so does an owner's own park in between (on another blocker, or on this
      // question again): a park arms a wake, which a note-only update or a timer's fire never does. The network's own
      // restore of an earlier wait (a later question refused first) is passed over like its wait. Only the uninterrupted
      // park carrying our own wait may be restored.
      const ownWaits = new Set<string>();
      for (const transition of deps.queueRepo.listTransitions(workId).reverse()) {
        if (transition.state !== "blocked") break;
        if (transition.transitionNote === REQUESTER_WAIT_NOTE && transition.wake?.kind === "blocker") ownWaits.add(transition.wake.ref);
        else if (transition.wake?.phase === "armed" && !transition.transitionNote?.startsWith(REQUESTER_REFUSED_NOTE)) break;
      }
      const earlier = firstOpenPriorState(deps, workId, work.destinationSession, question, ownWaits);
      if (!earlier) return [];
      // A claim goes back only to the occupant who made it. A handover or switch while the question was open left this
      // blocked work out of its release, so the queue's ordinary release now hands it to the current occupant, with a wake.
      if (earlier.state === "in-progress" && !deps.queueRepo.claimedByCurrentOccupant(work.qitemId)) return [];
      const refused = `${REQUESTER_REFUSED_NOTE}${question.qitemId}${error.code ? ` (${error.code})` : ""}, so this work`;
      return deps.queueRepo.updateWithinTransaction(earlier.state === "blocked"
        ? { qitemId: work.qitemId, actorSession: session, expectState: "blocked", state: "blocked", blockedOn: earlier.blockedOn,
          transitionNote: `${refused} waits on ${earlier.blockedOn} again, its earlier wait still open here.` }
        : { qitemId: work.qitemId, actorSession: session, expectState: "blocked", state: earlier.state,
          transitionNote: `${refused} is ${earlier.state === "in-progress" ? "in progress" : "pending"} again, as it was when the question was asked. No answer is coming; the hub's reason is on ${question.qitemId}.` })
        .persistedEvents;
    })();
    deps.queueRepo.notifyCommitted(events);
    return null;
  } catch (caught) {
    if (!(caught instanceof QueueRepositoryError)) throw caught;
    return caught.message;
  }
}

/** The local ids for complete hub-id tokens in a refusal, where this binding knows them. */
function knownLocalIds(deps: NetworkRequestDeps, receipt: RequestRow, text: string): string[] {
  const known = new Map<string, string>([[receipt.hub_qitem_id, receipt.local_qitem_id]]);
  if (receipt.requester_local_qitem_id) {
    if (receipt.requester_hub_qitem_id) known.set(receipt.requester_hub_qitem_id, receipt.requester_local_qitem_id);
    const questions = deps.db.prepare("SELECT local_qitem_id, hub_qitem_id FROM network_requests WHERE requester_local_qitem_id = ? AND node_id = ? AND hub_url = ? AND hub_seat = ?")
      .all(receipt.requester_local_qitem_id, receipt.node_id, receipt.hub_url, receipt.hub_seat) as Array<{ local_qitem_id: string; hub_qitem_id: string }>;
    for (const row of questions) known.set(row.hub_qitem_id, row.local_qitem_id);
  }
  const mentioned = new Set((text.match(/[^\s()[\]{},;"'\x60]+/g) ?? [])
    .flatMap((token) => [token, token.replace(/[.!?]+$/, "")]));
  return [...known].filter(([hubId, localId]) => hubId !== localId && mentioned.has(hubId))
    .map(([hubId, localId]) => "hub item " + hubId + " is " + localId + " here");
}

/** One pass's reading of this binding's open requests, on the pass's hub session. Open requests of an ended binding for
 *  the same seat, hub and participant are taken over first. A refusal on one request is recorded on it and the rest go
 *  on; a hub that stops answering leaves the rest for the next pass; a revoked credential ends the pass, as the
 *  connector's own calls do. A local write the queue refuses never stops the pass. Returns the hub's unavailable answer
 *  that stopped the reading, if one did, for the pass to report and back off on. */
export async function reconcileNetworkRequests(deps: NetworkRequestDeps, binding: NetworkBinding, hub: HubSession,
  now: () => Date = deps.now ?? (() => new Date()), live: () => boolean = () => true): Promise<HubError | null> {
  deps.db.prepare(`UPDATE network_requests SET binding_id = ? WHERE node_id = ? AND hub_url = ? AND hub_seat = ? AND settled_at IS NULL AND binding_id != ?`)
    .run(binding.id, binding.nodeId, binding.hubUrl, binding.hubSeat, binding.id);
  const open = deps.db.prepare(`SELECT * FROM network_requests WHERE binding_id = ? AND settled_at IS NULL
    ORDER BY COALESCE(checked_at, ''), created_at LIMIT ?`).all(binding.id, REQUEST_LIMIT) as RequestRow[];
  for (const receipt of open) {
    if (!live()) break;
    deps.db.prepare("UPDATE network_requests SET checked_at = ? WHERE local_qitem_id = ?").run(now().toISOString(), receipt.local_qitem_id);
    const local = deps.queueRepo.getById(receipt.local_qitem_id);
    if (!local) { settle(deps, receipt, "unknown", now, "The local item is gone, so the answer has nowhere to land."); continue; }
    // Someone here closed it first: that disposition stands, and the hub item is left as it is.
    if (LOCAL_CLOSED.has(local.state)) { settle(deps, receipt, "local_closed", now); continue; }
    // Only a confirmed not-found means a create never landed. Any other refusal of the show (out of scope after a lost
    // reply, say) is recorded, and the request is neither created again nor closed on it.
    const reached = await reachOnHub(deps, hub, binding.id, receipt, true, live);
    if (reached.kind === "stopped") {
      stopBeforeCreate(deps, receipt, reached.stop, now);
      if (reached.stop === "binding") break;
      continue;
    }
    if (reached.kind === "refused") { refuse(deps, receipt, reached.error, now); continue; }
    if (reached.kind === "unknown") {
      // A refused credential ends the pass, as on any other call: the connector marks the binding revoked.
      if (reached.error.kind === "revoked") throw reached.error;
      noteError(deps, receipt, reached.error.message);
      // The hub stopped answering partway: the rest wait for the next pass, and the work taken in this pass stands.
      if (reached.error.kind === "unavailable") return reached.error;
      continue;
    }
    const shown = reached.item;
    if (!receipt.hub_created_at) {
      // A notice the queue refused, the item still open: unconfirmed, so the next pass reads the request and says it.
      if (noteChoicesLost(deps, receipt, now, reached.choicesLost) === null) continue;
      deps.db.prepare("UPDATE network_requests SET hub_created_at = ?, last_error = NULL WHERE local_qitem_id = ?").run(now().toISOString(), receipt.local_qitem_id);
    }
    // A hub item handed on there: its answer is its successor's, followed while this participant can read it.
    let end: HubItem | null = shown;
    let stopped: HubError | null = null;
    for (let hop = 0; hop < 20 && end && handedOn(end); hop++) {
      if (!end.successor) { end = null; break; }
      try { end = await hub.show(end.successor); } catch (error) {
        if (!(error instanceof HubError) || error.kind === "revoked") throw error;
        if (error.kind === "unavailable") { noteError(deps, receipt, error.message); stopped = error; }
        end = null;
      }
    }
    if (!end || handedOn(end)) {
      await retainNetworkWait(deps, binding, hub, receipt, shown, now, live);
      if (stopped) return stopped;
      if (receipt.last_error !== HANDED_ON_UNREADABLE && writeLocal(deps, receipt, now,
        () => deps.queueRepo.update({ qitemId: local.qitemId, actorSession: OPENRIG_SENDER, transitionNote: HANDED_ON_UNREADABLE }))) {
        noteError(deps, receipt, HANDED_ON_UNREADABLE);
      }
      continue;
    }
    await retainNetworkWait(deps, binding, hub, receipt, end, now, live);
    if (!live()) return null;
    if (!HUB_FINAL.has(end.state)) continue;
    // The local item closes the way the hub item did: failed as failed, a cancel or a refusal as itself, never as success.
    // A reason the local queue takes only with a target here (escalation) is named in the note, and the close is no-follow-on.
    const state = end.state === "failed" ? "failed" as const : "done" as const;
    const closureReason = end.state === "canceled" ? "canceled" : end.state === "denied" ? "denied"
      : end.closureReason && CLOSURE_REASONS.has(end.closureReason) ? end.closureReason : "no-follow-on";
    const named = state === "done" && end.closureReason && end.closureReason !== closureReason ? `; closed there as ${end.closureReason}` : "";
    // A person's click on the question's options: the resolution carries it in words, and the note the ids chosen.
    const chosen = end.humanAnswers && Object.keys(end.humanAnswers).length ? `; options chosen (humanAnswers): ${JSON.stringify(end.humanAnswers)}` : "";
    const answeredBy = end.destinationSession || receipt.peer, endItem = end;
    const disposition = state === "failed" ? "Failed" : closureReason === "canceled" ? "Canceled"
      : closureReason === "denied" ? "Refused" : "Answered";
    if (writeLocal(deps, receipt, now, () => deps.queueRepo.update({ qitemId: local.qitemId, actorSession: OPENRIG_SENDER, expectState: local.state,
      state, ...(state === "done" ? { closureReason } : {}),
      summary: `${disposition}: ${local.summary || local.qitemId}`, resolution: endItem.resolution || "Closed without a stated result.",
      transitionNote: `${disposition} ${disposition === "Failed" ? "at" : "by"} ${answeredBy} via network hub ${shownHubUrl(receipt.hub_url)} (hub item ${endItem.qitemId})${named}${chosen}.` }))) {
      settle(deps, receipt, end.state, now);
    }
  }
  return null;
}

/** A binding the hub ended: each open request sent through it says once, on its local item, that its answer can't be read
 *  here. The requests stay open, so a new binding for the same seat, hub and participant takes them over. It never throws:
 *  it runs while the connector records the revoke. A note that can't be written is skipped and the others go on. */
export function noteEndedBindingRequests(deps: Pick<NetworkRequestDeps, "db" | "queueRepo">, binding: NetworkBinding, log?: (line: string) => void): void {
  let open: RequestRow[];
  try {
    open = deps.db.prepare("SELECT * FROM network_requests WHERE binding_id = ? AND settled_at IS NULL").all(binding.id) as RequestRow[];
  } catch (error) {
    log?.(`network ${binding.id}: couldn't read its open requests: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  for (const receipt of open) {
    if (Object.hasOwn(receipt, "remote_wait")) deps.db.prepare("UPDATE network_requests SET remote_wait = NULL WHERE local_qitem_id = ?").run(receipt.local_qitem_id);
    if (receipt.last_error === BINDING_ENDED) continue;
    try {
      const local = deps.queueRepo.getById(receipt.local_qitem_id);
      if (local && !LOCAL_CLOSED.has(local.state)) deps.queueRepo.update({ qitemId: local.qitemId, actorSession: OPENRIG_SENDER, transitionNote: BINDING_ENDED });
      deps.db.prepare("UPDATE network_requests SET last_error = ? WHERE local_qitem_id = ?").run(BINDING_ENDED, receipt.local_qitem_id);
    } catch (error) {
      log?.(`network ${binding.id}: couldn't note request ${receipt.local_qitem_id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
