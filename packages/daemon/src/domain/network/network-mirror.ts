// A local card mirrored to the network (a request to this seat's own person with mirrorOf): one network copy per card, built from
// the card's own words, so the person can answer it on the network or here.
// - The copy: the card's body, summary, questions and work tags; Studio sends none of its own (mirrorCopy). Only an ordinary ask
//   to a person is copied, by the same rule that lets a relayed answer land on it. The hub routes it as it routes any question
//   to the seat's person; the copy names whom the card asks (by name, never by address), and nothing claims that person saw it.
// - An answer on the network is recorded on the card through the queue's relay path, on the channel "network" with Core's network
//   record: credited to the person who answered when they're registered here, else to the recording seat with the network's name
//   for them, never to the card's own person. All of its questions or none; it never replaces an answer already there, and a card
//   it can't be recorded on stays open and says why (mirrorAnswerOnCard).
// - A card answered or withdrawn here closes the copy, from the card's own record (mirrorOutcomeHere, used by answered-elsewhere).
import type Database from "better-sqlite3";
import type { HumanQuestion } from "@openrig/work-rules/human-questions";
import { QueueRepositoryError, type QueueItem, type QueueRepository } from "../queue-repository.js";
import { renderRelayedAnswers, type RelayExpectation } from "../relayed-answers.js";
import { resolveRegisteredHumanAddress, type HumanFragment, type LoadResult } from "../gateway/human-registry.js";
import { NetworkBindingError } from "./network-bindings.js";

const QITEM_ID = /^qitem-[A-Za-z0-9-]{1,96}$/;
/** A card that's finished here. A card handed on isn't: its successor still waits for the answer. */
const FINAL = new Set(["done", "canceled", "denied", "failed"]);
const HANDED_ON = "handed-off";
/** The work tags a copy carries to the hub (what it's about), never the card's routing or bookkeeping tags. */
const WORK_TAG = /^(project|mission|slice|service|workstream):[A-Za-z0-9._:/-]{1,120}$/;

/** The copy: its body (the first line naming whom the card asks, a blank line, then the card's words), and the card's words alone. */
export interface MirrorCopy { body: string; words: string; summary: string | null; humanQuestions: HumanQuestion[] | null; tags: string[] }

/** The copy's body as first recorded, when it's this card's words under a first line of ours: a retry keeps it as it went out,
 *  so a rename or an unreadable name since doesn't change the copy. Null when the card's words have changed. */
export function recordedMirrorBody(recorded: string | null | undefined, words: string): string | null {
  if (typeof recorded !== "string" || !recorded.endsWith(`\n\n${words}`)) return null;
  const first = recorded.slice(0, recorded.length - words.length - 2);
  return first.startsWith("Asked of ") && !first.includes("\n") ? recorded : null;
}

const refuse = (code: string, message: string, status: 400 | 404 | 409 = 409): never => { throw new NetworkBindingError(code, message, status); };

/** Whom the card asks, as the copy's first line says it: their registered name, never their address (on a Hosted machine a
 *  person's address carries the account's id, which goes only to the machine that registered it), and "a person on this
 *  computer" when no name can be read. */
function askedOfLine(card: QueueItem, registry: () => LoadResult): string {
  let name: string | null = null;
  try {
    const loaded = registry();
    if (loaded.ok) name = loaded.entities.find((entity) => entity.address === card.destinationSession)?.displayName?.replace(/\s+/g, " ").trim() || null;
  } catch { name = null; }
  // A name that is an address (a Hosted person with no chosen name is named by their e-mail) isn't shown either.
  if (name && name.includes("@")) name = null;
  return name ? `Asked of ${name} in this computer's Needs you.` : "Asked of a person on this computer, in its Needs you.";
}

/** The network copy of a card, from the card itself, led by a line naming whom the card asks: refused with the reason when it
 *  isn't an open ordinary ask to a person. `retry`: the same request asking again, which reads what was sent even if the card has
 *  closed since. */
