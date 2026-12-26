// A local card mirrored to the network (a request to this seat's own person with mirrorOf): one network copy per card, built from
// the card's own words, so the person can answer it on the network or here.
// - The copy: the card's body, summary, questions and work tags; Studio sends none of its own (mirrorCopy).
// - An answer on the network is recorded on the card through the queue's relay path, as that person's answer with the channel
//   "network"; it never replaces an answer already there, and a card it can't be recorded on stays open (mirrorAnswerOnCard).
// - A card answered or withdrawn here closes the copy, from the card's own record (mirrorOutcomeHere, used by answered-elsewhere).
import type Database from "better-sqlite3";
import type { HumanQuestion } from "@openrig/work-rules/human-questions";
import type { QueueItem, QueueRepository } from "../queue-repository.js";
import { resolveRegisteredHumanAddress, type LoadResult } from "../gateway/human-registry.js";
import { resolveDefaultPerson } from "../gateway/participants.js";
import { NetworkBindingError } from "./network-bindings.js";

const QITEM_ID = /^qitem-[A-Za-z0-9-]{1,96}$/;
const CLOSED = new Set(["done", "canceled", "denied", "failed", "handed-off"]);
/** The work tags a copy carries to the hub (what it's about), never the card's routing or bookkeeping tags. */
const WORK_TAG = /^(project|mission|slice|service|workstream):[^\s]{1,120}$/;

export interface MirrorCopy { body: string; summary: string | null; humanQuestions: HumanQuestion[] | null; tags: string[] }

const refuse = (code: string, message: string, status: 400 | 404 | 409 = 409): never => { throw new NetworkBindingError(code, message, status); };

/** The machine's own person (the default person, or the only one registered), or null when Core can't tell: then the hub's own
 *  refusal decides whose person it is. */
function ownPersonAddress(registry: () => LoadResult): string | null {
  try { const loaded = registry(); return loaded.ok ? resolveDefaultPerson(loaded.entities).person?.address ?? null : null; }
  catch { return null; }
}

/** The network copy of a card, from the card itself: refused with the reason when it isn't an open ask to this machine's own
 *  person. */
export function mirrorCopy(queueRepo: QueueRepository, mirrorOf: unknown, registry: () => LoadResult = () => queueRepo.humanRegistry()): MirrorCopy {
  if (typeof mirrorOf !== "string" || !QITEM_ID.test(mirrorOf.trim())) refuse("invalid_mirror", "mirrorOf names the local card's id (qitem-…).", 400);
  const card = queueRepo.getById((mirrorOf as string).trim());
  if (!card) return refuse("mirror_not_found", `${mirrorOf} isn't a card on this machine, so there's nothing to put on the network.`, 404);
  if (!queueRepo.isPersonAddress(card.destinationSession) || queueRepo.isSharedChannel(card.destinationSession)
    || card.humanIntent === "update" || isPermissionOrPairing(card)) {
    refuse("mirror_not_person_ask", `${card.qitemId} isn't a question to a person, so it has no network copy.`);
  }
  if (CLOSED.has(card.state)) refuse("mirror_closed", `${card.qitemId} is already closed, so it isn't put on the network.`);
  const own = ownPersonAddress(registry);
  if (own && card.destinationSession !== own) {
    refuse("mirror_not_your_person", `${card.qitemId} is for ${card.destinationSession}, not this machine's own person, so it isn't put on the network as a question to your person.`);
  }
  const body = typeof card.body === "string" ? card.body : "";
  if (!body.trim()) refuse("mirror_not_person_ask", `${card.qitemId} has no words to ask, so it has no network copy.`);
  return { body, summary: card.summary ?? null, humanQuestions: card.humanQuestions?.length ? card.humanQuestions : null,
    tags: (card.tags ?? []).filter((tag) => WORK_TAG.test(tag)).slice(0, 8) };
}

function isPermissionOrPairing(card: QueueItem): boolean {
  return (card.tags ?? []).some((tag) => tag === "permission-request" || tag.startsWith("host-pairing"));
}

/** The request that holds this card's live network copy, other than `requestId`: null when there's none. */
export function mirrorTakenBy(db: Database.Database, mirrorOf: string, requestId: string): string | null {
  const row = db.prepare("SELECT local_qitem_id FROM network_requests WHERE mirror_of = ? AND settled_at IS NULL AND local_qitem_id <> ? LIMIT 1")
    .get(mirrorOf, requestId) as { local_qitem_id: string } | undefined;
  return row?.local_qitem_id ?? null;
}

export const mirrorTaken = (mirrorOf: string, by: string): NetworkBindingError =>
  new NetworkBindingError("mirror_taken", `${mirrorOf} is already on the network, by request ${by}.`, 409);

/** A network answer, as the hub's show gives it: each question's option, the words, and the person the hub credits. */
export interface NetworkAnswer { humanAnswers?: Record<string, unknown> | null; resolution?: string | null; answeredByPersonId?: string | null; answeredAt?: string | null }

