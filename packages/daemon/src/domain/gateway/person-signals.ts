// What a person did with the cards addressed to them, read from Core's own records: the queue rows (title, asker, tags, how each
// closed), the answers on them, and the person's mission-control acts, feedback included ("more like this", "fewer", Later, Declined,
// Already done). The distiller of their Needs you notes reads this to learn what to bring them. It carries titles and the person's own
// words (a typed answer, a reason, a note on a signal), never a card's body.

import type Database from "better-sqlite3";
import { ENTITY_ID_PATTERN } from "./human-registry.js";
import { FEEDBACK_SIGNALS, type FeedbackSignal } from "../mission-control/mission-control-action-log.js";

/** An open card nobody touched for this long reads as stale: a weak "didn't need this". */
export const STALE_AFTER_MS = 7 * 86_400_000;
const CARD_LIMIT = 500;
const WORDS_MAX = 600;
const OPEN_STATES = new Set(["pending", "in-progress", "blocked"]);

export interface PersonSignalCard {
  qitemId: string;
  title: string;
  asker: string;
  kind: "decision" | "update" | null;
  /** Its key:value tags (project, mission, workstream ...), the last value for a repeated key. */
  tags: Record<string, string>;
  createdAt: string;
  open: boolean;
  stale: boolean;
  /** How it closed, when it did: its state and closure (dismissed, no-follow-on ...), and whether the person closed it or someone else
   *  did (a teammate may settle another person's ask as themselves); null when the record doesn't say. */
  closed?: { state: string; as: string | null; at: string; by: "them" | "someone else" | null };
  /** What the person answered: the options they chose, and their own typed words. Only the person's: an answer someone else gave
   *  their card isn't here (see answeredBySomeoneElse). */
  answer?: { choices?: string[]; words?: string };
  /** Someone else answered this card, not the person: what they chose says nothing about what the person wants. */
  answeredBySomeoneElse?: true;
  /** Seconds from the card's creation to the person's first act on it. */
  answeredAfterSeconds?: number;
  /** The person's acts on it, oldest first (answer, dismiss, approve, deny ...), feedback apart. */
  acts: string[];
  signals: Array<{ signal: FeedbackSignal; words?: string; at: string }>;
}

export type PersonSignalsResult =
  | { ok: true; personId: string; address: string; since: string; readAt: string;
      /** Where this read's review ends: save a distill of it with this (--observed), and the next default read starts here. readAt,
       *  or when the read was cut at its limit (truncated), the arrival of the last card it holds (never before `since`): the cards past it
       *  come in the next read. */
      through: string;
      /** When the read was cut (truncated): the last card it holds. Cards that arrived at `through` are read in card order, so the next read
       *  from `through` with this as `after` goes on from that card, even inside a moment more than the limit's cards share. */
      throughAfter?: string; cards: PersonSignalCard[];
      counts: { cards: number; answered: number; open: number; stale: number } & Record<FeedbackSignal, number>; truncated: boolean }
  | { ok: false; code: "bad_id" | "bad_since"; error: string };

