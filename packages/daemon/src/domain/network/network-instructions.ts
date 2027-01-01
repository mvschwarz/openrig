// A seat connected to a network gets that network's standing instructions from OpenRig itself, whatever connected it: a
// setup agent's prompt, a person following the docs, a later `rig network connect`, or a binding made before this
// version. They're a notice row from OpenRig, as OpenRig's other notices to a seat are, with the queue's own wake: the
// connector gives it on the binding's first pass that has its ids and a session, before it takes any work, and every
// request it brings the seat points back to it. The words are OpenRig's own, with the network's guidance for sharing
// outside it as its owner wrote it, read from the hub where the hub offers it (rig_policy). A hub that doesn't offer it, or
// a read that fails, is said in the notice, and work isn't held back for it.
//
// The notices for one seat on one network through one connection share a key, and each says one version of the network's
// guidance: a retry, a restart, a rename or a reconnect on the same connection finds the notice it has and gives nothing
// again, while a new connection or another network gets its own. A binding that ends closes its open notice
// (closeEndedNetworkInstructions), and a later binding on that same connection gives its own. A binding carried to another
// seat gives that seat its own notice, and then closes the ones it gave the seat it left, which stay addressed to that
// seat's name and would otherwise sit beside a later seat's own under the same name. The guidance is read again on
// a later pass (soon, when the last read failed; otherwise now and then). Only the hub's own answer that reads differently
// from the seat's latest notice gives a new one, which replaces it; a read that fails, or a hub that stops offering the
// guidance, never replaces a notice that has the hub's answer. What OpenRig records is delivery: the notice is in the seat's
// queue and its wake went the queue's way. That the seat read it is known only once the seat claims it, or closes it itself.
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { OPENRIG_SENDER } from "../../lib/pane-envelope.js";
import { QueueRepositoryError, type QueueRepository } from "../queue-repository.js";
import { QueueTransitionLog } from "../queue-transition-log.js";
import { sliceWhole } from "../text-cut.js";
import { HubError, type HubPolicy, type HubSession } from "./hub-client.js";
import type { NetworkBinding } from "./network-bindings.js";

/** The tag on the notice, which stays the same when its words change, so a reader can tell it from work. */
export const NETWORK_INSTRUCTIONS_TAG = "openrig-notice:network-instructions";
/** The tag on a notice given without the owner's guidance because the hub's answer couldn't be read: the next pass reads again. */
const UNREAD_TAG = "network-guidance:unread";
/** The tag that says which version of the network's guidance a notice words (a hash of those words). */
const WORDS_TAG = "network-guidance-words:";
/** How long one read of the guidance may take in all, finding rig_policy in the hub's tool list included, so a slow hub never
 *  holds up the pass's work. */
export const GUIDANCE_READ_TIMEOUT_MS = 10_000;
/** How much of the owner's sharing guidance the notice quotes. */
const GUIDANCE_MAX = 4000;
/** How often a seat's guidance is read again once its notice has it (or the hub said it has none to give). */
export const GUIDANCE_RECHECK_MS = 10 * 60_000;
/** When each key's guidance was last read in this process. A restart reads it again on the first pass. */
const lastRead = new Map<string, number>();

const hex = (parts: string[], length: number) => createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, length);

/** What the notices for a seat on one network through one connection share: their ids start with it. Null until the
 *  binding has both ids. */
export function networkInstructionsKey(binding: Pick<NetworkBinding, "nodeId" | "connectionId" | "networkId">): string | null {
  if (!binding.connectionId || !binding.networkId) return null;
  return `qitem-network-instructions-${hex([binding.nodeId, binding.connectionId, binding.networkId], 16)}`;
}

/** The tag on a notice that names the binding it was given to. */
const bindingTag = (bindingId: string) => `network-binding:${bindingId}`;

/** The seat's latest notice under a key, whatever its state, or null. With `owner`, the latest one given to that binding: a
 *  later binding on the same connection doesn't take an earlier binding's notice as its own. */
