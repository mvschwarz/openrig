// A person's reply from their urgent text route (SMS): which question it answers, or where its words land.
//
// A plain phone conversation carries no reply reference. The text bridge posts who sent it (the person's alias) and a
// stable event id; this decides the rest:
//   - exact: the message LEADS with one of this person's reply codes on this route (or the bridge names the text it
//     replies to), and names no other code of theirs. It then answers that text's question through the existing relay
//     flow, with the revision frozen when that text went out, so a changed question isn't answered;
//   - stale exact: the code is theirs but its question has moved on. The words land on the asking seat, saying so;
//   - anything else (no code, an unknown or someone else's code, several codes): the words land as correspondence and
//     answer nothing. With exactly one open ask texted to them on this route, they go to that ask's seat; otherwise to
//     the route's reader. The agent there decides what they mean (rig queue relay-answer, or an ask back).
// Nothing a text says is ever dropped, guessed onto the newest question, or settles more than one ask.

import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { formatHumanAnswers, humanAnswerText } from "@openrig/work-rules/human-questions";
import type { QueueItem, QueueRepository } from "../queue-repository.js";
import { resolveDefaultReceiver } from "../default-receiver.js";
import { resolveRegisteredHumanAddress, type HumanFragment } from "./human-registry.js";
import { effectiveInboundDestination, loadConfig } from "./slack/config.js";
import { readTextRoutesFile } from "./text-routes.js";
import { leadingReplyCode, replyCodeTokens, stripLeadingReplyCode, TEXT_PROVENANCE, TextRouteStore, type ReplyCodeRecord } from "./text-route-store.js";

export { TEXT_PROVENANCE };

export interface TextReplyCandidate { code: string; qitemId: string; asker: string; summary: string; state: string }

export type TextReplyCorrelation =
  /** The reply to the test text's code verified the route. `words`: it said more than a plain OK, so those words land too
   *  ("A2 ok, don't text after 9pm"), with `why` and the open asks, as words that answer nothing. */
  | { kind: "verified"; words: null }
  | { kind: "verified"; words: string; why: string; candidates: TextReplyCandidate[] }
  | { kind: "exact"; record: ReplyCodeRecord; replyRef: string }
  | { kind: "stale-exact"; record: ReplyCodeRecord; why: string }
  | { kind: "uncorrelated"; why: string; candidates: TextReplyCandidate[] };

/** Whether this relay connector is a text route's: a reply without a reply reference is accepted only there. It is when
 *  a person's route in the file names it, or when texts through it already carried reply codes (`db`): a person whose
 *  route was removed, or whose route file no longer reads, can still reply to the texts they were sent. Codes are per
 *  person, so such a reply can only answer, or land as, that person's own. */
export function connectorHasTextRoute(home: string, connectorRef: string, db?: Database.Database): boolean {
  const routes = readTextRoutesFile(home);
  if (routes.ok && Object.values(routes.file.routes).some((route) => route.connectorRef === connectorRef)) return true;
  return db !== undefined && new TextRouteStore(db).connectorCarriedCodes(connectorRef);
}

/** A reply to the test text that says nothing but its code and a plain confirmation ("A2", "A2 OK", "a2 yes!"). */
const PLAIN_CONFIRMATION = /^(?:ok(?:ay)?|k|yes|y|confirm(?:ed)?)?[\s.!]*$/i;

type Repo = Pick<QueueRepository, "getById">;

/** The seat that asked: a row addressed to a person was sent by its asker; an ask its asker parked on the person is
 *  still owned by the asker. The same rule as the Slack thread's agent side (slack/queue-access.ts). */
export function askingSeat(row: Pick<QueueItem, "sourceSession" | "destinationSession">, entities: readonly HumanFragment[]): string {
  return resolveRegisteredHumanAddress(row.destinationSession, entities) !== null ? row.sourceSession : row.destinationSession;
}

/** The open asks texted to this person on this route, newest first, one entry per ask (its newest code). */
export function textReplyCandidates(store: TextRouteStore, repo: Repo, entityId: string, connectorRef: string,
  entities: readonly HumanFragment[]): TextReplyCandidate[] {
  const seen = new Set<string>();
  const out: TextReplyCandidate[] = [];
  for (const record of store.askCodes(entityId, connectorRef)) {
    if (!record.qitemId || seen.has(record.qitemId)) continue;
    seen.add(record.qitemId);
    const row = repo.getById(record.qitemId);
    if (!row || (row.state !== "pending" && row.state !== "blocked")) continue;
    out.push({ code: record.code, qitemId: row.qitemId, asker: askingSeat(row, entities), summary: String(row.summary ?? "").replace(/\s+/g, " ").trim(), state: row.state });
  }
  return out;
}

