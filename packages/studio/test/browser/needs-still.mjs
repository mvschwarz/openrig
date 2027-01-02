// Needs you stays still: "the feed jumps up and down … when you press a button it jumps somewhere else".
//   1. Left open while the list changes above what the person is reading (a card above goes, one grows, a team line appears), the card
//      they're looking at stays where it is on the screen.
//   2. Five answers in a row by clicking: each answered card stays where it was, as its answered line, and no other card opens or scrolls.
//   3. An open from a link still brings its card into view.
//   4. A list of recovery cards only: the one being read keeps its place as one above clears itself.
import needs, { answerTiming, NEEDS_POLL_MS } from "/web/places/needs/index.mjs";

const fx = await (await fetch("./needs-fixtures.json")).json();
const clone = (x) => JSON.parse(JSON.stringify(x));
const data = clone(fx.seatListed);
data.canAnswer = true;
const proto = data.items[0];
data.items = Array.from({ length: 9 }, (_, n) => ({ ...clone(proto), id: `qitem-still-${n + 1}`, title: `Pick colour ${n + 1}`, revision: "rev-1", parked: false,
  inTerminal: false, readOnly: false, createdAt: new Date(Date.UTC(2026, 10, 22, 0, 0, 59 - n)).toISOString(),
  ask: { intent: "decision", questions: [{ id: "q1", question: `Which colour for ${n + 1}?`, options: [{ id: "g", label: "Green" }, { id: "b", label: "Blue" }] }] } }));