/** Record a network answer on the card it mirrors, through the relay path: each question by its option (its label as the words),
 *  or the words for a card with no questions, attributed to the person the hub credits (else the card's own person), on the
 *  channel "network". -> "recorded" | "already" (the card was answered or closed here first: it stays as it is) | the reason it
 *  couldn't be recorded (the card stays open). */
export function mirrorAnswerOnCard(queueRepo: QueueRepository, mirrorOf: string, answer: NetworkAnswer, recordedBy: string,
  registry: () => LoadResult = () => queueRepo.humanRegistry()): "recorded" | "already" | string {
  const card = queueRepo.getById(mirrorOf);
  if (!card) return `${mirrorOf} is no longer on this machine.`;
  if (CLOSED.has(card.state) || (card.humanAnswers && Object.keys(card.humanAnswers).length)) return "already";
  let person = card.destinationSession;
  if (typeof answer.answeredByPersonId === "string" && answer.answeredByPersonId.trim()) {
    try {
      const loaded = registry();
      const found = loaded.ok ? resolveRegisteredHumanAddress(answer.answeredByPersonId.trim(), loaded.entities) : null;
      if (found) person = found;
    } catch { /* the card's own person */ }
  }
  const answeredAt = typeof answer.answeredAt === "string" && Number.isFinite(Date.parse(answer.answeredAt)) ? new Date(answer.answeredAt).toISOString() : undefined;
  const questions = card.humanQuestions ?? [];
  const chosen = answer.humanAnswers && typeof answer.humanAnswers === "object" ? answer.humanAnswers : {};
  const relays = questions.length
    ? questions.flatMap((q) => {
      const optionId = chosen[q.id];
      const option = typeof optionId === "string" ? q.options.find((o) => o.id === optionId) : undefined;
      return option ? [{ questionId: q.id, optionId: option.id, text: option.label }] : [];
    })
    : typeof answer.resolution === "string" && answer.resolution.trim() ? [{ text: answer.resolution.trim() }] : [];
  if (!relays.length) return questions.length ? "The network's answer names no option of this card's questions, so it isn't recorded here." : "The network's answer has no words to record.";
  try {
    for (const relay of relays) {
      queueRepo.writeRelayedAnswer({ qitemId: card.qitemId, actorSession: recordedBy,
        relay: { attributedTo: person, channel: "network", ...relay, ...(answeredAt ? { answeredAt } : {}) } });
    }
    return "recorded";
  } catch (error) {
    // Answered here meanwhile is the card's own answer, kept; any other refusal leaves the card open with its reason.
    const now = queueRepo.getById(card.qitemId);
    if (now && (CLOSED.has(now.state) || (now.humanAnswers && Object.keys(now.humanAnswers).length))) return "already";
    return error instanceof Error ? error.message : String(error);
  }
}

/** What happened to a card here, for answered-elsewhere: still open; answered (its answer line and who answered, a registered
 *  person's name); or closed without an answer (withdrawn). */
export type MirrorHere = { kind: "open" } | { kind: "answered"; resolution: string; answeredBy: string | null } | { kind: "withdrawn" };

export function mirrorOutcomeHere(queueRepo: QueueRepository, card: QueueItem, registry: () => LoadResult = () => queueRepo.humanRegistry()): MirrorHere {
  if (!CLOSED.has(card.state)) return { kind: "open" };
  const questions = card.humanQuestions ?? [];
  const chosen = card.humanAnswers ?? {};
  const labels = questions.flatMap((q) => {
    const a = (chosen as Record<string, unknown>)[q.id];
    const option = typeof a === "string" ? q.options.find((o) => o.id === a) : undefined;
    return option ? [option.label] : a && typeof a === "object" && typeof (a as { text?: unknown }).text === "string" ? [(a as { text: string }).text] : [];
  });
  const words = labels.length ? labels.join("; ") : card.state === "done" && typeof card.resolution === "string" ? card.resolution.trim() : "";
  if (!words || card.closureReason === "canceled" || card.state === "canceled" || card.state === "denied") return { kind: "withdrawn" };
  // Who answered: the person whose transition closed the card, by their registered name; unknown, the hub credits the request's own person.
  let answeredBy: string | null = null;
  try {
    const loaded = registry();
    const closer = queueRepo.listTransitions(card.qitemId).slice().reverse().find((t) => CLOSED.has(t.state))?.actorSession ?? null;
    const address = loaded.ok && closer ? resolveRegisteredHumanAddress(closer, loaded.entities) : null;
    const entity = address && loaded.ok ? loaded.entities.find((e) => e.address === address) : undefined;
    answeredBy = entity?.displayName?.trim() || null;
  } catch { answeredBy = null; }
  return { kind: "answered", resolution: words, answeredBy };
}
