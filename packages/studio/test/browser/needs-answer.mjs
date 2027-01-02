// Needs you's Decide card as a person meets it.
//   1. An answer in your own words survives closing and reopening the card, and leaving Needs you and coming back (a reply draft does).
//   2. The card you just decided reads as sentences: "Green. Answered as you.", never "Green. as you." or "Green. you.".
//   3. A on an open card holds its answer: "Answering in 5 s · Undo", Undo focused, counting down; opening another card keeps the hold;
//      Undo sends nothing; left alone, it answers once.
//   4. A refused answer leaves keyboard focus on the choice that was pressed, or where the person has moved on to meanwhile.
import needs, { answerTiming } from "/web/places/needs/index.mjs";

const fx = await (await fetch("./needs-fixtures.json")).json();
const clone = (x) => JSON.parse(JSON.stringify(x));
const data = clone(fx.seatListed);
data.canAnswer = true;
for (const it of data.items) {
  it.revision = it.revision ?? "rev-1";
  it.ask = { ...(it.ask ?? {}), intent: "decision", questions: [{ id: "q1", question: "Which colour?", options: [{ id: "g", label: "Green" }, { id: "b", label: "Blue" }] }] };
}
data.items[1].title = "Pick the second colour";   // its own title: the fixture's first two read the same
// The fourth: a decision with a recommended answer, for A (3).
Object.assign(data.items[3], { title: "Pick the third colour", parked: false, inTerminal: false, readOnly: false,
  ask: { intent: "decision", questions: [{ id: "q1", question: "Which colour?", options: [{ id: "g", label: "Green", recommended: true }, { id: "b", label: "Blue" }] }] } });