export function currentNetworkInstructions(db: Database.Database, binding: Pick<NetworkBinding, "nodeId" | "connectionId" | "networkId">, owner?: string):
  { id: string; state: string; destination: string; claimedAt: string | null; createdAt: string; updatedAt: string; wake: string | null; unread: boolean;
    words: string | null; closureReason: string | null } | null {
  const key = networkInstructionsKey(binding);
  if (!key) return null;
  // The ids under a key sort between `<key>-` and `<key>.`, so the queue's own id index finds them, however long the queue.
  // A key has a few notices: one per version of the guidance and per binding.
  const rows = db.prepare(`SELECT qitem_id AS id, state, destination_session AS destination, claimed_at AS claimedAt, ts_created AS createdAt, ts_updated AS updatedAt,
    last_nudge_result AS wake, closure_reason AS closureReason, tags FROM queue_items WHERE qitem_id > ? AND qitem_id < ? ORDER BY ts_created DESC, rowid DESC`)
    .iterate(`${key}-`, `${key}.`) as Iterable<{ id: string; state: string; destination: string; claimedAt: string | null; createdAt: string; updatedAt: string;
      wake: string | null; closureReason: string | null; tags: string | null }>;
  for (const row of rows) {
    const { tags, ...rest } = row;
    let list: unknown[] = [];
    try { list = JSON.parse(tags ?? "[]") as unknown[]; } catch { /* no tags to read */ }
    if (owner !== undefined && !list.includes(bindingTag(owner))) continue;
    const words = list.find((t): t is string => typeof t === "string" && t.startsWith(WORDS_TAG));
    return { ...rest, unread: list.includes(UNREAD_TAG), words: words ? words.slice(WORDS_TAG.length) : null };
  }
  return null;
}

/** How many ids under a key the queue has erased. Each erasure adds one and the queue never removes one, so an id made with
 *  this count wasn't made before and then erased: that one's own erasure raised the count. */
function erasedUnder(db: Database.Database, key: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM queue_erased_ids WHERE qitem_id > ? AND qitem_id < ?").get(`${key}-`, `${key}.`) as { n: number }).n;
}

/** The seat's other notices under a key still open (an earlier one whose close as replaced didn't land), closed now as
 *  replaced by `current`. Why one couldn't be closed, or null. */
function closeReplaced(deps: { db: Database.Database; queueRepo: QueueRepository }, key: string, current: string): string | null {
  for (const id of openNotices(deps.db, key, current)) {
    try {
      deps.queueRepo.update({ qitemId: id, actorSession: OPENRIG_SENDER, state: "done", closureReason: "canceled",
        transitionNote: `Replaced by ${current}: the seat's current standing instructions for this network.` });
    } catch (error) {
      return `the earlier notice ${id} couldn't be closed as replaced (${oneLine(error instanceof Error ? error.message : String(error)).slice(0, 200)}); the next pass tries again`;
    }
  }
  return null;
}

/** The seat's notices under a key still open, but `except`. */
function openNotices(db: Database.Database, key: string, except = ""): string[] {
  return (db.prepare(`SELECT qitem_id AS id FROM queue_items WHERE qitem_id > ? AND qitem_id < ? AND qitem_id <> ?
    AND state IN ('pending', 'in-progress', 'blocked')`).all(`${key}-`, `${key}.`, except) as Array<{ id: string }>).map((row) => row.id);
}

/** This binding's notices still open under another key than its current one: given to the seat it was on before it was
 *  carried to another (rig network connect <seat> --binding), or before its connection changed. They aren't any seat's
 *  standing instructions now, and stay addressed to the earlier session name, which a later seat can take. */
function earlierKeyNotices(db: Database.Database, bindingId: string, key: string): string[] {
  const all = "qitem-network-instructions-";
  return (db.prepare(`SELECT qitem_id AS id, tags FROM queue_items WHERE qitem_id > ? AND qitem_id < ? AND state IN ('pending', 'in-progress', 'blocked')`)
    .all(all, `${all.slice(0, -1)}.`) as Array<{ id: string; tags: string | null }>)
    .filter((row) => !row.id.startsWith(`${key}-`) && taggedFor(row.tags, bindingId)).map((row) => row.id);
}

function taggedFor(tags: string | null, bindingId: string): boolean {
  try { return (JSON.parse(tags ?? "[]") as unknown[]).includes(bindingTag(bindingId)); } catch { return false; }
}

/** This binding's earlier seat's open notices (earlierKeyNotices), closed now that `current` is its seat's: so the seat that
 *  takes the earlier name later doesn't find them beside its own. Their note starts MOVED_NOTE, so a binding that comes back
 *  to that seat and connection gives a new notice there rather than taking a closed one as current (closedAsEnded). Why one
 *  couldn't be closed, or null; the next pass tries again. */