const parse = <T>(raw: unknown, fallback: T): T => {
  if (typeof raw !== "string" || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
};
const words = (s: unknown) => (typeof s === "string" && s.trim() ? s.trim().slice(0, WORDS_MAX) : undefined);

/** The person's signals on cards created since `since`, or that they acted on since then, or that went stale since then; newest first.
 *  Past the limit it holds those that arrived first (by the activity that brought each in), so `through` leaves none behind. Only cards someone brought them:
 *  never a row they sent themselves (a recovery notice about their own answer comes back from them), a stuck-sweep finding, or the update
 *  telling them their notes changed (person-notes), which would otherwise teach the next distill about the notes themselves. */
export function personSignals(db: Database.Database, personId: string, opts: { since: string; after?: string; now?: Date }): PersonSignalsResult {
  if (typeof personId !== "string" || !ENTITY_ID_PATTERN.test(personId)) return { ok: false, code: "bad_id", error: `"${personId}" isn't a person id` };
  if (!Number.isFinite(Date.parse(opts.since))) return { ok: false, code: "bad_since", error: `"${opts.since}" isn't a time` };
  const since = new Date(opts.since).toISOString();
  // A read that goes on from an earlier one cut at its limit: the cards that arrived at `since` up to and including that one were read.
  const after = typeof opts.after === "string" && opts.after ? opts.after : null;
  const now = opts.now ?? new Date();
  const address = `${personId}@external`;
  // An open card untouched since before `since` that went stale after it is news too (a weak "didn't need this"): its last touch (its last
  // change, or the person's last act on it) fell in the week before `since`, or later, and at least a week before now.
  const staleFrom = new Date(Date.parse(since) - STALE_AFTER_MS).toISOString(), staleTo = new Date(now.getTime() - STALE_AFTER_MS).toISOString();
  // Each card is placed by the activity that brought it in (arrival): the latest of its last change, the person's last act on it, and, for
  // an open card, the moment it went stale when that's passed. The read is sorted and cut by it, and `through` is the last held card's, so
  // `through` is never before `since` and the next read from it holds every card this one left out (a card created long ago and touched
  // now arrives now, not when it was created).
  const picked = db.prepare(`WITH touched AS (
      SELECT qitem_id, summary, source_session, human_intent, human_questions, human_answers, relayed_answers, tags, state, closure_reason, ts_created, ts_updated,
        MAX(COALESCE(ts_updated, ts_created), COALESCE((SELECT MAX(acted_at) FROM mission_control_actions m WHERE m.qitem_id = queue_items.qitem_id
          AND m.actor_session = ?), '')) AS touch
      FROM queue_items
      WHERE destination_session = ? AND source_session != ?
        AND (tags IS NULL OR (tags NOT LIKE '%"person-notes"%' AND tags NOT LIKE '%"stuck-sweep-finding"%' AND tags NOT LIKE '%"context-repair%'))
        AND (ts_created >= ? OR ts_updated >= ?
        OR qitem_id IN (SELECT qitem_id FROM mission_control_actions WHERE actor_session = ? AND acted_at >= ?)
        OR (state IN ('pending', 'in-progress', 'blocked') AND MAX(COALESCE(ts_updated, ts_created), COALESCE((SELECT MAX(acted_at)
          FROM mission_control_actions m2 WHERE m2.qitem_id = queue_items.qitem_id AND m2.actor_session = ?), '')) BETWEEN ? AND ?)))
    , arrived AS (SELECT *, MAX(touch, CASE WHEN state IN ('pending', 'in-progress', 'blocked')
        AND strftime('%Y-%m-%dT%H:%M:%fZ', touch, '+7 days') <= ? THEN strftime('%Y-%m-%dT%H:%M:%fZ', touch, '+7 days') ELSE '' END) AS arrival
      FROM touched)
    SELECT * FROM arrived WHERE ? IS NULL OR NOT (arrival = ? AND qitem_id <= ?)
    ORDER BY arrival ASC, qitem_id ASC LIMIT ?`).all(address, address, address, since, since, address, since, address, staleFrom, staleTo, now.toISOString(),
    after, since, after, CARD_LIMIT + 1) as Array<Record<string, string | null>>;
  const truncated = picked.length > CARD_LIMIT;
  const rows = picked.slice(0, CARD_LIMIT).reverse();
  const actsOf = db.prepare(`SELECT action_verb, acted_at, reason, annotation, audit_notes_json FROM mission_control_actions
    WHERE qitem_id = ? AND actor_session = ? ORDER BY acted_at, rowid`);
  // Who answered the card, from every record of an answer: Needs you's and the CLI's acts (answer, approve, deny), a Slack reply's
  // (resolve, on a card parked on a person), a Slack click's recorded answer (a human-answer-recorded transition, by the clicker), and an
  // answer's close (a human-decision-resolved transition, by whoever answered: a Slack reply to a pending card closes it so, with no act).
  // A teammate may answer another person's ask as themselves.
  const answerBy = db.prepare(`SELECT actor_session AS who FROM mission_control_actions WHERE qitem_id = ? AND action_verb IN ('answer', 'approve', 'deny', 'resolve')
    UNION SELECT actor_session AS who FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE 'human-answer-recorded:%'
    UNION SELECT actor_session AS who FROM queue_transitions WHERE qitem_id = ? AND owner_notification_kind = 'human-decision-resolved'`);
  const ANSWER_NOTE = "human-answer-recorded: ";
  // Who closed the card with typed words: a direct reply that closes an ask (closeDirectAsk) places its words under the first open question
  // with no record of that question, and closes the card as its writer (human-decision-resolved). Those words are the closer's, read by
  // the transition log's own order (its id), never by time: times are milliseconds, so a pick and a close can share one.
  const typedCloser = db.prepare(`SELECT actor_session AS who FROM queue_transitions WHERE qitem_id = ? AND owner_notification_kind = 'human-decision-resolved'
    ORDER BY transition_id DESC LIMIT 1`);
  const answerNotes = db.prepare(`SELECT actor_session AS who, transition_note AS note FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE 'human-answer-recorded:%'
    ORDER BY transition_id`);
  // The card's close: the transition that entered its current closed state, in the log's own order (its id; times can tie). A later
  // transition in that same state (a tag added to the closed card) isn't the close, and a reopen starts the run again.
  const transitionsOf = db.prepare(`SELECT ts, state, closure_target, actor_session FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id`);
  const CLOSED = new Set(["done", "failed", "handed-off", "denied", "canceled"]);
  const closingOf = (id: string) => {
    let entry: { ts: string; state: string; closure_target: string | null; actor_session: string | null } | undefined, was: string | null = null;
    for (const t of transitionsOf.all(id) as Array<{ ts: string; state: string; closure_target: string | null; actor_session: string | null }>) {
      if (!CLOSED.has(t.state)) entry = undefined;
      else if (t.state !== was) entry = t;
      was = t.state;
    }
    return entry;
  };
  const firstByPerson = db.prepare("SELECT MIN(ts) AS ts FROM queue_transitions WHERE qitem_id = ? AND actor_session = ? AND transition_note != 'created'");

  const cards: PersonSignalCard[] = rows.map((r) => {
    const id = String(r.qitem_id);
    const tags: Record<string, string> = {};
    for (const t of parse<unknown[]>(r.tags, [])) {
      if (typeof t !== "string") continue;
      const i = t.indexOf(":");
      if (i > 0 && i < t.length - 1) tags[t.slice(0, i)] = t.slice(i + 1);
    }
    const acts = actsOf.all(id, address) as Array<{ action_verb: string; acted_at: string; reason: string | null; annotation: string | null; audit_notes_json: string | null }>;
    const signals: PersonSignalCard["signals"] = [];
    const did: string[] = [];
    for (const a of acts) {
      if (a.action_verb !== "feedback") { did.push(a.action_verb); continue; }
      const signal = parse<{ signal?: unknown }>(a.audit_notes_json, {}).signal;
      if (!(FEEDBACK_SIGNALS as readonly unknown[]).includes(signal)) continue;
      const w = words(a.annotation);
      signals.push({ signal: signal as FeedbackSignal, ...(w ? { words: w } : {}), at: a.acted_at });
    }
    // The answer: chosen options by their labels, and typed words, from the answers kept on the row.
    const questions = parse<Array<{ id?: string; options?: Array<{ id?: string; label?: string }> }>>(r.human_questions, []);
    const answers = parse<Record<string, unknown>>(r.human_answers, {});
    const choices: string[] = [];
    let typed: string | undefined;
    // Each question's answer is its answerer's: a recorded answer names who gave it (human-answer-recorded), and one someone else gave
    // isn't the person's, even when they answered another question on the card.
    const answeredBy = new Map<string, string>();
    for (const t of answerNotes.all(id) as Array<{ who: string | null; note: string }>) {
      const q = parse<{ questionId?: unknown }>(t.note.slice(ANSWER_NOTE.length), {})?.questionId;
      if (typeof q === "string" && typeof t.who === "string") answeredBy.set(q, t.who);
    }
    const closer = (typedCloser.get(id) as { who: string | null } | undefined)?.who ?? null;
    for (const [qid, v] of Object.entries(answers ?? {})) {
      if (answeredBy.has(qid) && answeredBy.get(qid) !== address) continue;
      // Typed words no record ties to their question are the closer's (no close recorded: an old card, still the person's).
      if (!answeredBy.has(qid) && v && typeof v === "object" && closer && closer !== address) continue;
      if (typeof v === "string") {
        const label = questions.find((q) => q.id === qid)?.options?.find((o) => o.id === v)?.label;
        choices.push(label ?? v);
      } else if (v && typeof v === "object" && (v as { kind?: unknown }).kind === "typed-reply") {
        typed = words((v as { text?: unknown }).text) ?? typed;
      }
    }
    // An ask with no questions keeps no structured answer: the person's words are on their answer itself.
    const answering = acts.filter((a) => a.action_verb === "answer" || a.action_verb === "approve" || a.action_verb === "deny" || a.action_verb === "resolve");
    if (!choices.length && !typed && !questions.length) {
      // Core's own reason for a question's answer is "answered <question id>"; with no questions there's none, so the words are theirs.
      const generated = new Set(questions.map((q) => `answered ${q.id}`));
      const said = [...answering].reverse().map((a) => a.reason).find((t) => typeof t === "string" && t.trim() && !generated.has(t.trim()));
      typed = words(said);
    }
    // Who answered, from every record of it: the acts (Studio, the CLI, a Slack reply bound to its sender) and the answer journal, where a
    // relayed answer (an agent passing on what someone said in Slack) and a direct answer name who gave it. The answer is the person's
    // when a record says they gave it; one only someone else gave is set apart. With no record of who answered at all (a card from
    // before answers were recorded), it stays the person's.
    const journal = parse<{ relays?: Array<{ by?: unknown; at?: unknown; questionId?: unknown; optionId?: unknown; text?: unknown }>;
      directAnswers?: Array<{ by?: unknown; at?: unknown; questionId?: unknown; text?: unknown }>; corrections?: Array<{ by?: unknown; at?: unknown; questionId?: unknown; optionId?: unknown; text?: unknown }> }>(r.relayed_answers, {});
    const said = [...(journal?.relays ?? []), ...(journal?.directAnswers ?? []), ...(journal?.corrections ?? [])].filter((e) => typeof e?.by === "string");
    const recorded = (answerBy.all(id, id, id) as Array<{ who: string | null }>).map((x) => x.who).filter((w): w is string => typeof w === "string");
    const saidByThem = said.some((e) => e.by === address) || recorded.includes(address);
    const saidByOther = said.some((e) => e.by !== address) || recorded.some((w) => w !== address);
    // A relayed answer the person gave: its choice and words are theirs too (a relay keeps its answer in the journal, not on the row). A
    // direct correction to a relay replaces it (the relay stays in the journal's history): the latest one for that question is the answer.
    const corrected = new Map<unknown, NonNullable<typeof journal.corrections>[number]>();
    for (const c of journal?.corrections ?? []) corrected.set(c?.questionId ?? null, c);
    // When the question's words came from the journal (a relay, or a correction to one), when they were given: a whole-card reply orders
    // against it below. Words from the row alone carry no time.
    let typedAt: string | undefined;
    for (const relay of journal?.relays ?? []) {
      const e = corrected.get(relay?.questionId ?? null) ?? relay;
      if (e?.by !== address) continue;
      const label = typeof e.optionId === "string" ? questions.find((q) => q.id === e.questionId)?.options?.find((o) => o.id === e.optionId)?.label ?? e.optionId : undefined;
      if (label && !choices.includes(label)) choices.push(label);
      else if (!label && words(e.text)) { typed = words(e.text); typedAt = typeof e.at === "string" ? e.at : undefined; }
    }
    // A whole-card reply (Send and close on a card with a relay) is kept in the journal with no question, never on the row: the person's
    // own is their words too, the latest in the journal's order. A question's words can still be corrected after the card closed, so both
    // are read, each as a bounded excerpt: the whole-card words first unless they came strictly later than the question's journal words.
    // The later of the two (on a tie, the question's) keeps its whole excerpt; the earlier one gets only the room left in the word bound,
    // shortened with an ellipsis, so it never pushes the current words out.
    let whole: { text: string; at?: string } | undefined;
    for (const d of journal?.directAnswers ?? []) {
      const text = d?.by === address && (d.questionId ?? null) === null ? words(d.text) : undefined;
      if (text) whole = { text, ...(typeof d.at === "string" ? { at: d.at } : {}) };
    }
    if (whole && typed && whole.text !== typed) {
      const after = typedAt === undefined || (whole.at !== undefined && Date.parse(whole.at) > Date.parse(typedAt));
      const [earlier, later] = after ? [typed, whole.text] : [whole.text, typed];
      const room = WORDS_MAX - later.length - 1;
      const head = earlier.length <= room ? earlier : room > 1 ? `${earlier.slice(0, room - 1).trimEnd()}…` : "";
      typed = head ? `${head}\n${later}` : later;
    } else if (whole) typed = whole.text;
    const byOther = !answering.length && !saidByThem && saidByOther;
    const answer = !byOther && (choices.length || typed) ? { ...(choices.length ? { choices } : {}), ...(typed ? { words: typed } : {}) } : undefined;
    const state = String(r.state);
    const open = OPEN_STATES.has(state);
    const created = String(r.ts_created);
    // The last touch: the row's last change, or the person's last act on it (feedback changes no row).
    const lastTouch = Math.max(...[String(r.ts_updated ?? created), ...acts.map((a) => a.acted_at)].map((t) => Date.parse(t)).filter(Number.isFinite));
    const closing = open ? undefined : closingOf(id);
    const closedBy = closing?.actor_session ? (closing.actor_session === address ? "them" as const : "someone else" as const) : null;
    const firstAct = [acts.find((a) => a.action_verb !== "feedback")?.acted_at, (firstByPerson.get(id, address) as { ts: string | null } | undefined)?.ts]
      .filter((t): t is string => typeof t === "string").sort()[0];
    return {
      qitemId: id, title: String(r.summary ?? ""), asker: String(r.source_session ?? ""),
      kind: r.human_intent === "decision" || r.human_intent === "update" ? r.human_intent : null,
      tags, createdAt: created, open,
      stale: open && Number.isFinite(lastTouch) && now.getTime() - lastTouch >= STALE_AFTER_MS,
      ...(open ? {} : { closed: { state, as: closing?.closure_target ?? r.closure_reason ?? null, at: closing?.ts ?? String(r.ts_updated ?? created), by: closedBy } }),
      ...(answer ? { answer } : {}),
      ...(byOther ? { answeredBySomeoneElse: true as const } : {}),
      ...(firstAct ? { answeredAfterSeconds: Math.max(0, Math.round((Date.parse(firstAct) - Date.parse(created)) / 1000)) } : {}),
      acts: did, signals,
    };
  });

  const counts = { cards: cards.length, answered: cards.filter((c) => c.answer).length, open: cards.filter((c) => c.open).length,
    stale: cards.filter((c) => c.stale).length } as { cards: number; answered: number; open: number; stale: number } & Record<FeedbackSignal, number>;
  for (const s of FEEDBACK_SIGNALS) counts[s] = cards.reduce((n, c) => n + c.signals.filter((x) => x.signal === s).length, 0);
  const readAt = now.toISOString();
  return { ok: true, personId, address, since, readAt, through: truncated && rows[0] ? String(rows[0].arrival) : readAt,
    ...(truncated && rows[0] ? { throughAfter: String(rows[0].qitem_id) } : {}), cards, counts, truncated };
}