export function correlateTextReply(input: {
  db: Database.Database; repo: Repo; entityId: string; connectorRef: string; text: string; inReplyTo?: { deliveryId: string } | null;
  entities: readonly HumanFragment[];
}): TextReplyCorrelation {
  const store = new TextRouteStore(input.db);
  const mine = (record: ReplyCodeRecord | null): ReplyCodeRecord | null =>
    record && record.entityId === input.entityId && record.connectorRef === input.connectorRef ? record : null;
  const candidates = () => textReplyCandidates(store, input.repo, input.entityId, input.connectorRef, input.entities);
  const known = replyCodeTokens(input.text).filter((token) => mine(store.findByCode(input.entityId, token)));

  let record = input.inReplyTo ? mine(store.findByDeliveryId(input.inReplyTo.deliveryId)) : null;
  if (!record) {
    const code = leadingReplyCode(input.text);
    if (!code) return { kind: "uncorrelated", why: known.length > 1 ? `it names more than one reply code (${known.join(", ")})` : "it doesn't start with a reply code", candidates: candidates() };
    record = mine(store.findByCode(input.entityId, code));
    if (!record) return { kind: "uncorrelated", why: `it starts with ${code}, which isn't a reply code sent to them on this route`, candidates: candidates() };
  }
  if (known.some((code) => code !== record!.code)) {
    return { kind: "uncorrelated", why: `it names more than one reply code (${known.join(", ")})`, candidates: candidates() };
  }
  if (record.purpose === "verify") {
    store.recordVerified(input.entityId, input.connectorRef);
    // Led by the code, the rest is what they added ("A2" alone is kept whole by the strip); named by inReplyTo, all of it.
    const led = leadingReplyCode(input.text) === record.code;
    const rest = led ? stripLeadingReplyCode(input.text, record.code) : input.text;
    if ((led && rest === input.text) || PLAIN_CONFIRMATION.test(rest.trim())) return { kind: "verified", words: null };
    return { kind: "verified", words: input.text, why: `it confirmed the text route with ${record.code} and said more`, candidates: candidates() };
  }
  if (!record.replyRef) return { kind: "stale-exact", record, why: `${record.code} went out when its question wasn't open for an answer` };
  return { kind: "exact", record, replyRef: record.replyRef };
}

/** The deterministic row for a text event's words, so a replay of the same event finds the same row. */
export function textInboundQitemId(connectorRef: string, eventId: string): string {
  return `qitem-text-inbound-${createHash("sha256").update(`${connectorRef}\n${eventId}`).digest("hex").slice(0, 20)}`;
}

export interface LandTextWordsInput {
  repo: Pick<QueueRepository, "getById" | "create" | "db">;
  home: string;
  connectorRef: string;
  eventId: string;
  entityId: string;
  /** The person's address, `<id>@external`. */
  actorSession: string;
  /** The registered people, to tell which side of an ask is its asker. */
  entities: readonly HumanFragment[];
  senderHandle: string;
  text: string;
  sentAt?: string | null;
  receivedAt: string;
  why: string;
  /** stale: the code named this ask, whose question has moved on. uncorrelated: no exact question. */
  stale?: { qitemId: string; code: string };
  candidates?: TextReplyCandidate[];
}

/** Land a text's words as a row that answers nothing, and say why. */
export async function landTextWords(input: LandTextWordsInput): Promise<{ qitemId: string; destination: string }> {
  const qitemId = textInboundQitemId(input.connectorRef, input.eventId);
  const lines = [`Text from ${input.actorSession} (${input.senderHandle}, text route ${input.connectorRef}), received ${input.receivedAt}${input.sentAt ? `, sent ${input.sentAt}` : ""}:`, "", input.text, ""];
  let destination: string;
  let tags: string[];
  let inboundReplyTo: string | null = null;
  if (input.stale) {
    const ask = input.repo.getById(input.stale.qitemId);
    destination = ask ? askingSeat(ask, input.entities) : readerDestination(input.repo.db, input.home);
    lines.push(`This answered nothing: ${input.why}. It named ${input.stale.code}, for ${input.stale.qitemId}${ask ? ` (now ${ask.state})` : ""}; whatever is on record there stands (rig queue show ${input.stale.qitemId}).`);
    if (ask) lines.push(...staleAskFacts(input, ask));
    tags = ["text-reply", "text-reply-stale", `reply-to:${input.stale.qitemId}`];
    // Only a settled ask is linked by reply_to. An ask still open (re-parked or revised, with a newer code) would have its
    // revision changed, and the person's next exact reply would be stale (trap T4); the tag above still links it.
    if (ask && !OPEN_STATES.has(ask.state)) inboundReplyTo = ask.qitemId;
  } else {
    const candidates = input.candidates ?? [];
    destination = candidates.length === 1 ? candidates[0]!.asker : readerDestination(input.repo.db, input.home);
    lines.push(`This answered nothing: ${input.why}. Decide what they mean: record it as their answer with rig queue relay-answer <qitemId> --attributed-to ${input.entityId} --channel text --text "<their words>", or ask them back.`);
    if (candidates.length > 0) {
      lines.push("", "Open asks texted to them on this route:");
      for (const c of candidates) lines.push(`- ${c.code}: ${c.qitemId} from ${c.asker} (${c.state}): ${c.summary}`);
    } else {
      lines.push("", "No open ask was texted to them on this route.");
    }
    // Never reply_to an open ask: that would change its revision and stale the person's next exact reply.
    tags = ["text-reply", "text-reply-uncertain", ...(candidates.length === 1 ? [`reply-to:${candidates[0]!.qitemId}`] : [])];
  }
  await input.repo.create({
    qitemId,
    sourceSession: input.actorSession,
    destinationSession: destination,
    body: lines.join("\n"),
    summary: `Text from ${input.entityId} that answered nothing`,
    priority: "routine",
    tags,
    inboundReplyTo,
    gatewayInbound: true,
    identityProvenance: TEXT_PROVENANCE,
    identityPrincipal: input.entityId,
  } as Parameters<QueueRepository["create"]>[0]);
  return { qitemId, destination };
}