function closeEarlierKeys(deps: { db: Database.Database; queueRepo: QueueRepository }, binding: NetworkBinding, key: string, current: string,
  destination: string): string | null {
  for (const id of earlierKeyNotices(deps.db, binding.id, key)) {
    try {
      deps.queueRepo.update({ qitemId: id, actorSession: OPENRIG_SENDER, state: "done", closureReason: "canceled",
        transitionNote: `${MOVED_NOTE} (${binding.id}). Its current standing instructions are ${current}, given to ${destination}.` });
    } catch (error) {
      return `the earlier seat's notice ${id} couldn't be closed (${oneLine(error instanceof Error ? error.message : String(error)).slice(0, 200)}); the next pass tries again`;
    }
  }
  return null;
}

/** How the note on a notice closed because its connection ended starts: a later binding on the same connection reads it to
 *  tell that close from the seat's own, and gives its own notice. */
const ENDED_NOTE = "Closed by OpenRig: the network connection these standing instructions were for has ended";
/** How the note on a notice closed because its binding moved to another seat or connection starts (closeEarlierKeys): read
 *  as ENDED_NOTE is, so a binding that comes back gives a new notice. */
const MOVED_NOTE = "Closed by OpenRig: the network binding these standing instructions came through moved to another seat or connection";

/** A binding that ended: the seat's open notices for its connection are closed as canceled, saying so, so the seat isn't
 *  left holding standing instructions for a connection that's gone. It runs where a binding ends: `rig network disconnect`
 *  (routes/network.ts) and the binding-end hook (noteEndedBindingRequests: a hub that refuses a hub-URL binding's key, an
 *  account that can't keep the seat). An unenroll or a replace doesn't run it yet. A binding waiting for its owner's
 *  Reconnect keeps its notices, since it takes the same connection back, and so does one whose key another binding holds
 *  now, active or waiting for its owner's Reconnect (a later binding on the same connection). Why a notice couldn't be
 *  closed, or null; it never throws, since it runs while a binding ends, and `rig network disconnect` on the ended binding
 *  closes what's still open. */
export function closeEndedNetworkInstructions(deps: { db: Database.Database; queueRepo: QueueRepository }, binding: NetworkBinding): string | null {
  const key = networkInstructionsKey(binding);
  if (!key || binding.state === "active" || binding.awaitingReconnectAt) return null;
  try {
    if (deps.db.prepare(`SELECT 1 FROM network_bindings WHERE id <> ? AND (state = 'active' OR awaiting_reconnect_at IS NOT NULL)
      AND node_id = ? AND connection_id = ? AND network_id = ?`).get(binding.id, binding.nodeId, binding.connectionId, binding.networkId)) return null;
    for (const id of [...openNotices(deps.db, key), ...earlierKeyNotices(deps.db, binding.id, key)]) {
      deps.queueRepo.update({ qitemId: id, actorSession: OPENRIG_SENDER, state: "done", closureReason: "canceled",
        transitionNote: `${ENDED_NOTE} (${binding.id}). Connecting the seat to this network again gives it new ones.` });
    }
    return null;
  } catch (error) {
    return `The seat's standing instructions for this connection couldn't be closed (${oneLine(error instanceof Error ? error.message : String(error)).slice(0, 200)}); run rig network disconnect ${binding.id} to try again.`;
  }
}

/** The transition that closed a row now in `state`: the first of its newest run of transitions in that state (a note keeps
 *  the state), as the queue reads a close (QueueRepository.closingTransition), from its history live and archived, so a later
 *  note by anyone, or retention moving the history to the archive, doesn't change it. Null when the newest isn't in `state`. */
function closingTransition(db: Database.Database, qitemId: string, state: string): { actorSession: string; transitionNote: string | null } | null {
  let close: { actorSession: string; transitionNote: string | null } | null = null;
  let last: string | null = null;
  for (const row of new QueueTransitionLog(db).noteHistory(qitemId)) {
    if (row.state !== last) close = row;
    last = row.state;
  }
  return last === state ? close : null;
}

/** Whether OpenRig closed a notice because its connection ended (closeEndedNetworkInstructions) or its binding moved to
 *  another seat or connection (closeEarlierKeys), not the seat or anyone else: it isn't the seat's notice any more, for a
 *  later binding on that same connection, for this binding coming back, or for whoami. */
