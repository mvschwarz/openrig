// A person's Decide in Needs you becomes a decision record (every completed Decide), with one exception: a context repair card
// (item.contextRepair, Core's context-repair:<id> tag). Its Accept is an action with its own record and undo, not a team decision,
// and a saved Decision went to the team's agents, who acted on it again; Not now decides nothing either. So neither is saved.
// Called by Needs you's answer after Core recorded the answer and the item is closed. Only the person's own answer writes one: a delegated
// agent decision isn't the person's answer. Another machine's item isn't recorded yet: Core's `act`, which keeps a record
// from retention, needs the source row on this machine (a named v1 gap).
import { writeRecord, invalidateDecisions } from "./decisions.mjs";
import { askReach } from "./decision-area.mjs";
import { oneLine, proposalOf, reachScope, areaKey, WORDS_LIMIT } from "./decision-record.mjs";
// ONE title rule for the card's "Saves as" and the record (a pure module, importable from both sides).
import { savedTitle, subjectOf, decisionText } from "../../../web/places/needs/decision-title.mjs";

const DECISION_LINE = 600;
const cut = (/** @type {string} */ t, /** @type {number} */ n) => (t.length <= n ? t : `${t.slice(0, Math.max(0, n - 1)).replace(/\s+\S*$/, "") || t.slice(0, n - 1)}…`);

/** The Decision line for these answers (picks and earlier words, or a typed answer alone), within DECISION_LINE: picks are never cut;
 *  the words share what the picks leave. @param {Array<{ pick?: string, said?: string }>} parts @param {string} typed */
function fitDecision(parts, typed) {
  const full = decisionText(parts.map((x) => x.pick ?? x.said), typed);
  if (full.length <= DECISION_LINE) return full;
  if (!parts.length) return cut(full, DECISION_LINE);
  const one = parts.map((x) => ({ ...x, said: x.said === undefined ? undefined : decisionText([x.said]) }));
  const saidCount = one.filter((x) => x.said !== undefined).length;
  const room = DECISION_LINE - one.reduce((n, x) => n + (x.pick?.length ?? 0), 0) - 2 * (one.length - 1);
  const each = saidCount ? Math.floor(room / saidCount) : 0;
  return cut(decisionText(one.map((x) => x.pick ?? cut(/** @type {string} */ (x.said), each))), DECISION_LINE);
}

/** The person's words, one part a line, within the record's WORDS_LIMIT. Longer, the room is shared fairly: a part that fits its
 *  share stays whole, and only the longer parts are shortened, each marked with "…". Every word stays on the ask in Core (the record's
 *  source). @param {string[]} said */
function fitWords(said) {
  const all = said.join("\n");
  if (all.length <= WORDS_LIMIT) return all;
  let room = WORDS_LIMIT - (said.length - 1), left = said.length;
  const share = new Map();
  for (const i of said.map((_, i) => i).sort((a, b) => said[a].length - said[b].length)) {
    const each = Math.floor(room / left--);
    share.set(i, Math.min(said[i].length, each)); room -= share.get(i);
  }
  return said.map((s, i) => cut(s, /** @type {number} */ (share.get(i)))).join("\n");
}

/** The record for an answered item. `choices` {questionId: optionId} or `text` (a typed answer); `edit` the person's edits from the card
 *  ({ title?, kind?, reason? }). Returns writeRecord's answer, or { ok: false, why } without writing. */
