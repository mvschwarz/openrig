// A person's Decide in Needs you becomes a decision record (every completed Decide).
// Called by Needs you's answer after Core recorded the answer and the item is closed. Only the person's own answer writes one: a delegated
// agent decision isn't the person's answer. Another machine's item isn't recorded yet: Core's `act`, which keeps a record
// from retention, needs the source row on this machine (a named v1 gap).
import { writeRecord, invalidateDecisions } from "./decisions.mjs";
import { askerArea } from "./decision-area.mjs";
import { oneLine, proposalOf, REACH, reachScope, areaKey } from "./decision-record.mjs";
// ONE title rule for the card's "Saves as" and the record (a pure module, importable from both sides).
import { savedTitle, subjectOf, decisionText } from "../../../web/places/needs/decision-title.mjs";

/** The record for an answered item. `choices` {questionId: optionId} or `text` (a typed answer); `edit` the person's edits from the card
 *  ({ title?, kind?, reason? }). Returns writeRecord's answer, or { ok: false, why } without writing. */
export async function recordFromAnswer(daemon, { it, choices, text, edit, person, name, actor, now = Date.now() }) {
  if (!it?.id || it.ask?.intent === "update") return { ok: false, why: "not a decision" };
  const qs = it.ask?.questions ?? [];
  // A multi-question ask answered over several requests records every answer, in question order: Core's recorded answers
  // (the item's ask.answers, read before this one) plus this request's choices.
  const picked = { ...(it.ask?.answers && typeof it.ask.answers === "object" ? it.ask.answers : {}), ...(choices && typeof choices === "object" ? choices : {}) };
  // A part answered in words (an earlier request's pick with words, kept by Core as a typed reply, "<label>: <words>") is recorded as
  // those words, at its question's place; this request's own pick for a question wins.
  const sentNow = choices && typeof choices === "object" ? choices : {};
  const chosen = qs.map((q) => { const v = picked[q.id];
    if (typeof v === "string") return q.options?.find((x) => x.id === v)?.label;
    return !(q.id in sentNow) && v && typeof v === "object" && typeof v.text === "string" && v.text.trim() ? v.text.trim() : undefined; }).filter(Boolean);
  const decision = decisionText(chosen, typeof text === "string" ? text : "");
  if (!decision) return { ok: false, why: "no answer to record" };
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
  // An ask with no work tags of its own was asked from the asker's open work (decision-area.mjs), as the card showed it.
  const own = { project: it.project ?? undefined, mission: it.mission ?? undefined, slice: it.mission ? it.slice ?? undefined : undefined };
  const area = own.project || !asker ? own : (await askerArea(daemon, asker, now)) ?? own;
  // Never save a reach the person wasn't shown. With no work area (no project), a Standing decision reaches the asker's whole
  // rig; the card shows that and sends reach 'rig'. Without that acknowledgement it's saved one-time.
  const kind = asked === "standing" && !area.project && edit?.reach !== "rig" ? "one-time" : asked;
  const scope = reachScope(area, kind === "standing" ? (REACH.includes(edit?.reach) ? edit.reach : "mission") : "slice");
  invalidateDecisions();   // the next read shows it (and again after the write)
  const written = await writeRecord(daemon, {
    title, decision: decision.slice(0, 600), reason: oneLine(edit?.reason ?? "").slice(0, 600), kind,
    "decided-by": name, "decided-by-id": person.entityId, at: new Date(now).toISOString(), "asked-by": asker, source: it.id,
    project: scope.project, mission: scope.mission, slice: scope.slice, "asked-in": areaKey(area),
    rig: asker ? asker.split("@")[1] : undefined, words: chosen.length ? (typeof text === "string" ? text : "") : "",
  }, actor);
  invalidateDecisions();
  return written;
}