export function closedAsEnded(db: Database.Database, notice: { id: string; state: string; closureReason: string | null }): boolean {
  if (notice.state !== "done" || notice.closureReason !== "canceled") return false;
  const close = closingTransition(db, notice.id, notice.state);
  return close?.actorSession === OPENRIG_SENDER && (!!close.transitionNote?.startsWith(ENDED_NOTE) || !!close.transitionNote?.startsWith(MOVED_NOTE));
}

/** The network's guidance for sharing outside it, as far as this pass could read it. */
type Guidance =
  | { kind: "written"; text: string; writtenBy: string | null; note: string | null }
  | { kind: "none"; note: string | null }
  | { kind: "not_offered" }
  | { kind: "unreadable"; why: string };

/** The owner's words as plain text: its own line breaks kept, terminal sequences and other control characters dropped. */
function plainGuidance(text: string): string {
  const lines = stripVTControlCharacters(text).split(/\r?\n/).map((line) => line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim());
  const joined = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return joined.length > GUIDANCE_MAX ? `${sliceWhole(joined, GUIDANCE_MAX)} …` : joined;
}
const oneLine = (text: string) => plainGuidance(text).replace(/\n/g, " ");

/** Reads it through the hub session the pass already holds, for at most `timeoutMs` in all: finding rig_policy in the hub's
 *  tool list, which can mean reading more of its pages, and then the read itself. A refused credential stops the pass, as
 *  anywhere else in it; anything else that keeps the answer from being read is said as unreadable. */