data.counts = { ...(data.counts ?? {}), current: data.items.length };
const byId = (id) => data.items.find((x) => x.id === id);
const store = new Map(), went = [];
let current = { layer: "current", stream: "all", open: "" };
const baseCtx = {
  workspace: "harness", lead: null,
  href: (r) => `#${encodeURIComponent(JSON.stringify(r.needs ?? r))}`,
  // The router re-enters the route with the URL's place, as the app does.
  go: (url) => { went.push(url); try { current = { ...current, ...JSON.parse(decodeURIComponent(String(url).replace(/^#/, ""))) }; } catch {} setTimeout(() => open(current), 0); },
  badge: () => {}, refreshSidebar: async () => {},
  store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
  api: async (path, opts = {}) => {
    if (path.startsWith("/api/places/needs/items")) return /layer=(later|withdrawn)/.test(path) ? { ...clone(data), items: clone(setAside) } : clone(data);
    if (path === "/api/places/needs/layer") {
      if (layerDelayMs) await wait(layerDelayMs);
      if (layerRefuseOnce) { layerRefuseOnce = false; return { ok: false, why: "That can't be set aside right now." }; }
      if (opts.body.layer === "current") { const back = setAside.find((i) => i.id === opts.body.id); if (back) { setAside.splice(setAside.indexOf(back), 1); data.items.push(back); } }
      else if (!keepOnLater) { const it = byId(opts.body.id); if (it) setAside.push(it); data.items = data.items.filter((i) => i.id !== opts.body.id); }
      return { ok: true, id: opts.body.id, record: { layer: opts.body.layer } };
    }
    if (path.startsWith("/api/places/needs/answer")) {
      const it = byId(opts.body?.id); if (!it) return { ok: false, why: "gone" };
      // The first answer to this card times out unconfirmed; the same operation, sent again by the automatic check, is recorded.
      if (unknownFirst.delete(it.id)) return { ok: false, status: 0, outcome: "unknown", why: "This machine isn't answering." };
      const done = { ...clone(it), open: false, ask: { ...clone(it.ask), recorded: { by: { kind: "you", address: "owner@external" }, at: new Date().toISOString(), choices: opts.body?.choices ?? null } } };
      data.items = data.items.filter((x) => x.id !== it.id); data.counts = { ...data.counts, current: data.items.length };
      return { ok: true, outcome: "recorded", item: done, sentTo: "builder1@team" };
    }
    return { ok: true, items: [] };
  },
};
// A scene of its own is a visit of its own (as needs-steps' scene()): a fresh ctx, so the page reads its list again rather than use the last one.
let ctx = baseCtx;
const setAside = [];   // the cards set aside (Later, Decline): Saved for later lists them, and Bring back returns them
let layerDelayMs = 0;   // how long a Later or Bring back takes to confirm
let layerRefuseOnce = false;   // the next Later is refused
const unknownFirst = new Set();   // cards whose first answer comes back unknown
let ctrl = null, keepOnLater = false;   // keepOnLater: the read still lists a card after Later (the team's view, where Later is the person's own)
const host = () => document.getElementById("host"), vm = () => document.getElementById("vm");
// Each entry draws into a fresh element, as the app's shell does (it rebuilds its main slot), so a page left behind keeps no listeners.
async function open(r) { current = r; ctrl?.abort(); ctrl = new AbortController(); const h = host(), n = /** @type {HTMLElement} */ (h.cloneNode(true)); h.replaceWith(n); await needs.main(n, r, ctx, ctrl.signal); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const head = (id) => host().querySelector(`.hd[data-open="${CSS.escape(id)}"]`);
// An answer by click, as a person gives it now: a one-question card's option answers in one press (held undoMs with Undo, as A's is);
// any other card's option, then Decide. Resolves once the answer is on its way; true when the card had those controls.
const byClick = async (/** @type {string} */ id, /** @type {string} */ o, pickMs = 100) => {
  const press = host().querySelector(`[data-press="${CSS.escape(id)}"][data-q="q1"][data-o="${o}"]`);
  if (press) { /** @type {HTMLElement} */ (press).click(); await wait(answerTiming.undoMs); return true; }
  const opt = host().querySelector(`[data-opt="${CSS.escape(id)}"][data-q="q1"][data-o="${o}"]`); /** @type {HTMLElement | null} */ (opt)?.click(); await wait(pickMs);
  const decide = host().querySelector(`[data-decide="${CSS.escape(id)}"]`); /** @type {HTMLElement | null} */ (decide)?.click(); return !!opt && !!decide;
};
const cardOf = (id) => head(id)?.closest(".ask-card") ?? host().querySelector(`[data-line-for="${CSS.escape(id)}"]`);
const byTitle = new Map(data.items.map((i) => [i.id, i.title]));
const top = (node) => (node ? Math.round(node.getBoundingClientRect().top - vm().getBoundingClientRect().top) : NaN);

window.harness = { open };
window.harness.run = async () => {
  // window.__progress: the checks so far, for a runner that reports progress.
  const out = window.__progress = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  // Each step has its own limit, so a step that never finishes fails by name instead of holding the whole run.
  const within = async (name, fn, ms = 25_000) => { let t; const late = new Promise((r) => { t = setTimeout(() => r("late"), ms); });
    const res = await Promise.race([Promise.resolve().then(fn).then(() => "ok", (e) => `threw: ${e?.message ?? e}`), late]); clearTimeout(t); check(`${name} finishes`, res === "ok", res); };
  answerTiming.undoMs = 200;
  await open({ layer: "current", stream: "all", open: "" }); await wait(300);
  check("nine cards are drawn", host().querySelectorAll(".ask-card").length === 9, host().querySelectorAll(".ask-card").length);
  // The person scrolls so card 5 sits near the top of the view.
  vm().scrollTop += top(head("qitem-still-5")) - 60; await wait(100);
  const p0 = top(head("qitem-still-5"));
  // 1. Above it, a card goes, another grows to three lines, and the team line appears; the next read lands.
  data.items = data.items.filter((x) => x.id !== "qitem-still-1");
  byId("qitem-still-2").title = "Pick colour 2, which now has a much longer title that wraps onto a second line and then a third line on a narrow screen like a phone";
  data.conditionsRefreshing = true;
  await wait(NEEDS_POLL_MS + 1500);
  check("a read that changes cards above doesn't move the card being read", Math.abs(top(head("qitem-still-5")) - p0) <= 1, `${p0} -> ${top(head("qitem-still-5"))}`);
  data.conditionsRefreshing = false;
  await wait(NEEDS_POLL_MS + 1500);
  check("the team line going doesn't move it either", Math.abs(top(head("qitem-still-5")) - p0) <= 1, `${p0} -> ${top(head("qitem-still-5"))}`);
  // The server checks the team again in the background (every 20-odd seconds on a busy team): once a read has finished checking, the
  // "Still checking" line doesn't come back and go again on each one.
  const lineNow = () => [...host().querySelectorAll(".nd-note")].some((n) => /Still checking/.test(n.textContent));
  data.conditionsRefreshing = true;
  await wait(NEEDS_POLL_MS + 1500);
  check("a later background check doesn't bring the 'Still checking' line back", !lineNow(), lineNow() ? "shown again" : "");
  data.conditionsRefreshing = false;
  // 2. Five answers by clicking, each on the card the person opened themselves.
  for (const n of [5, 6, 7, 8, 9]) {
    const id = `qitem-still-${n}`;
    head(id)?.click(); await wait(400);
    const at = top(cardOf(id)), goes = went.length;
    // An open card's answer: its option, then Decide.
    await byClick(id, "g");
    await wait(1500);
    const next = `qitem-still-${n + 1}`;
    check(`answer ${n} by click: it's answered, its line where the card was`, !head(id) && !!host().querySelector(`[data-line-for="${CSS.escape(id)}"]`) && !byId(id), `head ${!!head(id)}, listed ${!!byId(id)}`);
    check(`answer ${n} by click: no other card opens`, !went.slice(goes).some((u) => decodeURIComponent(u).includes(`"open":"${next}"`)) && current.open !== next, went.slice(goes).map(decodeURIComponent).join(" | "));
    check(`answer ${n} by click: the answered card stays where it was`, Math.abs(top(cardOf(id)) - at) <= 1, `${at} -> ${top(cardOf(id))}`);
  }
  // Later by click on an open card: it leaves, and nothing else opens or scrolls.
  data.items.push(...["a", "b"].map((x, n) => ({ ...clone(proto), id: `qitem-still-later-${x}`, title: `Later ${x}`, revision: "rev-1", parked: false, inTerminal: false, readOnly: false,
    createdAt: new Date(Date.UTC(2026, 10, 21, 0, 0, 59 - n)).toISOString(), ask: { intent: "decision", questions: [{ id: "q1", question: "Which?", options: [{ id: "g", label: "Green" }, { id: "b", label: "Blue" }] }] } })));
  await within("reopening the page", () => open({ layer: "current", stream: "all", open: "" })); await wait(400);
  head("qitem-still-later-a")?.click(); await wait(400);
  const before = vm().scrollTop, goes = went.length;
  host().querySelector(`[data-layer="later"][data-id="qitem-still-later-a"]`)?.click(); await wait(1500);
  check("Later by click: the next card doesn't open", !went.slice(goes).some((u) => decodeURIComponent(u).includes('"open":"qitem-still-later-b"')) && current.open !== "qitem-still-later-b", went.slice(goes).map(decodeURIComponent).join(" | "));
  check("Later by click: the page doesn't scroll", Math.abs(vm().scrollTop - before) <= 1, `${before} -> ${vm().scrollTop}`);
  // Keys still triage: A on an open card answers with its recommendation, and when that sends, the next card opens with its first option
  // focused.
  data.items.push(...["a", "b"].map((x, n) => ({ ...clone(proto), id: `qitem-still-key-${x}`, title: `Key ${x}`, revision: "rev-1", parked: false, inTerminal: false, readOnly: false,
    createdAt: new Date(Date.UTC(2026, 10, 21, 0, 0, 50 - n)).toISOString(), ask: { intent: "decision", questions: [{ id: "q1", question: "Which?", options: [{ id: "g", label: "Green", recommended: true }, { id: "b", label: "Blue" }] }] } })));
  await within("opening a card for A", () => open({ layer: "current", stream: "all", open: "qitem-still-key-a" })); await wait(NEEDS_POLL_MS + 1500);
  host().querySelector("[data-showheld]")?.click(); await wait(400); host().querySelector("[data-more-cards]")?.click(); await wait(400);
  if (current.open !== "qitem-still-key-a") { await within("opening it again", () => open({ layer: "current", stream: "all", open: "qitem-still-key-a" })); await wait(800); }
  head("qitem-still-key-a")?.focus(); await wait(1000);
  head("qitem-still-key-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
  await wait(answerTiming.undoMs + 2500);
  const fa = document.activeElement, faCard = fa?.closest?.(".ask-card")?.querySelector?.(".hd[data-open]")?.dataset?.open;
  check("A on an open card: once it sends, the next card opens", current.open === "qitem-still-key-b", `open: ${current.open}`);
  check("A on an open card: focus is on one of the next card's options", fa?.tagName === "BUTTON" && faCard === "qitem-still-key-b", `${fa?.tagName}.${fa?.className} in ${faCard}`);
  // A closed card's own option (held "Answering in 5 s · Undo", then sent): when the answer lands, its line is where the card was and the
  // page doesn't scroll. The landing draws on a fresh root, which empties the list for a moment, so what was in view is read before it.
  data.items.push(...["a", "b", "c", "d", "e", "f"].map((x, n) => ({ ...clone(proto), id: `qitem-still-quick-${x}`, title: `Quick ${x}`, revision: "rev-1", parked: false, inTerminal: false, readOnly: false,
    createdAt: new Date(Date.UTC(2026, 10, 21, 0, 0, 40 - n)).toISOString(), ask: { intent: "decision", questions: [{ id: "q1", question: "Which?", options: [{ id: "g", label: "Green", recommended: x === "a" }, { id: "b", label: "Blue" }] }] } })));
  await within("reopening the page for a closed card's option", () => open({ layer: "current", stream: "all", open: "" })); await wait(NEEDS_POLL_MS + 1500);
  host().querySelector("[data-showheld]")?.click(); await wait(400);   // they arrived while the page was open: "6 new · Show"
  host().querySelector("[data-more-cards]")?.click(); await wait(400);   // past the first ten: "Show N more waiting"
  vm().scrollTop += top(head("qitem-still-quick-d")) - 120; await wait(1000);
  const q0 = top(head("qitem-still-quick-d")), c0 = top(head("qitem-still-quick-c")), s0 = vm().scrollTop, quickGoes = went.length;
  host().querySelector(`[data-pick="qitem-still-quick-d"][data-o="b"]`)?.click(); await wait(1500);
  check("a closed card's own option: the page starts scrolled down, with the option there to press", s0 > 0 && went.length >= quickGoes, `scrollTop ${s0}`);
  check("a closed card's own option, once its held answer lands: the card above it doesn't move (the view isn't thrown to the top)", Math.abs(top(head("qitem-still-quick-c")) - c0) <= 1, `${c0} -> ${top(head("qitem-still-quick-c"))} (scrollTop ${s0} -> ${vm().scrollTop})`);
  check("a closed card's own option, once its held answer lands: its line is where the card was", Math.abs(top(cardOf("qitem-still-quick-d")) - q0) <= 1 && !!host().querySelector('[data-line-for="qitem-still-quick-d"]'), `${q0} -> ${top(cardOf("qitem-still-quick-d"))}`);
  check("a closed card's own option: no other card opens", current.open === "" && !went.slice(quickGoes).some((u) => decodeURIComponent(u).includes('"open":"qitem-still-quick-e"')), went.slice(quickGoes).map(decodeURIComponent).join(" | "));
  // Undo on an open card's held A: focus goes back to its head without scrolling (a plain focus scrolled a head past the view's edge into
  // view, which on a phone moved the card on Undo). The card stays open where it was.
  const focusing = [], plainFocus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (o) { if (this.matches?.('[data-open="qitem-still-quick-a"]')) focusing.push(o?.preventScroll === true); return plainFocus.call(this, o); };
  await within("opening a card to hold its A", () => open({ layer: "current", stream: "all", open: "qitem-still-quick-a" })); await wait(1000);
  vm().scrollTop += top(head("qitem-still-quick-a")) - 120; await wait(400);
  const u0 = top(head("qitem-still-quick-a")); head("qitem-still-quick-a")?.focus(); focusing.length = 0;
  head("qitem-still-quick-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); await wait(30);   // inside the hold (undoMs is short here)
  const undid = !!host().querySelector(`[data-undo="qitem-still-quick-a"]`);
  host().querySelector(`[data-undo="qitem-still-quick-a"]`)?.click(); await wait(400); HTMLElement.prototype.focus = plainFocus;
  check("Undo on an open card's A: the card is back where it was, still open", undid && current.open === "qitem-still-quick-a" && Math.abs(top(head("qitem-still-quick-a")) - u0) <= 1, `Undo shown: ${undid}; open ${current.open}; ${u0} -> ${top(head("qitem-still-quick-a"))}`);
  check("Undo on an open card's A: focus goes back to its head without scrolling", focusing.length > 0 && focusing.every(Boolean) && document.activeElement === head("qitem-still-quick-a"), `focus calls on the head (preventScroll): ${JSON.stringify(focusing)}`);
  await within("closing it again", () => open({ layer: "current", stream: "all", open: "" })); await wait(800);
  // Later on the team's view: the card leaves for its line, and the next read still lists it (Later is the person's own). It stays away
  // for the visit, its line (with Undo) in its place, and the cards below don't move.
  keepOnLater = true;
  head("qitem-still-quick-e")?.click(); await wait(600);
  const below0 = top(head("qitem-still-quick-f"));
  host().querySelector(`[data-layer="later"][data-id="qitem-still-quick-e"]`)?.click(); await wait(800);
  const below1 = top(head("qitem-still-quick-f"));
  await wait(NEEDS_POLL_MS + 1500);
  const line = host().querySelector(`[data-line-for="qitem-still-quick-e"]`), back = head("qitem-still-quick-e");
  check("Later on the team's view: the next read still lists it, but it stays away for the visit, its line in its place", !!line && !back, `${!!line} ${!!back}`);
  check("Later on an open card past the first ten: the cards below it stay (the list doesn't fold behind Show more)", !!head("qitem-still-quick-f"), String(!!head("qitem-still-quick-f")));
  check("Later on the team's view: the card coming back moves nothing below it", Math.abs(top(head("qitem-still-quick-f")) - below1) <= 1, `${below0} / ${below1} -> ${top(head("qitem-still-quick-f"))}`);
  keepOnLater = false;
  // Reading partway down a tall open card (its head above the view), the card grows below what's being read (an option arrives on the
  // next read): the words being read stay where they are.
  data.items.push({ ...clone(proto), id: "qitem-still-tall", title: "Tall card", revision: "rev-1", parked: false, inTerminal: false, readOnly: false, createdAt: "2026-11-30T00:00:00Z",
    ask: { intent: "decision", detail: Array.from({ length: 40 }, (_, n) => `Paragraph ${n + 1} of the background, long enough to wrap.`).join("\n\n"),
      questions: [{ id: "q1", question: "Which?", options: [{ id: "g", label: "Green" }, { id: "b", label: "Blue" }] }] } });
  await within("opening the tall card", () => open({ layer: "current", stream: "all", open: "qitem-still-tall" })); await wait(800);
  const para = () => [...host().querySelectorAll(".ask-card p, .ask-card li")].find((n) => n.textContent.includes("Paragraph 20 of")) ?? null;
  if (para()) { vm().scrollTop += top(para()) - 200; await wait(100); }
  const r0 = top(para()), h0 = top(head("qitem-still-tall")), tall = () => Math.round(cardOf("qitem-still-tall")?.getBoundingClientRect().height ?? 0), t0 = tall();
  data.items.find((x) => x.id === "qitem-still-tall").ask.questions[0].options.push({ id: "r", label: "Red" }, { id: "y", label: "Yellow" }, { id: "p", label: "Purple" });
  data.items.find((x) => x.id === "qitem-still-tall").revision = "rev-2";
  await wait(NEEDS_POLL_MS + 1500);
  check("reading partway down a tall open card: its head is above the view", h0 < 0, h0);
  check("reading partway down a tall open card: it grew, with a card after it", tall() > t0 && host().querySelectorAll(".ask-card").length > 1, `${t0} -> ${tall()}`);
  check("reading partway down a tall open card, it grows below: the words being read stay put", Math.abs(top(para()) - r0) <= 1, `${r0} -> ${top(para())}`);
  // A card opened by a link past the first ten shows the whole list; closing it (here, Later by click) keeps the list that long, so the cards
  // below it don't go behind "Show more".
  data.items.push(...[1, 2, 3, 4, 5, 6].map((n) => ({ ...clone(proto), id: `qitem-still-fill-${n}`, title: `Older ${n}`, revision: "rev-1", parked: false, inTerminal: false, readOnly: false,
    createdAt: new Date(Date.UTC(2026, 10, 2, 0, 0, 59 - n)).toISOString(), ask: { intent: "decision", questions: [{ id: "q1", question: "Which?", options: [{ id: "g", label: "Green" }] }] } })));
  data.viewKey = "still-deep";   // another view of the queue: its list starts folded, as on a first visit
  await within("reopening with more cards", () => open({ layer: "current", stream: "all", open: "" })); await wait(NEEDS_POLL_MS + 1500);
  host().querySelector("[data-showheld]")?.click(); await wait(400);
  check("the list is long enough to fold", !!host().querySelector("[data-more-cards]"), String(host().querySelectorAll(".ask-card").length));
  await within("opening a card past the first ten by its link", () => open({ layer: "current", stream: "all", open: "qitem-still-fill-2" })); await wait(800);
  const deepShown = !!head("qitem-still-fill-3") && !host().querySelector("[data-more-cards]");
  host().querySelector('[data-layer="later"][data-id="qitem-still-fill-2"]')?.click(); await wait(1200);
  check("a card past the first ten, opened by its link: the whole list shows", deepShown, String(deepShown));
  check("a card past the first ten, opened by its link and set aside: the cards below it stay (the list doesn't fold)", !!head("qitem-still-fill-3") && !host().querySelector("[data-more-cards]"), `${!!head("qitem-still-fill-3")}`);
  // Bring back, from Saved for later: the card is in Current again on this visit (set aside here earlier in the visit).
  await within("opening Saved for later", () => open({ layer: "later", stream: "all", open: "" })); await wait(800);
  const bring = host().querySelector('[data-layer="current"][data-id="qitem-still-fill-2"]');
  bring?.click(); await wait(1200);
  await within("back to Current", () => open({ layer: "current", stream: "all", open: "" })); await wait(800);
  check("Bring back: Saved for later offers it", !!bring, String(!!bring));
  check("Bring back: the card is in Current again, without a reload", !!head("qitem-still-fill-2"), String(!!head("qitem-still-fill-2")));
  // L on an open card whose Later takes a moment to confirm, with a read in between that draws the page: once it confirms, the next card
  // opens (L is a key), as it does without the read.
  await within("opening a card for L", () => open({ layer: "current", stream: "all", open: "qitem-still-quick-c" })); await wait(800);
  const heads0 = [...host().querySelectorAll(".ask-card .hd[data-open]")].map((h) => h.dataset.open), nextL = heads0[heads0.indexOf("qitem-still-quick-c") + 1];
  layerDelayMs = NEEDS_POLL_MS + 800;
  byId("qitem-still-2").revision = "rev-9";   // the next read finds a change, so it draws the page while Later waits
  head("qitem-still-quick-c")?.focus(); head("qitem-still-quick-c")?.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
  await wait(layerDelayMs + 1500); layerDelayMs = 0;
  check("L on an open card, a draw before its Later confirms: the next card opens", !!nextL && current.open === nextL, `next ${nextL}, open ${current.open}`);
  // A on an open card whose first send comes back unknown: the automatic check confirms the same operation later, and then the next card
  // opens, as it does when the first send is confirmed (the key's origin lasts until its answer settles).
  data.items.push(...["a", "b"].map((x, n) => ({ ...clone(proto), id: `qitem-still-unk-${x}`, title: `Unknown ${x}`, revision: "rev-1", parked: false, inTerminal: false, readOnly: false,
    createdAt: new Date(Date.UTC(2026, 10, 21, 0, 1, 10 - n)).toISOString(), ask: { intent: "decision", questions: [{ id: "q1", question: "Which?", options: [{ id: "g", label: "Green", recommended: true }, { id: "b", label: "Blue" }] }] } })));
  unknownFirst.add("qitem-still-unk-a");
  const recheck0 = answerTiming.recheckMs; answerTiming.recheckMs = 800;
  try {
    await within("opening a card for A, unknown first", () => open({ layer: "current", stream: "all", open: "qitem-still-unk-a" })); await wait(800);
    head("qitem-still-unk-a")?.focus(); head("qitem-still-unk-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await wait(answerTiming.undoMs + 300);
    const stillThere = current.open === "qitem-still-unk-a";
    await wait(answerTiming.recheckMs + 1500);
    check("A, its first send unknown: the card stays while it's checked", stillThere, `open: ${current.open}`);
    check("A, unknown, then the same answer confirmed by the automatic check: the next card opens", current.open === "qitem-still-unk-b", `open: ${current.open}`);
  } finally { answerTiming.recheckMs = recheck0; }
  // A comes back unknown, and before its automatic check the person clicks Later on the same card: that's a click, so it stays in place.
  // A's origin belongs to A's own operation, not to the card.
  data.items.push(...["a", "b"].map((x, n) => ({ ...clone(proto), id: `qitem-still-ac-${x}`, title: `A then click ${x}`, revision: "rev-1", parked: false, inTerminal: false, readOnly: false,
    createdAt: new Date(Date.UTC(2026, 10, 21, 0, 1, 15 - n)).toISOString(), ask: { intent: "decision", questions: [{ id: "q1", question: "Which?", options: [{ id: "g", label: "Green", recommended: true }, { id: "b", label: "Blue" }] }] } })));
  unknownFirst.add("qitem-still-ac-a");
  const recheck1 = answerTiming.recheckMs; answerTiming.recheckMs = 4000;
  try {
    await within("opening a card for A, then a click on its Later", () => open({ layer: "current", stream: "all", open: "qitem-still-ac-a" })); await wait(800);
    head("qitem-still-ac-a")?.focus(); head("qitem-still-ac-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await wait(answerTiming.undoMs + 400);
    const goesAC = went.length, laterAC = host().querySelector('[data-layer="later"][data-id="qitem-still-ac-a"]');
    check("A unknown, its check pending: the card's Later is there to click", !!laterAC && !laterAC.disabled && current.open === "qitem-still-ac-a", `button ${!!laterAC}, disabled ${laterAC?.disabled}, open ${current.open}`);
    laterAC?.click(); await wait(1500);
    check("A unknown, then Later by click before its check: it's set aside", !byId("qitem-still-ac-a"), `listed ${!!byId("qitem-still-ac-a")}`);
    check("A unknown, then Later by click before its check: no other card opens", (!current.open || current.open === "qitem-still-ac-a")
      && !went.slice(goesAC).some((u) => /"open":"qitem-still-(?!ac-a")[^"]+"/.test(decodeURIComponent(u))), `open: ${current.open}; went: ${went.slice(goesAC).map(decodeURIComponent).join(" | ")}`);
    await wait(answerTiming.recheckMs);   // its check runs, and finds the card gone
  } finally { answerTiming.recheckMs = recheck1; }
  // L, then the page left while its Later is pending, and that Later refused: back on the page, a click on Later stays in place. The key's
  // origin ended with its operation; it doesn't carry over to the click.
  data.items.push(...["a", "b"].map((x, n) => ({ ...clone(proto), id: `qitem-still-lr-${x}`, title: `Left ${x}`, revision: "rev-1", parked: false, inTerminal: false, readOnly: false,
    createdAt: new Date(Date.UTC(2026, 10, 21, 0, 1, 20 - n)).toISOString(), ask: { intent: "decision", questions: [{ id: "q1", question: "Which?", options: [{ id: "g", label: "Green" }] }] } })));
  await within("opening a card for L, then leaving", () => open({ layer: "current", stream: "all", open: "qitem-still-lr-a" })); await wait(800);
  layerDelayMs = 1200; layerRefuseOnce = true;
  head("qitem-still-lr-a")?.focus(); head("qitem-still-lr-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true })); await wait(100);
  await within("leaving for Saved for later", () => open({ layer: "later", stream: "all", open: "" })); await wait(layerDelayMs + 500); layerDelayMs = 0;
  await within("coming back to the card", () => open({ layer: "current", stream: "all", open: "qitem-still-lr-a" })); await wait(800);
  const goesL = went.length, laterBtn = host().querySelector('[data-layer="later"][data-id="qitem-still-lr-a"]');
  check("L, left, refused, back: the card is still here with its Later", !!laterBtn && !laterBtn.disabled && !!byId("qitem-still-lr-a"), `open ${current.open}; button ${!!laterBtn}, disabled ${laterBtn?.disabled}, listed ${!!byId("qitem-still-lr-a")}`);
  laterBtn?.click(); await wait(1500);
  check("L, left, refused, back, then Later by click: it's set aside", !byId("qitem-still-lr-a"), `listed ${!!byId("qitem-still-lr-a")}`);
  check("L, left, refused, back, then Later by click: no other card opens", (!current.open || current.open === "qitem-still-lr-a")
    && !went.slice(goesL).some((u) => /"open":"qitem-still-(?!lr-a")[^"]+"/.test(decodeURIComponent(u))), `open: ${current.open}; went: ${went.slice(goesL).map(decodeURIComponent).join(" | ")}`);
  // 4. A list of recovery cards only (agents that stopped, or wait on a sign-in): the one being read keeps its place as one above goes.
  const recs = Array.from({ length: 8 }, (_, n) => ({ ...clone(proto), id: `qitem-rec-${n + 1}`, recovery: true, kind: "stopped", title: `Agent ${n + 1} stopped`,
    note: "It stopped and needs starting again.", at: "2026-11-22T00:00:00Z", ask: undefined }));
  const keep = data.items; data.items = recs.slice(); data.counts = { ...data.counts, current: data.items.length };
  ctx = { ...baseCtx };   // a visit of its own: Needs you draws the list it last read at once, and holds new cards a later read brings
  await within("a list of recovery cards", () => open({ layer: "current", stream: "all", open: "" })); await wait(500);
  const recOf = (n) => [...host().querySelectorAll("article[data-recovery]")].find((a) => a.textContent.includes(`Agent ${n} stopped`)) ?? null;
  vm().scrollTop += top(recOf(5)) - 60; await wait(100);
  const rec0 = top(recOf(5));
  data.items = data.items.filter((x) => x.id !== "qitem-rec-1");   // the one at the top clears itself
  await wait(NEEDS_POLL_MS + 1500);
  check("recovery cards only: one above clearing doesn't move the one being read", !!recOf(5) && !recOf(1) && Math.abs(top(recOf(5)) - rec0) <= 1, `${rec0} -> ${top(recOf(5))}`);
  data.items = keep; data.counts = { ...data.counts, current: data.items.length };
  // 3. An open from a link still brings its card into view.
  vm().scrollTop = 0; await wait(50);
  data.items.push({ ...clone(proto), id: "qitem-still-link", title: "Linked card", revision: "rev-1", parked: false, inTerminal: false, readOnly: false, createdAt: "2026-11-01T00:00:00Z",
    ask: { intent: "decision", questions: [{ id: "q1", question: "Which?", options: [{ id: "g", label: "Green" }] }] } });
  byTitle.set("qitem-still-link", "Linked card");
  await within("opening from a link", () => open({ layer: "current", stream: "all", open: "qitem-still-link" })); await wait(500);
  const t = top(head("qitem-still-link"));
  check("an open from a link brings its card into view", t >= 0 && t < vm().clientHeight, t);
  return out;
};
window.harnessReady = true;