/** What the asking agent needs to judge stale words: what the ask holds now, who settled it, whether these words say the
 *  same, and the code that answers it now if it was texted again. */
function staleAskFacts(input: LandTextWordsInput, ask: QueueItem): string[] {
  const out: string[] = [""];
  const recorded: string[] = ask.humanQuestions && ask.humanAnswers ? formatHumanAnswers(ask.humanQuestions, ask.humanAnswers) : [];
  // A person's answer to an ask is also its own row replying to it (QueueRepository.createHumanAnswer), from whoever gave it.
  let answerRows: Array<{ source_session: string; body: string }> = [];
  try {
    answerRows = input.repo.db.prepare(`SELECT source_session, body FROM queue_items WHERE reply_to = ?
      AND (EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = 'human-answer')
        OR (qitem_id LIKE 'qitem-slack-inbound-%' AND COALESCE(summary, '') NOT LIKE '[Recovered after gap] %'))
      ORDER BY ts_created, rowid`).all(ask.qitemId) as Array<{ source_session: string; body: string }>;
  } catch { answerRows = []; }
  const answerTexts = answerRows.map((row) => humanAnswerText(row.body ?? ""));
  recorded.push(...answerRows.map((row, i) => `${row.source_session} answered: ${answerTexts[i]}`));
  if (ask.resolution) recorded.push(`Resolution: ${ask.resolution}`);
  if (recorded.length > 0) {
    out.push("On record:", ...recorded.map((line) => `- ${line}`));
    const typed = Object.values(ask.humanAnswers ?? {}).flatMap((a) => (typeof a === "string" ? [] : [a.text]));
    const said = sameWords(stripLeadingReplyCode(input.text, input.stale!.code));
    const matches = [...typed, ...answerTexts, ask.resolution ?? ""].some((text) => text && sameWords(text) === said);
    out.push(matches ? "These words match what's on record." : "These words differ from what's on record.");
  } else {
    out.push("No answer is on record there.");
  }
  if (!OPEN_STATES.has(ask.state)) {
    const settled = input.repo.db.prepare("SELECT actor_session, ts FROM queue_transitions WHERE qitem_id = ? AND state = ? ORDER BY transition_id ASC LIMIT 1")
      .get(ask.qitemId, ask.state) as { actor_session: string | null; ts: string } | undefined;
    if (settled) out.push(`It became ${ask.state}${settled.actor_session ? ` by ${settled.actor_session}` : ""} at ${settled.ts}.`);
  } else {
    const current = new TextRouteStore(input.repo.db).askCodes(input.entityId, input.connectorRef).find((r) => r.qitemId === ask.qitemId);
    if (current && current.code !== input.stale!.code) out.push(`It was texted to them again as ${current.code}: a reply that leads with ${current.code} answers it now.`);
  }
  return out;
}

const sameWords = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
const OPEN_STATES: ReadonlySet<string> = new Set(["pending", "blocked", "in-progress"]);

/** Where words with no single candidate go: the configured inbound seat, else the receiving agent, as for a person's
 *  top-level Slack message. */
function readerDestination(db: Database.Database, home: string): string {
  let receiver: string | null = null;
  try { receiver = resolveDefaultReceiver(db).session; } catch { receiver = null; }
  return effectiveInboundDestination(loadConfig(home), receiver).destination;
}