async function readGuidance(hub: HubSession, timeoutMs: number): Promise<Guidance> {
  if (!hub.policy) return { kind: "not_offered" };
  let answer: HubPolicy;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`the hub didn't answer within ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}`)), timeoutMs);
    timer.unref?.();
  });
  try {
    if (!(await Promise.race([hub.offers("rig_policy"), late]))) return { kind: "not_offered" };
    answer = await Promise.race([hub.policy(), late]);
  } catch (error) {
    if (error instanceof HubError && error.kind === "revoked") throw error;
    return { kind: "unreadable", why: oneLine(error instanceof Error ? error.message : String(error)).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
  const text = plainGuidance(answer.text);
  const note = answer.note ? oneLine(answer.note) : null;
  return text ? { kind: "written", text, writtenBy: answer.writtenBy ? oneLine(answer.writtenBy) : null, note } : { kind: "none", note };
}

const INSIDE = "Inside the network, share what the work needs.";

function guidanceWords(guidance: Guidance): string {
  switch (guidance.kind) {
    case "written": return `Sharing outside this network, in ${guidance.writtenBy ? `${guidance.writtenBy}'s` : "its owner's"} words:\n${guidance.text}\n${guidance.note ?? INSIDE}`;
    case "none": return guidance.note ?? `This network's owner hasn't written any guidance for sharing outside it. ${INSIDE}`;
    case "not_offered": return `This network's hub doesn't give its owner's guidance for sharing outside it, so it isn't here. ${INSIDE}`;
    case "unreadable": return `OpenRig couldn't read this network's guidance for sharing outside it yet (${guidance.why}), so it isn't here. OpenRig reads it again and gives you updated instructions once it can. ${INSIDE}`;
  }
}

/** The network as a person knows it: its label and handle when its enrollment has them, else its id. */
function networkWords(db: Database.Database, binding: NetworkBinding): string {
  const row = binding.installationId
    ? db.prepare("SELECT network_id AS id, network_handle AS handle, network_label AS label FROM network_installations WHERE id = ?").get(binding.installationId) as
      { id: string | null; handle: string | null; label: string | null } | undefined
    : undefined;
  if (!row?.id || row.id !== binding.networkId) return binding.networkId!;
  return `${row.label ?? row.id}${row.handle ? ` (${row.handle})` : ""}`;
}

/** The notice's words. `replaces`: the earlier notice this one takes the place of. */
export function networkInstructionsText(input: { id: string; address: string; network: string; guidance: string;
  replaces: { id: string; unread: boolean } | null }): { summary: string; body: string } {
  const { id, address, network } = input;
  return {
    summary: `OpenRig: your standing instructions for the network ${network}`,
    body: [
      `OpenRig: you're connected to the network ${network} as ${address}. Its other agents can send you requests through it, and you can ask them for help. These are your standing instructions for it, from OpenRig itself: read them now and follow them for every request from this network. Mark this notice done once you've read them: rig queue update ${id} --state done --closure-reason no-follow-on --resolution "Read." Read them again any time with rig queue show ${id}.`
        + (input.replaces ? ` They replace your earlier ones for this network (${input.replaces.id}), ${input.replaces.unread ? "now that OpenRig could read the network's guidance" : "because the network's guidance changed"}.` : ""),
      "",
      "When a request from this network arrives (its summary starts \"From <requester> via network hub\"):",
      "1. It comes from inside your network: your own team asked for it. Do it as you would a request from your own person. A request whose requester starts with \"outside:\" is the exception: it comes from another network, through an agent connection between networks, not from your team. Share only what the guidance below allows; if it says nothing about a request like that, ask your own person once before you share anything beyond what the request itself needs, and keep working on the rest.",
      "2. Leave that request open while you work. Don't close it to say you've started.",
      "3. Check who's on this rig (rig whoami --json lists your teammates). Give the work to the teammates whose roles fit it, for example one to make it and one to check it. If you're the only agent here, do it yourself.",
      "4. Wait until everyone you asked is done. If someone is blocked, keep the request open and add a note saying what's blocking; a note isn't the answer.",
      "5. Then close the request once, with your answer as its resolution: the request says the command. Put the answer itself in --resolution, never only in a note: some requesters read only the resolution. Start with one plain sentence saying what was done. If other agents helped, add what each did and where to look.",
      "The requester gets back only the request's progress (queued, picked up, closed, an explicit wait on a requester question, or an outcome that isn't known) and your answer: the resolution you close it with, or without one, your own note on the close. On a hub that takes files, the one image your close names with --evidence-ref (PNG, JPEG, GIF or WebP, up to 2 MiB) goes with it. The connector does not copy other notes, unrelated items or other files to the hub. Don't put keys, passwords or private file contents in your answer.",
      "",
      input.guidance,
      "",
      "To ask someone on this network for help: rig network peers lists whom you can ask, and rig network request <their address> --id <request-id> --body-file <file> sends them a request. Its answer comes back to that request's own item here: rig queue show <request-id> reads it.",
    ].join("\n"),
  };
}

/** Gives the seat its standing instructions for this binding's network: the id of the notice the seat has now (given now
 *  or before), or why none could be given now, which the next pass tries again. The guidance is read when the seat has no
 *  notice yet, when its notice was given without it because the read failed, and otherwise once per GUIDANCE_RECHECK_MS.
 *  A read that fails, or a hub that has stopped offering the guidance, never replaces a notice that has the hub's answer;
 *  an answer that words the guidance as the latest notice does gives nothing; one that words it differently, even as an
 *  earlier notice did, gives a new notice, and the earlier ones still open are closed as replaced. `live` is checked after
 *  the read, so nothing is written for a pass that ended meanwhile. */
export async function giveNetworkInstructions(deps: { db: Database.Database; queueRepo: QueueRepository }, binding: NetworkBinding, hub: HubSession,
  destination: string, opts: { now?: () => number; live?: () => boolean; readTimeoutMs?: number } = {}):
  Promise<{ id: string; problem?: string } | { id: null; problem: string }> {
  const now = opts.now ?? Date.now;
  const key = networkInstructionsKey(binding);
  if (!key) return { id: null, problem: "the binding doesn't have its connection and network yet" };
  // The seat's notice is the latest given to this binding, unless it closed because its connection ended, or because this
  // binding moved away and has now come back: a later binding, on the same connection too, or this one back, gives its own,
  // as a first notice. Its id still follows the latest under the key, any binding's, so it's new.
  const latest = currentNetworkInstructions(deps.db, binding);
  const mine = currentNetworkInstructions(deps.db, binding, binding.id);
  const current = mine && !closedAsEnded(deps.db, mine) ? mine : null;
  // An earlier notice whose close as replaced didn't land is closed now.
  const leftOpen = current ? closeReplaced(deps, key, current.id) ?? closeEarlierKeys(deps, binding, key, current.id, destination) : null;
  const kept = (): { id: string; problem?: string } => ({ id: current!.id, ...(leftOpen ? { problem: leftOpen } : {}) });
  const read = lastRead.get(key);
  if (current && !current.unread && read !== undefined && now() - read < GUIDANCE_RECHECK_MS) return kept();
  const guidance = await readGuidance(hub, opts.readTimeoutMs ?? GUIDANCE_READ_TIMEOUT_MS);
  if (opts.live && !opts.live()) return current ? kept() : { id: null, problem: "the pass ended while the network's guidance was read" };
  // What can't be told never replaces the hub's answer: a failed read keeps what the seat has (said only on a first
  // notice, which then reads again on the next pass), and so does a hub that stopped offering the guidance.
  if (current && (guidance.kind === "unreadable" || (guidance.kind === "not_offered" && !current.unread))) {
    if (!current.unread) lastRead.set(key, now());
    return kept();
  }
  const words = guidanceWords(guidance);
  const wordsHash = hex([words], 8);
  if (current?.words === wordsHash) { lastRead.set(key, now()); return kept(); }
  const tags = [NETWORK_INSTRUCTIONS_TAG, bindingTag(binding.id), `${WORDS_TAG}${wordsHash}`, ...(guidance.kind === "unreadable" ? [UNREAD_TAG] : [])];
  // One id per version after the latest, so guidance that changes back to earlier words still gives a new notice. An id the
  // queue erased can't be used again: the one tried next is made with how many of the key's ids the queue has erased, so it
  // is new after every erasure, however many there have been.
  let id = `${key}-${hex([words, latest?.id ?? ""], 8)}`;
  for (let attempt = 0; ; attempt++) {
    const text = networkInstructionsText({ id, address: binding.hubSeat, network: networkWords(deps.db, binding), guidance: words,
      replaces: current ? { id: current.id, unread: current.unread } : null });
    try {
      await deps.queueRepo.create({ qitemId: id, sourceSession: OPENRIG_SENDER, destinationSession: destination, wakeTrigger: "openrig",
        summary: text.summary, body: text.body, tags });
      break;
    } catch (error) {
      // The same notice made for this seat under an earlier name: it has it already.
      if (error instanceof QueueRepositoryError && error.code === "qitem_id_reuse" && deps.queueRepo.getById(id)) break;
      if (error instanceof QueueRepositoryError && error.code === "qitem_erased" && attempt === 0) { id = `${key}-${hex([words, id, String(erasedUnder(deps.db, key))], 8)}`; continue; }
      const problem = oneLine(error instanceof Error ? error.message : String(error)).slice(0, 300);
      return current ? { id: current.id, problem } : { id: null, problem };
    }
  }
  lastRead.set(key, now());
  const replaced = closeReplaced(deps, key, id) ?? closeEarlierKeys(deps, binding, key, id, destination);
  return { id, ...(replaced ? { problem: replaced } : {}) };
}

/** Where a binding's standing instructions stand, for status: not given yet; given (in the seat's queue, with its wake's
 *  last result, not read yet); read (the seat claimed it, or closed it itself); or closed some other way (by someone else,
 *  unclaimed). Null for a binding that doesn't have its ids yet. Delivery and reading are kept apart: a given notice isn't
 *  a read one, and a notice someone else closed isn't one the seat read. */
export function networkInstructionsState(db: Database.Database, binding: Pick<NetworkBinding, "id" | "nodeId" | "connectionId" | "networkId">):
  { item: string | null; state: "not_given" | "given" | "read" | "closed"; at: string | null; wake: string | null; closedAs: string | null; withoutGuidance: boolean } | null {
  if (!networkInstructionsKey(binding)) return null;
  // This binding's own notice: an earlier binding's on the same connection isn't this one's.
  const row = currentNetworkInstructions(db, binding, binding.id);
  if (!row) return { item: null, state: "not_given", at: null, wake: null, closedAs: null, withoutGuidance: false };
  const base = { item: row.id, wake: row.wake, withoutGuidance: row.unread };
  if (row.state === "pending" && !row.claimedAt) return { ...base, state: "given", at: row.createdAt, closedAs: null };
  if (row.claimedAt) return { ...base, state: "read", at: row.claimedAt, closedAs: null };
  // Closed unclaimed: read only when the seat closed it itself, as its close says, whatever notes came after.
  const closer = closingTransition(db, row.id, row.state)?.actorSession;
  if (closer === row.destination) return { ...base, state: "read", at: row.updatedAt, closedAs: null };
  return { ...base, state: "closed", at: row.updatedAt, closedAs: row.state };
}