export function mirrorCopy(queueRepo: QueueRepository, mirrorOf: unknown, registry: () => LoadResult = () => queueRepo.humanRegistry(),
  opts: { retry?: boolean } = {}): MirrorCopy {
  if (typeof mirrorOf !== "string" || !QITEM_ID.test(mirrorOf.trim())) refuse("invalid_mirror", "mirrorOf names the local card's id (qitem-…).", 400);
  const card = queueRepo.getById((mirrorOf as string).trim());
  if (!card) return refuse("mirror_not_found", `${mirrorOf} isn't a card on this machine, so there's nothing to put on the network.`, 404);
  // A retry of the same request keeps what it recorded: the card it names was checked when it was first sent, and its destination and kind
  // don't change after (CodeRabbit on #5601: an unreadable human registry refused a retry before it could return the saved copy).
  if (!opts.retry && (!queueRepo.isPersonAddress(card.destinationSession) || queueRepo.isSharedChannel(card.destinationSession) || !queueRepo.takesRelayedAnswers(card))) {
    refuse("mirror_not_person_ask", `${card.qitemId} isn't an ordinary question to a person (a permission request, a pairing request or an update is answered only here), so it has no network copy.`);
  }
  if (!opts.retry && (FINAL.has(card.state) || card.state === HANDED_ON)) refuse("mirror_closed", `${card.qitemId} is already closed, so it isn't put on the network.`);
  const words = typeof card.body === "string" ? card.body : "";
  if (!words.trim()) refuse("mirror_not_person_ask", `${card.qitemId} has no words to ask, so it has no network copy.`);
  const body = `${askedOfLine(card, registry)}\n\n${words}`;
  return { body, words, summary: card.summary ?? null, humanQuestions: card.humanQuestions?.length ? card.humanQuestions : null,
    tags: (card.tags ?? []).filter((tag) => WORK_TAG.test(tag)).slice(0, 8) };
}

/** The request that holds this card's live network copy, other than `requestId`: null when there's none. */
export function mirrorTakenBy(db: Database.Database, mirrorOf: string, requestId: string): string | null {
  const row = db.prepare("SELECT local_qitem_id FROM network_requests WHERE mirror_of = ? AND settled_at IS NULL AND local_qitem_id <> ? LIMIT 1")
    .get(mirrorOf, requestId) as { local_qitem_id: string } | undefined;
  return row?.local_qitem_id ?? null;
}

export const mirrorTaken = (mirrorOf: string, by: string): NetworkBindingError =>
  new NetworkBindingError("mirror_taken", `${mirrorOf} is already on the network, by request ${by}.`, 409);

/** A network answer, as the hub's show gives it: each question's option, the words, the hub item, and who answered (the person id
 *  this machine registered them under, and the name they chose). */
export interface NetworkAnswer { humanAnswers?: Record<string, unknown> | null; resolution?: string | null; answeredByPersonId?: string | null;
  answeredBy?: string | null; answeredAt?: string | null; hubQitemId: string;
  /** The question recorded in the local mirror request, never a fresh snapshot of the card or words supplied by the hub. */
  expect: RelayExpectation | null }

/** The registered person the hub's id names: the hub sends the id this machine registered them under (a bare entity id), or,
 *  from an older hub, an address. null when it names nobody registered here. */
function registeredPerson(queueRepo: QueueRepository, registry: () => LoadResult, personId: string | null | undefined): string | null {
  const id = typeof personId === "string" ? personId.trim() : "";
  if (!id) return null;
  try {
    const loaded = registry();
    if (!loaded.ok) return null;
    const address = loaded.entities.find((entity) => entity.entityId === id)?.address ?? resolveRegisteredHumanAddress(id, loaded.entities);
    return address && queueRepo.isPersonAddress(address) ? address : null;
  } catch { return null; }
}

/** Say on the card itself why the network's answer isn't on it (best effort: the request's close says it too). */
function noteCard(queueRepo: QueueRepository, card: QueueItem, actorSession: string, note: string): void {
  try { queueRepo.update({ qitemId: card.qitemId, actorSession, transitionNote: note }); }
  catch (error) { if (!(error instanceof QueueRepositoryError)) throw error; /* said on the request */ }
}

const answered = (card: QueueItem): boolean =>
  !!(card.humanAnswers && Object.keys(card.humanAnswers).length) || !!card.relayedAnswers?.relays.length || !!card.relayedAnswers?.directAnswers?.length;

/** Record a network answer on the card it mirrors, through the relay path: each question by its option (its label as the words),
 *  or the words for a card with no questions, on the channel "network" with Core's network record (the hub item, and the name the
 *  hub gives who answered). It's credited to the person who answered when the hub's id for them is a person registered here;
 *  anyone else (a teammate not registered here, or no id given) is recorded as the seat that recorded it, with that name beside
 *  it, never as the card's own person. All of the card's questions in one transaction, or none.
 *  -> "recorded" | "already" (the card was closed here first: it stays as it is) | the reason it couldn't be recorded (the card
 *  stays open, and its history says so), including a card already partly answered here. */
