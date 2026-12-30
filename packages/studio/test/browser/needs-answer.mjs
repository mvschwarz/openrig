// Needs you's Decide card as a person meets it.
//   1. An answer in your own words survives closing and reopening the card, and leaving Needs you and coming back (a reply draft does).
//   2. The card you just decided reads as sentences: "Green. Answered as you.", never "Green. as you." or "Green. you.".
//   3. Decide holds its answer too, with Undo, before it sends.
//   4. A on an open card holds its answer: "Answering in 5 s · Undo to change it.", Undo focused, counting down; opening another card keeps the hold;
//      Undo sends nothing; left alone, it answers once.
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
      const it = byId(opts.body?.id) ?? data.items[0];
      const done = { ...clone(it), open: false, ask: { ...clone(it.ask), recorded: { by: recordedBy, at: "2026-11-22T03:00:00Z", provenance, choices: opts.body?.choices ?? null, text: opts.body?.text ?? null } } };
      return { ok: true, outcome: "recorded", item: done, sentTo: "builder1@team" };
    }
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
  // Decide with an option, then read the card you just decided (it stays at the top of this view for the session).
  const decide = async (id, o) => {
    // A fresh element, as the shell gives each page: an earlier page's handlers stay on the old one, never taking this Decide.
    ctrl?.abort(); { const n = host().cloneNode(false); host().replaceWith(n); } await open(id);
    const box = host().querySelector(`textarea[data-own="${id}"]`); if (box) type(box, "");
    host().querySelector(`[data-opt="${id}"][data-o="${o}"]`)?.click(); await wait(100);
    host().querySelector(`[data-decide="${id}"]`)?.click(); await wait(20);
    heldSeen.push(host().querySelector(`[data-held="${id}"]`)?.textContent ?? "no held row");
    for (let n = 0; n < 40; n++) { const c = [...host().querySelectorAll(".ask-card")].find((x) => /Answered/.test(x.textContent) && /just now/.test(x.textContent) && x.querySelector("b")?.textContent === (byId(id).title ?? "(no summary)")); if (c) return c.querySelector(".hd > div > .sub")?.textContent ?? ""; await wait(100); }
    return null;
  };
  // Decide holds its answer with Undo before it sends, as A does (a short hold here, so the walk stays quick).
  const heldSeen = [], wasHold = answerTiming.decideHoldMs; answerTiming.decideHoldMs = 400;
  const line = await decide(ID, "g");
  check("Decide holds its answer first: 'Answering in … · Undo to change it.'", /^Answering in 1 s · Undo to change it\.$/.test(heldSeen[0] ?? ""), String(heldSeen));
  check("deciding shows the decided card", line !== null, host().textContent.slice(0, 200));
  check("the decided card names you, in a sentence (\"Green. Answered as you.\")", /Green\. Answered as you\./.test(line ?? ""), line);
  check("no sentence starts in lower case", !/\. [a-z]/.test(line ?? ""), line);
  provenance = "principal:v1";   // Core stamped the answer's principal: a proven answer
  const line2 = await decide(ID2, "b");
  check("a proven answer reads \"Blue. Answered by you.\"", /Blue\. Answered by you\./.test(line2 ?? ""), line2);
  answerTiming.decideHoldMs = wasHold;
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
  check("A: 'Answering in 5 s · Undo to change it.', with Undo focused", row()?.textContent === "Answering in 5 s · Undo to change it." && document.activeElement === card4()?.querySelector(`[data-undo="${ID4}"]`),
    `${row()?.textContent} / ${document.activeElement?.outerHTML?.slice(0, 80)}`);
  await wait(1200);
  check("it counts down", row()?.textContent === "Answering in 4 s · Undo to change it.", row()?.textContent);
  await go(ID);   // another card: a new page, the first one's signal aborted
  check("opening another card keeps the hold, and says so on its card", /^Answering in [1-4] s · Undo to change it\.$/.test(row()?.textContent ?? ""), row()?.textContent);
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
  leave();
  return out;
};
window.harnessReady = true;