const ID4 = data.items[3].id;
let answers = 0;
const ID = data.items[0].id, ID2 = data.items[1].id;
const byId = (id) => data.items.find((x) => x.id === id);
let down = false;   // the host is unreachable
let refuse = false;   // the server refuses the answer
let recordedBy = { kind: "you", address: "owner@external" }, provenance = null;
const store = new Map();
const ctx = {
  workspace: "harness", lead: null,
  href: (r) => `#${encodeURIComponent(JSON.stringify(r))}`, go: () => { setTimeout(() => open(current), 0); }, badge: () => {}, refreshSidebar: async () => {},   // go: the router re-enters the route, as the app does
  store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
  api: async (path, opts = {}) => {
    if (path.startsWith("/api/places/needs/items")) return down ? { ok: false, why: "The daemon can't be reached." } : clone(data);
    if (path.startsWith("/api/places/needs/answer")) {
      answers++;
      if (refuse) { await wait(60); return { ok: false, status: 403, outcome: "refused", why: "Not yours to answer." }; }
      const it = byId(opts.body?.id) ?? data.items[0];
      const done = { ...clone(it), open: false, ask: { ...clone(it.ask), recorded: { by: recordedBy, at: "2026-11-22T03:00:00Z", provenance, choices: opts.body?.choices ?? null, text: opts.body?.text ?? null } } };
      return { ok: true, outcome: "recorded", item: done, sentTo: "builder1@team" };
    }
    if (path.startsWith("/api/places/decisions/names")) return { ok: true, names: { mission: "Launch", project: "Atlas" }, reaches: ["mission", "project"] };
    return { ok: true, items: [] };
  },
};
let ctrl = null;
const host = () => document.getElementById("host");
let current = "";
let CTX = null;   // set below; a fresh ctx is a fresh page (the place memoizes its first read per ctx)
const open = async (o = ID) => { current = o; ctrl?.abort(); ctrl = new AbortController(); await needs.main(host(), { layer: "current", stream: "all", open: o }, CTX ?? ctx, ctrl.signal); };
const leave = () => { ctrl?.abort(); host().replaceChildren(); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const own = () => host().querySelector(`textarea[data-own="${ID}"]`);
const head = () => host().querySelector(`[data-open="${ID}"]`);
const type = (ta, text) => { ta.focus(); ta.value = text; ta.dispatchEvent(new Event("input", { bubbles: true })); };

window.harness = { open, leave };
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  await open();
  check("the Decide card offers an answer in your own words", !!own(), host().textContent.slice(0, 120));
  if (own()) {
    type(own(), "Green, but only on weekdays");
    head().click(); await wait(300);   // close the card
    head().click(); await wait(300);   // and open it again
    check("an own-words answer survives closing and reopening the card", own()?.value === "Green, but only on weekdays", own()?.value ?? "no box");
    type(own(), "Green, but only on weekdays");
    leave(); await open(); await wait(200);
    check("an own-words answer survives leaving Needs you and coming back", own()?.value === "Green, but only on weekdays", own()?.value ?? "no box");
  }
  // Answer with an option (one press), then read the card you just decided (it stays at the top of this view for the session).
  const decide = async (id, o) => {
    leave(); await open(id);
    const box = host().querySelector(`textarea[data-own="${id}"]`); if (box) type(box, "");
    host().querySelector(`[data-press="${id}"][data-o="${o}"]`)?.click();   // one question: one press answers, after its hold
    for (let n = 0; n < 40; n++) { const c = [...host().querySelectorAll(".ask-card")].find((x) => /Answered/.test(x.textContent) && /just now/.test(x.textContent) && x.querySelector("b")?.textContent === (byId(id).title ?? "(no summary)")); if (c) return c.querySelector(".hd > div > .sub")?.textContent ?? ""; await wait(100); }
    return null;
  };
  // A short hold here, so the walk stays quick.
  const wasHold = answerTiming.undoMs; answerTiming.undoMs = 400;
  const line = await decide(ID, "g");
  check("deciding shows the decided card", line !== null, host().textContent.slice(0, 200));
  check("the decided card names you, in a sentence (\"Green. Answered as you.\")", /Green\. Answered as you\./.test(line ?? ""), line);
  check("no sentence starts in lower case", !/\. [a-z]/.test(line ?? ""), line);
  provenance = "principal:v1";   // Core stamped the answer's principal: a proven answer
  const line2 = await decide(ID2, "b");
  check("a proven answer reads \"Blue. Answered by you.\"", /Blue\. Answered by you\./.test(line2 ?? ""), line2);
  answerTiming.undoMs = wasHold;
  // When the host drops just as Needs you opens: the first read fails; when the host is back, the list arrives on its own.
  leave(); down = true; CTX = { ...ctx }; await open("");
  check("a failed first read says so", host().querySelectorAll(".ask-card").length === 0, host().textContent.slice(0, 120));
  down = false;
  for (let n = 0; n < 30 && !host().querySelectorAll(".ask-card").length; n++) await wait(500);
  check("when the host is back, the list arrives without leaving and coming back", host().querySelectorAll(".ask-card").length > 0, host().textContent.slice(0, 160));
  // 3. A on an open card. Each page in a fresh element, as the shell gives one per navigation (#slot-main is drawn anew), so the earlier
  // pages' key handlers don't answer too.
  const go = async (id) => { ctrl?.abort(); const n = host().cloneNode(false); host().replaceWith(n); await open(id); await wait(100); };
  leave(); answers = 0; CTX = { ...ctx }; await go(ID4);
  const card4 = () => [...host().querySelectorAll(".ask-card")].find((c) => c.querySelector(`[data-open="${ID4}"]`));
  const row = () => card4()?.querySelector(".nd-quick");
  const pressA = () => card4()?.querySelector(`[data-open="${ID4}"]`)?.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
  pressA(); await wait(50);
  check("A: 'Answering in 5 s · Undo', with Undo focused", row()?.textContent === "Answering in 5 s · Undo" && document.activeElement === card4()?.querySelector(`[data-undo="${ID4}"]`),
    `${row()?.textContent} / ${document.activeElement?.outerHTML?.slice(0, 80)}`);
  await wait(1200);
  check("it counts down", row()?.textContent === "Answering in 4 s · Undo", row()?.textContent);
  await go(ID);   // another card: a new page, the first one's signal aborted
  check("opening another card keeps the hold, and says so on its card", /^Answering in [1-4] s · Undo$/.test(row()?.textContent ?? ""), row()?.textContent);
  card4()?.querySelector(`[data-undo="${ID4}"]`)?.click(); await wait(50);
  check("Undo: no hold, nothing sent", !row() && answers === 0, `${answers} / ${row()?.textContent}`);
  await wait(4500);
  check("still nothing sent after the 5 s", answers === 0, String(answers));
  const was = answerTiming.undoMs; answerTiming.undoMs = 600;
  try {
    await go(ID4); pressA(); await wait(50);
    await go(ID);   // and away again before it sends
    for (let n = 0; n < 40 && answers < 1; n++) await wait(50);
    await wait(200);
    check("left alone, it answers once, after the navigation, and the page shows it answered", answers === 1
      && [...host().querySelectorAll(".ask-card")].some((c) => /Answered/.test(c.textContent) && /just now/.test(c.textContent) && /third colour/.test(c.textContent)), `${answers}`);
  } finally { answerTiming.undoMs = was; }
  // 4. A refused answer.
  const ID5 = "qitem-harness-refused", on = () => document.activeElement, where = () => on()?.outerHTML.slice(0, 120);
  data.items.push(...["qitem-harness-other", ID5].map((id) => ({ ...clone(data.items[3]), id, title: `Pick for ${id}` })));   // two alike, so the wrong card's choice would show
  leave(); refuse = true; CTX = { ...ctx }; await go("");
  const pick = () => host().querySelector(`[data-pick="${ID5}"][data-o="b"]`);
  pick().focus(); pick().click(); await wait(200);
  check("a refused answer says why, and focus is on the same choice", /Not yours to answer\./.test(host().textContent) && !!pick() && on() === pick(), where());
  // Already done is held first, with focus on its Undo, which is gone once it sends.
  const hold = answerTiming.undoMs, sent0 = answers; answerTiming.undoMs = 100;
  leave(); CTX = { ...ctx }; await go(ID5);
  const already = () => host().querySelector(`[data-already="${ID5}"]`);
  already().focus(); already().click(); await wait(20);
  const held = on()?.matches(`[data-undo="${ID5}"]`); await wait(400); answerTiming.undoMs = hold;
  check("Already done, refused after its hold: focus goes from its Undo back to it", held && answers === sent0 + 1 && !!already() && on() === already(), `${held} ${answers - sent0} sent, ${where()}`);
  // The open card's choices and Decide below: a one-question card answers in one press, so both cards get a second question.
  for (const id of ["qitem-harness-other", ID5]) byId(id).ask.questions.push({ id: "q2", question: "Which size?", options: [{ id: "s", label: "Small" }, { id: "l", label: "Large" }] });
  leave(); CTX = { ...ctx };
  await go(ID5);
  const own5 = () => host().querySelector(`textarea[data-own="${ID5}"]`);
  const sent = answers;
  host().querySelector(`[data-opt="${ID5}"][data-o="b"]`).click(); host().querySelector(`[data-decide="${ID5}"]`).click();
  type(own5(), "Blue, but"); own5().setSelectionRange(4, 4); const box = own5(); await wait(200);
  check("that Decide sent one answer, and its refusal drew the card again", answers === sent + 1 && !!own5() && own5() !== box, `${answers - sent} sent, ${own5() === box ? "the same box" : "drawn again"}`);
  check("refused while the person types: they're still in the box, at their caret", on() === own5() && own5().selectionStart === 4, `${where()} at ${own5()?.selectionStart}`);
  Object.assign(byId(ID5), { project: "atlas", ask: { ...byId(ID5).ask, proposal: { kind: "standing" } } });
  leave(); CTX = { ...ctx }; await go(ID5);
  const reach = (v) => host().querySelector(`input[data-dreach="${ID5}"][value="${v}"]`);
  host().querySelector(`[data-dreachopen="${ID5}"]`)?.click();
  const sent2 = answers;
  host().querySelector(`[data-opt="${ID5}"][data-o="b"]`).click(); host().querySelector(`[data-decide="${ID5}"]`).click();
  reach("project")?.focus(); reach("project")?.click(); const radio = reach("project"); await wait(200);
  check("that Decide sent one answer too, and its refusal drew the card again", answers === sent2 + 1 && !!reach("project") && reach("project") !== radio, `${answers - sent2} sent, ${reach("project") === radio ? "the same choice" : "drawn again"}`);
  check("refused while the person picks what it applies to: they're still on that choice", !!reach("project") && on() === reach("project") && on().checked, where());
  refuse = false; leave();
  return out;
};
window.harnessReady = true;