export function mirrorAnswerOnCard(db: Database.Database, queueRepo: QueueRepository, mirrorOf: string, answer: NetworkAnswer, recordedBy: string,
  registry: () => LoadResult = () => queueRepo.humanRegistry()): "recorded" | "already" | string {
  const card = queueRepo.getById(mirrorOf);
  if (!card) return `${mirrorOf} is no longer on this machine.`;
  if (FINAL.has(card.state)) return "already";
  const name = typeof answer.answeredBy === "string" && answer.answeredBy.trim() ? answer.answeredBy.trim().slice(0, 200) : null;
  const network = { hubQitemId: answer.hubQitemId, answeredByName: name };
  const unrecorded = (reason: string): string => {
    noteCard(queueRepo, card, recordedBy, `Answered on the network${name ? ` by ${name}` : ""} (hub item ${answer.hubQitemId}), but not recorded here: ${reason}`);
    return reason;
  };
  const expect = answer.expect;
  if (!expect) return unrecorded("The recorded question isn't available here, so the network's answer can't be checked against this card.");
  if (answered(card)) return unrecorded(`${card.qitemId} already has part of its answer here, so the network's answer isn't recorded over it; answer what's left here.`);
  if (card.state === HANDED_ON) return unrecorded(`${card.qitemId} was handed on${card.handedOffTo ? ` to ${card.handedOffTo}` : ""}; answer it there.`);
  const person = registeredPerson(queueRepo, registry, answer.answeredByPersonId) ?? recordedBy;
  const answeredAt = typeof answer.answeredAt === "string" && Number.isFinite(Date.parse(answer.answeredAt)) ? new Date(answer.answeredAt).toISOString() : undefined;
  const questions = card.humanQuestions ?? [];
  const chosen = answer.humanAnswers && typeof answer.humanAnswers === "object" ? answer.humanAnswers : {};
  const picks = questions.map((q) => {
    const optionId = chosen[q.id];
    return { q, option: typeof optionId === "string" ? q.options.find((o) => o.id === optionId) : undefined };
  });
  const open = picks.filter((pick) => !pick.option).map((pick) => `"${pick.q.question}"`);
  if (questions.length && open.length) {
    return unrecorded(`the network's answer leaves ${open.join(", ")} without one of this card's options, so none of it is recorded; answer it here.`);
  }
  const words = typeof answer.resolution === "string" ? answer.resolution.trim() : "";
  if (!questions.length && !words) return unrecorded("the network's answer has no words to record.");
  const relays = questions.length
    ? picks.map(({ q, option }) => ({ questionId: q.id, optionId: option!.id, text: option!.label }))
    : [{ text: words }];
  try {
    // One envelope for every question's answer: they commit together, and nobody hears of one before all of them commit (CodeRabbit
    // on #5601: a refused second answer rolled the first back after a subscriber had already read it).
    queueRepo.withAnswerEnvelope((envelope) => {
      for (const relay of relays) {
        queueRepo.writeRelayedAnswer({ qitemId: card.qitemId, actorSession: recordedBy, expect,
          relay: { attributedTo: person, channel: "network", network, ...relay, ...(answeredAt ? { answeredAt } : {}) } }, envelope);
      }
    });
    return "recorded";
  } catch (error) {
    if (!(error instanceof QueueRepositoryError)) throw error;
    // Answered here meanwhile is the card's own answer, kept; any other refusal leaves the card open with its reason.
    const now = queueRepo.getById(card.qitemId);
    if (now && FINAL.has(now.state)) return "already";
    return unrecorded(error instanceof Error ? error.message : String(error));
  }
}

/** What happened to a card here, for answered-elsewhere: still open; handed on (its successor still waits); answered (the answer
 *  line, and who answered by a registered person's name, null when they have none); or closed without a person's answer
 *  (withdrawn, including an agent closing its own question). */
export type MirrorHere = { kind: "open" } | { kind: "handed-on"; to: string | null }
  | { kind: "answered"; resolution: string; answeredBy: string | null } | { kind: "withdrawn" };