/** A name kept within the record's 120 UTF-16 units: unchanged when it fits; else its whole leading characters up to 119 units, then "…". */
export function withinName(/** @type {string} */ n) {
  if (n.length <= 120) return n;
  let out = "";
  for (const ch of n) { if (out.length + ch.length > 119) break; out += ch; }
  return `${out}\u2026`;
}
export async function recordFromAnswer(daemon, { it, choices, text, textFor, edit, person, name, actor, now = Date.now() }) {
  if (!it?.id || it.ask?.intent === "update" || it.contextRepair) return { ok: false, why: "not a decision" };
  const qs = it.ask?.questions ?? [];
  // A multi-question ask answered over several requests records every answer, in question order: Core's recorded answers
  // (the item's ask.answers, read before this one) plus this request's choices for the questions still open. A question Core already
  // held an answer for wasn't sent again (needs.mjs), so a pick a tab still carries for it (another tab answered it since) never
  // replaces what Core holds.
  const picked = { ...(choices && typeof choices === "object" ? choices : {}), ...(it.ask?.answers && typeof it.ask.answers === "object" ? it.ask.answers : {}) };
  // A part answered in words (an earlier request's pick with words, kept by Core as a typed reply, "<label>: <words>") is recorded as
  // those words, at its question's place.
  const typed = typeof text === "string" ? text : "";
  // Words sent with picks answer the question they name (textFor), as Core holds them there ("<label>: <words>", or the words alone with
  // no pick for it), at that question's place, unless Core already held an answer for it.
  const wordsAt = typeof textFor === "string" && typeof text === "string" && text.trim() && !(it.ask?.answers && textFor in it.ask.answers) ? textFor : null;
  const parts = qs.map((q) => { const v = picked[q.id];
    if (q.id === wordsAt) { const label = typeof v === "string" ? q.options?.find((x) => x.id === v)?.label : null; return { said: label ? `${label}: ${typed.trim()}` : typed.trim() }; }
    if (typeof v === "string") { const label = q.options?.find((x) => x.id === v)?.label; return label ? { pick: label } : null; }
    return v && typeof v === "object" && typeof v.text === "string" && v.text.trim() ? { said: v.text.trim() } : null; })
    .filter((x) => x !== null);
  // Words for a question Core already held are those very words (the server sends none that differ), so they're in parts once.
  const scoped = typeof textFor === "string" && qs.some((q) => q.id === textFor);
  // Words alone that close the ask after earlier parts are the answer to the rest: a part of the line, after them.
  const sentPicks = choices && typeof choices === "object" && Object.keys(choices).length > 0;
  if (!scoped && !sentPicks && typed.trim() && parts.length) parts.push({ said: typed.trim() });
  const chosen = parts.map((x) => x.pick ?? x.said);
  const loose = scoped || (!sentPicks && parts.length) ? "" : typed;
  // The Decision line holds 600 characters. When the answer is longer, every pick stays whole and only the person's words are
  // shortened, marked with "…"; the record's words keep all of them up to its 4,000 (fitWords), and the ask keeps every one.
  const decision = fitDecision(parts, loose);
  if (!decision) return { ok: false, why: "no answer to record" };
  const said = [...parts.flatMap((x) => (x.said ? [x.said] : [])), ...(chosen.length && loose.trim() ? [loose.trim()] : [])];
  const words = fitWords(said.length ? said : decisionText(chosen, loose).length > DECISION_LINE ? [loose.trim()] : []);
  const prop = proposalOf(it.ask?.detail, it.body);
  // The card sends back the proposal as its title when the person didn't touch it, so an unchanged topic is completed too.
  const title = savedTitle({ proposal: prop, sent: edit?.title, decision, subject: subjectOf(it.title, it.ask?.questions?.[0]?.question) });
  // Standing only when the PERSON chose it (the asker proposes, the person confirms: no
  // Standing decision is saved unseen). The card always sends the kind it showed (the proposal's, prefilled); a caller that sends none gets a
  // one-time record, whatever the asker proposed.
  const asked = ["standing", "one-time"].includes(edit?.kind) ? edit.kind : "one-time";
  // A Standing decision applies to the whole mission unless the person picks otherwise (slice-only tagging made a
  // sibling slice's agent ask again); a one-time one keeps the ask's own tags. The ask's full area is kept so the reach can change later.
  // The asker: the row's sender when it's a seat (not a person's own @external address).
  const addr = typeof it.from?.address === "string" ? it.from.address : "";
  const asker = /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/.test(addr) && !addr.endsWith("@external") ? addr : undefined;
  // The area and its reaches come from askReach, the function Needs you's card reads them from (the names route), so the save never
  // keeps a reach the person wasn't shown: the ask's own project or mission (a kernel's asks carry a mission and no project), else the
  // asker's open work (decision-area.mjs), else none.
  const own = { project: it.project ?? undefined, mission: it.mission ?? undefined, slice: it.mission ? it.slice ?? undefined : undefined };
  const rf = await askReach(daemon, { ...own, asker }, now);
  const area = rf.area ?? own;
  // With no area, a Standing decision reaches the asker's whole rig; the card shows that and sends reach 'rig'. Without that
  // acknowledgement it's saved one-time. A reach the card didn't offer gets the card's default (the mission, else the project).
  // Standing only with the reach the card showed (it sends the level on its "Applies to" line, or 'rig'): a card that showed no line
  // sends none, and its Decide's own read may name an area the person never saw, so that's saved one-time (fail narrow). An asker whose
  // rows couldn't be read gives no reach at all, so the answer is one-time whatever the card sent.
  const kind = asked === "standing" && (rf.unread || !edit?.reach || (!rf.area && edit.reach !== "rig")) ? "one-time" : asked;
  const scope = reachScope(area, kind === "standing" ? (rf.reaches.includes(edit?.reach) ? edit.reach : rf.reach) : "slice");
  invalidateDecisions();   // the next read shows it (and again after the write)
  const written = await writeRecord(daemon, {
    title, decision, reason: oneLine(edit?.reason ?? "").slice(0, 600), kind,
    // Who decided, within the record's 120 (UTF-16 units, as decision-record.mjs counts): a long admitted email is shortened, never a reason
    // to lose the decision after Core has the answer. Whole characters only (a pair for an emoji is never split), then "…".
    "decided-by": withinName(String(name ?? "")), "decided-by-id": person.entityId, at: new Date(now).toISOString(), "asked-by": asker, source: it.id,
    project: scope.project, mission: scope.mission, slice: scope.slice, "asked-in": areaKey(area),
    rig: asker ? asker.split("@")[1] : undefined, words,
  }, actor);
  invalidateDecisions();
  return written;
}