export function mirrorOutcomeHere(queueRepo: QueueRepository, card: QueueItem, registry: () => LoadResult = () => queueRepo.humanRegistry()): MirrorHere {
  if (card.state === HANDED_ON) return { kind: "handed-on", to: card.handedOffTo ?? null };
  if (!FINAL.has(card.state)) return { kind: "open" };
  if (card.state !== "done" || card.closureReason === "canceled") return { kind: "withdrawn" };
  let entities: readonly HumanFragment[] = [];
  try { const loaded = registry(); if (loaded.ok) entities = loaded.entities; } catch { /* no names */ }
  const personOf = (actor: string | null | undefined): string | null => {
    if (!actor) return null;
    const address = resolveRegisteredHumanAddress(actor, entities);
    return address ?? (queueRepo.isPersonAddress(actor) ? actor : null);
  };
  const nameOf = (address: string | null): string | null =>
    (address ? entities.find((entity) => entity.address === address)?.displayName?.trim() : undefined) || null;
  const questions = card.humanQuestions ?? [];
  const labelFor = (questionId: string | null, optionId: string | undefined, text: string): string => {
    const q = questionId ? questions.find((question) => question.id === questionId) : undefined;
    return (optionId ? q?.options.find((o) => o.id === optionId)?.label : undefined) ?? text;
  };
  // A relayed or journaled answer: its words, and the person it's attributed to (a seat standing in for a network answerer has none).
  // Each question's latest answer: a person's correction supersedes the relay or answer it corrects (CodeRabbit on #5601: a "Yes" relay
  // corrected to "No" still went to the network as "Yes").
  const journal = card.relayedAnswers;
  const entries = [...(journal?.directAnswers ?? []), ...(journal?.relays ?? []), ...(journal?.corrections ?? [])]
    .sort((x, y) => String(x.at ?? "").localeCompare(String(y.at ?? "")));
  const latest = new Map<string, (typeof entries)[number]>();
  for (const entry of entries) latest.set(entry.questionId ?? "", entry);
  const closing = queueRepo.closingTransition(card.qitemId, card.state);
  const linked = journal?.wholeReplyClose;
  const closingReply = linked ? journal?.directAnswers?.[linked.directAnswerIndex] : undefined;
  if (linked && closingReply && closingReply.questionId === null && closing?.closureReason === "relayed-answer"
    && closing.actorSession === closingReply.by
    && (closing.transitionId === linked.transitionId || closing.importedFrom?.transitionId === linked.transitionId)) {
    const corrected = new Map<string | null, NonNullable<typeof journal>["corrections"][number]>();
    for (const answer of journal!.corrections.slice(linked.correctionsAtClose)) corrected.set(answer.questionId, answer);
    const changes = [...corrected.values()];
    const people = [...new Set([closingReply, ...changes].map(a => personOf(a.by)).filter((p): p is string => !!p))];
    const corrections = changes.map(a => `Correction after closing${nameOf(personOf(a.by)) ? ` by ${nameOf(personOf(a.by))}` : ""}: ${labelFor(a.questionId, a.optionId, a.text)}`);
    return { kind: "answered", resolution: [closingReply.text, ...corrections].join("\n\n"), answeredBy: people.length === 1 ? nameOf(people[0]!) : null };
  }
  // A whole-ask close is journaled without a question id. Match the reply that produced the current close: resolution can
  // retain earlier closes after a reopen, so merely finding an old whole-reply header is insufficient. Reuse the writer's
  // journal rendering and require this close's complete suffix, before applying the per-question filter.
  const whole = latest.get("");
  const resolution = card.resolution ?? "";
  if (whole && journal && whole.kind !== "relayed-answer" && closing?.actorSession === whole.by && closing.closureReason === "relayed-answer") {
    const head = `Whole reply from ${whole.by}, closing the ask`;
    const tail = `${whole.text}\n\n${renderRelayedAnswers(journal, questions, card.humanAnswers ?? {})}`;
    for (let at = resolution.indexOf(head); at !== -1; at = resolution.indexOf(head, at + head.length)) {
      const newline = resolution.indexOf("\n", at);
      if (newline !== -1 && resolution.slice(newline + 1) === tail) {
        return { kind: "answered", resolution: whole.text, answeredBy: nameOf(personOf(whole.by)) };
      }
    }
  }
  const kept = questions.length ? questions.map((q) => latest.get(q.id)).filter((a): a is (typeof entries)[number] => !!a) : [...latest.values()];
  if (kept.length) {
    const people = [...new Set(kept.map((a) => personOf(a.by)).filter((p): p is string => !!p))];
    return { kind: "answered", resolution: kept.map((a) => labelFor(a.questionId, a.optionId, a.text).trim()).filter(Boolean).join("; "),
      answeredBy: people.length === 1 ? nameOf(people[0]!) : null };
  }
  // A person's own close: the person whose transition closed the card.
  const closer = closing?.actorSession ?? null;
  const closerPerson = personOf(closer);
  const chosen = (card.humanAnswers ?? {}) as Record<string, unknown>;
  const labels = questions.flatMap((q) => {
    const a = chosen[q.id];
    const option = typeof a === "string" ? q.options.find((o) => o.id === a) : undefined;
    return option ? [option.label] : a && typeof a === "object" && typeof (a as { text?: unknown }).text === "string" ? [(a as { text: string }).text] : [];
  });
  if (labels.length) return { kind: "answered", resolution: labels.join("; "), answeredBy: nameOf(closerPerson) };
  const words = typeof card.resolution === "string" ? card.resolution.trim() : "";
  if (words && closerPerson) return { kind: "answered", resolution: words, answeredBy: nameOf(closerPerson) };
  return { kind: "withdrawn" };
}
