// Needs you, five things a person meets on the page:
//   1. Two cards can share a ref: each card's chip copies a link to that card itself.
//   2. A on an open card comes back unknown; before its check the person picks the same option and presses Decide. That's a click: the card
//      closes where it is and no other card opens.
//   3. Undo on "Saved for later" refused: the line stays, saying why, with Undo to try again.
//   4. Grouped by workstream, a card answered by click leaves its line where the card was on the screen, inside its own group.
//   5. A card opened on an earlier visit, opened again on a new one (after leaving Needs you), scrolls into view.
//   5b. Needs you left partway down and visited again at once: the new visit starts at the top, not where the last one was.
//   6. A card on another machine: its copied link, opened after the card was saved for later, opens it in Saved for later.
//   7. Undo whose save is gone (brought back elsewhere): the line says why and offers no Undo, so a retry can't undo a newer save.
//   8. On a team view a card saved for later can stay in the next read: its link, on this visit, opens it in Saved for later.
//   9. A card saved for later, brought back by Undo, then (sorted by importance) saved again: its line is where it was this time.
//  10. Leaving through Your replies ends the visit too: a card opened earlier, opened on a new visit, is in view.
//  11. L still being sent, the page entered again, then a click on Later that's confirmed first: a click, so no other card opens.
//  12. A unknown, its automatic check still being sent when Decide is clicked, the check confirmed first: no other card opens.
//  13. A unknown, Decide clicked and still being sent when A's automatic check comes due: the check doesn't run, no other card opens.
//  14. Undo refused by a passing failure, then the card saved again elsewhere: the retry names its own save, so it's refused, and ends.
//  15. A card set aside on this visit, brought back elsewhere, opened by its bare id: the page settles, never going round, and it opens.
//  16. A home card's link, the home card in Saved for later and another machine's card with the same id in Current: the home card opens.
//  17. A card saved for later from Current, then Saved for later looked at: back in Current, its line is still where the card was.
//  18. Leaving Needs you while a page's first read runs ends the visit too: the card opened before, opened on a new visit, is in view.
//  19. Grouped by workstream, L or A on a card opens the next card as drawn (in its own group), not the next in the list's own order.
//  20c. Thirteen cards, ten drawn: L on the tenth opens the eleventh, never the ninth.
//  20. A card set aside, then changed in Core (a fresh look) or brought back elsewhere, is in Current again on the next read.
//  21. A lands but comes back unknown; Decide (another option) is still being sent when A's check comes due, and comes back unknown too;
//      Check then finds the card closed with A's answer: that's A landing, said with A's words, never "your answer wasn't sent".
import needs, { answerTiming } from "/web/places/needs/index.mjs";

const fx = await (await fetch("./needs-fixtures.json")).json();
const clone = (x) => JSON.parse(JSON.stringify(x));
const proto = clone(fx.seatListed).items[0];
const card = (id, n, extra = {}) => ({ ...clone(proto), id, title: `Card ${id}`, revision: "rev-1", parked: false, inTerminal: false, readOnly: false,
  createdAt: new Date(Date.UTC(2026, 10, 22, 0, 0, 59 - n)).toISOString(), reference: null, workstream: null, stream: null,
  ask: { intent: "decision", questions: [{ id: "q1", question: `Which for ${id}?`, options: [{ id: "g", label: "Green", recommended: true }, { id: "b", label: "Blue" }] }] }, ...extra });
const data = { ...clone(fx.seatListed), canAnswer: true, items: [], workstreams: [] };
const setAside = [], unknownFirst = new Set(), went = [], store = new Map();
let layerRefuseOnce = /** @type {any} */ (null), keepInCurrent = false, hrefBase = "";
const layerDelays = [], answerDelays = [], itemsDelays = [], savedAt = new Map(), closedAs = new Map(), landUnknown = new Set();
let findAnswer = /** @type {any} */ (null), unknownNext = 0;
const answersSent = [];
let saves = 0;
const byId = (id) => data.items.find((x) => x.id === id);
let current = { layer: "current", stream: "all", open: "" };
const baseCtx = {
  workspace: "harness", lead: null,
  // hrefBase: Needs you's own path, as the app's addresses have; "" keeps the page's address (the harness's own file).
  href: (r) => `${hrefBase}#${encodeURIComponent(JSON.stringify(r.needs ?? r))}`,
  go: (url) => { went.push(url); try { current = { ...current, ...JSON.parse(decodeURIComponent(String(url).replace(/^[^#]*#/, ""))) }; } catch {} setTimeout(() => open(current), 0); },
  badge: () => {}, refreshSidebar: async () => {},
  store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
  api: async (path, opts = {}) => {
    if (path.startsWith("/api/places/needs/find")) return findAnswer ?? { found: false };
    if (path.startsWith("/api/places/needs/items")) await wait(itemsDelays.shift() ?? 0);
    if (path.startsWith("/api/places/needs/items")) return /layer=(later|withdrawn)/.test(path) ? { ...clone(data), items: clone(setAside) }
      : /layer=/.test(path) ? { ...clone(data), items: [] } : clone(data);   // FYI, History and Your replies: none here
    if (path === "/api/places/needs/layer") {
      await wait(layerDelays.shift() ?? 0);
      // A refusal for one card (forId) waits for that card's request; any other goes through.
      if (layerRefuseOnce && (!layerRefuseOnce.forId || layerRefuseOnce.forId === opts.body.id)) { const { forId: _f, ...r } = layerRefuseOnce; layerRefuseOnce = null; return { ok: false, ...r }; }
      // As Studio does: an Undo names its save (ifSavedAt), and a newer save is another record.
      if (opts.body.layer === "current" && typeof opts.body.ifSavedAt === "string" && savedAt.get(opts.body.id) !== opts.body.ifSavedAt)
        return { ok: false, status: 409, outcome: "changed", why: "It was saved again or moved since, so this Undo did nothing." };
      if (opts.body.layer === "later") savedAt.set(opts.body.id, new Date(Date.UTC(2026, 11, 1) + ++saves * 1000).toISOString());
      if (opts.body.layer === "current") { const back = setAside.find((i) => i.id === opts.body.id); if (back) { setAside.splice(setAside.indexOf(back), 1); data.items.push(back); } }
      else { const it = byId(opts.body.id); if (it) setAside.push(it); if (!keepInCurrent) data.items = data.items.filter((i) => i.id !== opts.body.id); }
      return { ok: true, id: opts.body.id, record: { layer: opts.body.layer, ...(opts.body.layer === "later" ? { at: savedAt.get(opts.body.id) } : {}) } };
    }
    if (path.startsWith("/api/places/needs/answer")) {
      answersSent.push(`${opts.body?.id}:${JSON.stringify(opts.body?.choices ?? {})}`);
      await wait(answerDelays.shift() ?? 0);
      if (unknownNext > 0) { unknownNext--; return { ok: false, status: 0, outcome: "unknown", why: "This machine isn't answering." }; }
      if (closedAs.has(opts.body?.id)) return { ok: false, status: 409, outcome: "changed", item: clone(closedAs.get(opts.body.id)) };
      const it = byId(opts.body?.id); if (!it) return { ok: false, why: "gone" };
      if (unknownFirst.delete(it.id)) return { ok: false, status: 0, outcome: "unknown", why: "This machine isn't answering." };
      const done = { ...clone(it), open: false, ask: { ...clone(it.ask), answers: opts.body?.choices ?? {}, recorded: { by: { kind: "you", address: "owner@external" }, at: new Date().toISOString(), choices: opts.body?.choices ?? null } } };
      // Landed in Core, but its answer never came back: unknown here, and the item is closed with this answer (the list read, served from
      // before, still has it for now).
      if (landUnknown.delete(it.id)) { closedAs.set(it.id, done); return { ok: false, status: 0, outcome: "unknown", why: "This machine isn't answering." }; }
      data.items = data.items.filter((x) => x.id !== it.id);
      return { ok: true, outcome: "recorded", item: done, sentTo: "builder1@team" };
    }
    return { ok: true, items: [] };
  },
};
// The page keeps its reads per ctx: each scenario starts with its own, as a fresh visit of Studio would.
let ctx = { ...baseCtx };
const scene = () => { ctx = { ...baseCtx }; };
let ctrl = null;
const host = () => document.getElementById("host"), vm = () => document.getElementById("vm");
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
const top = (node) => (node ? Math.round(node.getBoundingClientRect().top - vm().getBoundingClientRect().top) : NaN);
const opensOther = (since, self) => went.slice(since).some((u) => { const m = /"open":"([^"]+)"/.exec(decodeURIComponent(u)); return !!m && m[1] !== self; });

const errs = []; addEventListener("error", (e) => errs.push(String(e.message))); addEventListener("unhandledrejection", (e) => errs.push(String(e.reason?.stack ?? e.reason).slice(0, 300)));
window.harness = { open };
window.harness.run = async () => {
  const out = window.__progress = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  answerTiming.undoMs = 200;
  const recheck0 = answerTiming.recheckMs;

  scene();
  // 1. Two cards with one ref.
  data.items = [card("qitem-ref-a", 1, { reference: { ref: "ND-0042" } }), card("qitem-ref-b", 2, { reference: { ref: "ND-0042" } })];
  await open({ layer: "current", stream: "all", open: "" }); await wait(400);
  const links = [...host().querySelectorAll(".or-ref[data-copy]")].map((b) => decodeURIComponent(b.getAttribute("data-copy") ?? ""));
  check("two cards with one ref: each chip still shows the ref", [...host().querySelectorAll(".or-ref")].every((b) => /ND-0042/.test(b.textContent ?? "")), links.length);
  check("two cards with one ref: each chip's link opens its own card", links.length === 2 && links.some((l) => l.includes('"open":"qitem-ref-a"')) && links.some((l) => l.includes('"open":"qitem-ref-b"')), links.join(" | "));

  scene();
  // 2. A unknown, then the same option and Decide by click before A's check.
  data.items = [card("qitem-dp-a", 1), card("qitem-dp-b", 2)];
  unknownFirst.add("qitem-dp-a"); answerTiming.recheckMs = 4000;
  try {
    await open({ layer: "current", stream: "all", open: "qitem-dp-a" }); await wait(600);
    head("qitem-dp-a")?.focus(); head("qitem-dp-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await wait(answerTiming.undoMs + 500);
    const goes = went.length;
    const clicked = await byClick("qitem-dp-a", "g", 150); await wait(1500);
    check("A unknown, then Decide by click: it's answered", clicked && !byId("qitem-dp-a"), `clicked ${clicked}, listed ${!!byId("qitem-dp-a")}`);
    check("A unknown, then Decide by click before A's check: no other card opens", !opensOther(goes, "qitem-dp-a") && current.open !== "qitem-dp-b", `open ${current.open}; went ${went.slice(goes).map(decodeURIComponent).join(" | ")}`);
    await wait(answerTiming.recheckMs);
  } finally { answerTiming.recheckMs = recheck0; }

  scene();
  // 3. Saved for later, then Undo refused.
  data.items = [card("qitem-ur-a", 1), card("qitem-ur-b", 2)];
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  host().querySelector('[data-layer="later"][data-id="qitem-ur-a"]')?.click(); await wait(1200);
  const line0 = host().querySelector("[data-saved-line]");
  layerRefuseOnce = { status: 503, why: "Core is busy; try again in a moment." };
  host().querySelector('[data-unlater="qitem-ur-a"]')?.click(); await wait(1200);
  const line1 = host().querySelector("[data-saved-line]");
  check("Saved for later: its line with Undo", !!line0, line0?.textContent ?? "no line");
  check("Undo refused: the line stays, says why, and Undo is there to try again", !!line1 && /Core is busy/.test(line1.textContent ?? "") && !!line1.querySelector('[data-unlater="qitem-ur-a"]:not([disabled])'),
    line1?.textContent ?? "no line");

  scene();
  // 3b. Undo of A still out (it comes back 503) when the person saves B: B's line stays, never replaced by A's older answer.
  data.items = [card("qitem-uo-a", 1), card("qitem-uo-b", 2), card("qitem-uo-c", 3)];
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  host().querySelector('[data-layer="later"][data-id="qitem-uo-a"]')?.click(); await wait(1200);
  layerDelays.push(1500); layerRefuseOnce = { status: 503, why: "Core is busy; try again in a moment.", forId: "qitem-uo-a" };
  host().querySelector('[data-unlater="qitem-uo-a"]')?.click(); await wait(200);
  host().querySelector('[data-layer="later"][data-id="qitem-uo-b"]')?.click(); await wait(2200);
  const lineUo = host().querySelector("[data-saved-line]");
  check("an older Undo's refusal never replaces a newer save's line", !!lineUo && !!lineUo.querySelector('[data-unlater="qitem-uo-b"]') && !/Core is busy/.test(lineUo.textContent ?? ""),
    lineUo?.textContent ?? "no line");
  layerRefuseOnce = null;

  scene();
  // 3c. Two Undos out for one save (a fresh draw shows Undo enabled again, as keepHere's new root does: here the button's own disabled is
  // cleared): one comes back refused, the other succeeds. The card is back and its saved line is gone, never a stale "Saved for later".
  data.items = [card("qitem-uz-a", 1), card("qitem-uz-b", 2)];
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  host().querySelector('[data-layer="later"][data-id="qitem-uz-a"]')?.click(); await wait(1200);
  layerDelays.push(1500); layerRefuseOnce = { status: 503, why: "Core is busy; try again in a moment.", forId: "qitem-uz-a" };
  const undoUz = /** @type {HTMLButtonElement | null} */ (host().querySelector('[data-unlater="qitem-uz-a"]'));
  undoUz?.click(); await wait(200);
  const undoUz2 = /** @type {HTMLButtonElement | null} */ (host().querySelector('[data-unlater="qitem-uz-a"]'));
  if (undoUz2) undoUz2.disabled = false;
  undoUz2?.click(); await wait(2600);
  const lineUz = host().querySelector("[data-saved-line]");
  check("two Undos for one save, one refused and one done: the saved line goes", !lineUz || !/qitem-uz-a|Card qitem-uz-a/.test(lineUz.textContent ?? ""), lineUz?.textContent ?? "no line");
  layerRefuseOnce = null;

  scene();
  // 4. Grouped by workstream: drawn A1, A2 | B1 (newest first is A1, B1, A2).
  data.workstreams = [{ id: "wa", name: "Alpha" }, { id: "wb", name: "Beta" }];
  data.items = [card("qitem-g-a1", 1, { workstream: "wa" }), card("qitem-g-b1", 2, { workstream: "wb" }), card("qitem-g-a2", 3, { workstream: "wa" })];
  await open({ layer: "current", stream: "all", open: "qitem-g-a1" }); await wait(800);
  const before = [...host().querySelectorAll(".hd[data-open], h3")].map((e) => e.getAttribute("data-open") ?? `[${e.textContent?.trim().slice(0, 12)}]`).join(",");
  await byClick("qitem-g-a1", "b", 150); await wait(1500);
  const lineAt = host().querySelector('[data-line-for="qitem-g-a1"]');
  let next = lineAt?.nextElementSibling; while (next && !next.querySelector?.(".hd[data-open]")) next = next.nextElementSibling;
  check("grouped: a card answered by click leaves its line where it was, before the next card of its own group",
    !!lineAt && next?.querySelector(".hd[data-open]")?.getAttribute("data-open") === "qitem-g-a2", `${!!lineAt}; next ${next?.querySelector(".hd[data-open]")?.getAttribute("data-open")}; before ${before}; drawn ${[...host().querySelectorAll(".hd[data-open], [data-line-for], .nd-group, h2, h3")].map((e) => e.getAttribute("data-open") ?? e.getAttribute("data-line-for") ?? `[${e.textContent?.trim().slice(0, 12)}]`).join(",")}`);
  // 4b. The last card of its group answered while its group keeps another (Alpha [A1, A2], Beta [B1]; A2 answered): its line ends Alpha,
  // never under Beta's heading.
  scene();
  data.items = [card("qitem-g2-a1", 1, { workstream: "wa" }), card("qitem-g2-b1", 2, { workstream: "wb" }), card("qitem-g2-a2", 3, { workstream: "wa" })];
  await open({ layer: "current", stream: "all", open: "qitem-g2-a2" }); await wait(800);
  await byClick("qitem-g2-a2", "b", 150); await wait(1500);
  const lineA2 = host().querySelector('[data-line-for="qitem-g2-a2"]');
  let nextA2 = lineA2?.nextElementSibling; while (nextA2 && !nextA2.matches?.("h3") && !nextA2.querySelector?.(".hd[data-open]")) nextA2 = nextA2.nextElementSibling;
  check("grouped: the last card of its group answered, its line stays in that group, before the next group's heading",
    !!lineA2 && !!nextA2?.matches?.("h3") && /Beta/.test(nextA2?.textContent ?? ""), `${!!lineA2}; next ${nextA2?.tagName} ${nextA2?.textContent?.trim().slice(0, 20)}; drawn ${[...host().querySelectorAll(".hd[data-open], [data-line-for], h3")].map((e) => e.getAttribute("data-open") ?? e.getAttribute("data-line-for") ?? `[${e.textContent?.trim().slice(0, 12)}]`).join(",")}`);
  // 4c. The answer empties its group (Alpha [A1], Beta [B1], Gamma [G1]; A1 answered): the line is drawn above Beta's heading, never under it.
  scene();
  data.workstreams = [{ id: "wa", name: "Alpha" }, { id: "wb", name: "Beta" }, { id: "wc", name: "Gamma" }];
  data.items = [card("qitem-g3-a1", 1, { workstream: "wa" }), card("qitem-g3-b1", 2, { workstream: "wb" }), card("qitem-g3-c1", 3, { workstream: "wc" })];
  await open({ layer: "current", stream: "all", open: "qitem-g3-a1" }); await wait(800);
  await byClick("qitem-g3-a1", "b", 150); await wait(1500);
  const lineG3 = host().querySelector('[data-line-for="qitem-g3-a1"]');
  let nextG3 = lineG3?.nextElementSibling; while (nextG3 && !nextG3.matches?.("h3") && !nextG3.querySelector?.(".hd[data-open]")) nextG3 = nextG3.nextElementSibling;
  check("grouped: an answer that empties its group draws its line above the next group's heading, never under it",
    !!lineG3 && !!nextG3?.matches?.("h3") && /Beta/.test(nextG3?.textContent ?? ""), `${!!lineG3}; next ${nextG3?.tagName} ${nextG3?.textContent?.trim().slice(0, 20)}; drawn ${[...host().querySelectorAll(".hd[data-open], [data-line-for], h3")].map((e) => e.getAttribute("data-open") ?? e.getAttribute("data-line-for") ?? `[${e.textContent?.trim().slice(0, 12)}]`).join(",")}`);
  // 4d. Two workstreams with one name (Same [A1, A2], Same [B1], Other [C1]; A2 answered): one line, in A2's own group, above the other
  // "Same" heading (groups are told apart by id, never by their words).
  scene();
  data.workstreams = [{ id: "wa", name: "Same" }, { id: "wb", name: "Same" }, { id: "wc", name: "Other" }];
  data.items = [card("qitem-g4-a1", 1, { workstream: "wa" }), card("qitem-g4-b1", 2, { workstream: "wb" }), card("qitem-g4-c1", 3, { workstream: "wc" }), card("qitem-g4-a2", 4, { workstream: "wa" })];
  await open({ layer: "current", stream: "all", open: "qitem-g4-a2" }); await wait(800);
  await byClick("qitem-g4-a2", "b", 150); await wait(1500);
  const linesG4 = host().querySelectorAll('[data-line-for="qitem-g4-a2"]');
  let nextG4 = linesG4[0]?.nextElementSibling; while (nextG4 && !nextG4.matches?.("h3") && !nextG4.querySelector?.(".hd[data-open]")) nextG4 = nextG4.nextElementSibling;
  check("grouped: two workstreams with one name: an answered card's line is drawn once, in its own group", linesG4.length === 1 && !!nextG4?.matches?.("h3"),
    `${linesG4.length} lines; drawn ${[...host().querySelectorAll(".hd[data-open], [data-line-for], h3")].map((e) => e.getAttribute("data-open") ?? e.getAttribute("data-line-for") ?? `[${e.textContent?.trim().slice(0, 12)}]`).join(",")}`);
  data.workstreams = [];

  scene();
  // 5. A new visit opens a card seen on an earlier one: it scrolls into view.
  data.items = Array.from({ length: 9 }, (_, n) => card(`qitem-v-${n + 1}`, n + 1));
  hrefBase = "/needs-elsewhere";   // Needs you's own address, so leaving it (to this page's address) ends the visit
  try {
    await open({ layer: "current", stream: "all", open: "qitem-v-9" }); await wait(800);
    const shown1 = top(head("qitem-v-9"));
    ctrl?.abort();   // left for another place (this page's own address): the visit ends
    await wait(3500);   // past the page's own short hold of where things were
    vm().scrollTop = 0; await wait(100);   // the shell starts a visit at the top
    await open({ layer: "current", stream: "all", open: "qitem-v-9" }); await wait(800);
    const t = top(head("qitem-v-9"));
    check("a card opened on an earlier visit, opened again on a new one: it's in view", t >= 0 && t < vm().clientHeight, `first visit ${shown1}; now ${t} of ${vm().clientHeight}`);
  } finally { hrefBase = ""; }

  scene();
  // 5b. Needs you left partway down its list and visited again at once: the new visit starts at the top, as the shell starts it, never at
  //     where the last visit was.
  data.items = Array.from({ length: 9 }, (_, n) => card(`qitem-vt-${n + 1}`, n + 1));
  hrefBase = "/needs-elsewhere";
  try {
    await open({ layer: "current", stream: "all", open: "" }); await wait(600);
    vm().scrollTop += top(head("qitem-vt-7")) - 40; await wait(100);
    const was5b = vm().scrollTop;
    ctrl?.abort(); await wait(100);   // left for another place, and back within a second
    vm().scrollTop = 0; await wait(50);
    await open({ layer: "current", stream: "all", open: "" }); await wait(600);
    check("Needs you visited again at once after leaving it partway down: the new visit starts at the top", vm().scrollTop < 2, `left at ${was5b}; now ${vm().scrollTop}`);
  } finally { hrefBase = ""; }

  scene();
  // 6. Another machine's card (keyed <machine>/<id>): its copied link still opens it after Later moved it.
  data.items = [card("qitem-m-a", 1, { machine: "studio2", reference: { ref: "ND-0077" } }), card("qitem-m-b", 2)]; setAside.length = 0;
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  const chip = [...host().querySelectorAll(".or-ref[data-copy]")].map((b) => decodeURIComponent(b.getAttribute("data-copy") ?? "")).find((l) => l.includes("studio2/qitem-m-a")) ?? "";
  let route = null; try { route = JSON.parse(chip.replace(/^[^#]*#/, "")); } catch {}
  setAside.push(byId("qitem-m-a")); data.items = data.items.filter((i) => i.id !== "qitem-m-a");   // saved for later, elsewhere
  scene(); const since = went.length;
  if (route) { await open({ stream: "all", ...route }); await wait(1200); }
  check("another machine's card: its copied link, opened after Later, opens it in Saved for later",
    !!route && current.layer === "later" && current.open === "studio2/qitem-m-a" && !!head("studio2/qitem-m-a") && !/isn't waiting on you/.test(host().textContent ?? ""),
    `link ${chip || "none"}; went ${went.slice(since).map((u) => decodeURIComponent(u)).join(" ")}; now ${current.layer} ${current.open}; head ${!!head("studio2/qitem-m-a")}`);
  data.items = []; setAside.length = 0;

  scene();
  // 7. Undo refused because its save is gone: the line ends.
  data.items = [card("qitem-ue-a", 1), card("qitem-ue-b", 2)];
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  host().querySelector('[data-layer="later"][data-id="qitem-ue-a"]')?.click(); await wait(1200);
  layerRefuseOnce = { status: 409, outcome: "changed", why: "That item isn't in your Later or Withdrawn list." };
  host().querySelector('[data-unlater="qitem-ue-a"]')?.click(); await wait(1200);
  const ended = host().querySelector("[data-saved-line]");
  check("Undo whose save is gone: the line says why, and there's no Undo to retry", !!ended && /isn't in your Later/.test(ended.textContent ?? "") && !ended.querySelector("[data-unlater]"),
    ended?.textContent ?? "no line");
  data.items = []; setAside.length = 0;

  scene();
  // 8. A team view's next read still lists the saved card: its link opens it in Saved for later.
  data.items = [card("qitem-tv-a", 1), card("qitem-tv-b", 2)]; keepInCurrent = true;
  try {
    await open({ layer: "current", stream: "all", open: "" }); await wait(600);
    host().querySelector('[data-layer="later"][data-id="qitem-tv-a"]')?.click(); await wait(1200);
    await open({ layer: "current", stream: "all", open: "qitem-tv-a" }); await wait(1200);
    check("a card saved for later that the next read still lists: its link opens it in Saved for later",
      current.layer === "later" && current.open === "qitem-tv-a" && !!head("qitem-tv-a"), `now ${current.layer} ${current.open}; head ${!!head("qitem-tv-a")}`);
  } finally { keepInCurrent = false; data.items = []; setAside.length = 0; }

  scene();
  // 9. Later, Undo, sorted by importance, Later again: the line is where the card was the second time (between B and C).
  data.items = [card("qitem-sl-a", 1), card("qitem-sl-b", 2, { urgency: "urgent" }), card("qitem-sl-c", 3)];
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  host().querySelector('[data-layer="later"][data-id="qitem-sl-a"]')?.click(); await wait(1200);
  host().querySelector('[data-unlater="qitem-sl-a"]')?.click(); await wait(1200);
  await open({ layer: "current", stream: "all", open: "", sort: "important" }); await wait(800);
  const sorted = [...host().querySelectorAll(".hd[data-open]")].map((e) => e.getAttribute("data-open")).join(",");
  host().querySelector('[data-layer="later"][data-id="qitem-sl-a"]')?.click(); await wait(1200);
  const seq = [...host().querySelectorAll(".hd[data-open], [data-saved-line]")].map((e) => e.getAttribute("data-open") ?? "line").join(",");
  check("saved, brought back, sorted, saved again: its line is where the card was this time", seq === "qitem-sl-b,line,qitem-sl-c", `sorted ${sorted}; now ${seq}`);
  data.items = []; setAside.length = 0;

  scene();
  // 10. Leaving through Your replies ends the visit.
  data.items = Array.from({ length: 9 }, (_, n) => card(`qitem-rv-${n + 1}`, n + 1));
  // The address is Needs you's own while its views are open (as the shell's is), so moving to Your replies keeps the path; leaving it doesn't.
  const page0 = location.pathname + location.search;
  hrefBase = "/needs-here";
  try {
    history.replaceState(null, "", "/needs-here");
    await open({ layer: "current", stream: "all", open: "qitem-rv-9" }); await wait(800);
    await open({ layer: "replies", stream: "all", open: "" }); await wait(400);
    history.replaceState(null, "", page0); ctrl?.abort(); await wait(3500);   // Your replies left for another place
    vm().scrollTop = 0; await wait(100);
    await open({ layer: "current", stream: "all", open: "qitem-rv-9" }); await wait(800);
    const t = top(head("qitem-rv-9"));
    check("left through Your replies: a card opened earlier, opened on a new visit, is in view", t >= 0 && t < vm().clientHeight, `now ${t} of ${vm().clientHeight}`);
  } finally { hrefBase = ""; data.items = []; history.replaceState(null, "", page0); }

  scene();
  // 11. L still on its way; the page entered again; a click on Later confirmed first.
  data.items = [card("qitem-lc-a", 1), card("qitem-lc-b", 2)];
  await open({ layer: "current", stream: "all", open: "qitem-lc-a" }); await wait(600);
  layerDelays.push(2500);
  head("qitem-lc-a")?.focus(); head("qitem-lc-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true })); await wait(100);
  await open({ layer: "current", stream: "all", open: "qitem-lc-a" }); await wait(500);
  const g11 = went.length;
  host().querySelector('[data-layer="later"][data-id="qitem-lc-a"]')?.click(); await wait(1500);
  check("L still being sent, then a click on Later confirmed first: no other card opens", !opensOther(g11, "qitem-lc-a") && current.open !== "qitem-lc-b",
    `open ${current.open}; went ${went.slice(g11).map(decodeURIComponent).join(" | ")}`);
  await wait(2000); data.items = []; setAside.length = 0; layerDelays.length = 0;

  scene();
  // 12. A unknown; its check in flight when Decide is clicked; the check confirmed first.
  data.items = [card("qitem-dc-a", 1), card("qitem-dc-b", 2)];
  unknownFirst.add("qitem-dc-a"); answerTiming.recheckMs = 300; answerDelays.push(0, 700, 1600);
  try {
    await open({ layer: "current", stream: "all", open: "qitem-dc-a" }); await wait(600);
    head("qitem-dc-a")?.focus(); head("qitem-dc-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await wait(answerTiming.undoMs + 450);   // A sent and unknown; its check sent, not back yet
    const g12 = went.length;
    await byClick("qitem-dc-a", "g", 80); await wait(2500);
    check("A's check in flight, Decide clicked, the check confirmed first: no other card opens", !byId("qitem-dc-a") && !opensOther(g12, "qitem-dc-a") && current.open !== "qitem-dc-b",
      `listed ${!!byId("qitem-dc-a")}; open ${current.open}; went ${went.slice(g12).map(decodeURIComponent).join(" | ")}`);
  } finally { answerTiming.recheckMs = recheck0; answerDelays.length = 0; data.items = []; }

  scene();
  // 13. A unknown; Decide clicked and its write still on its way when A's check comes due.
  data.items = [card("qitem-dw-a", 1), card("qitem-dw-b", 2)];
  unknownFirst.add("qitem-dw-a"); answerTiming.recheckMs = 600; answerDelays.push(0, 2000, 0);
  try {
    await open({ layer: "current", stream: "all", open: "qitem-dw-a" }); await wait(600);
    head("qitem-dw-a")?.focus(); head("qitem-dw-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await wait(answerTiming.undoMs + 150);   // A sent and unknown; its check due in 600 ms
    const g13 = went.length, sent13 = answersSent.length;
    await byClick("qitem-dw-a", "g", 50); await wait(3000);   // the check comes due while the click's write is out
    const sentAfter13 = answersSent.slice(sent13).filter((x) => x.startsWith("qitem-dw-a:")).length;   // Decide's send only
    check("Decide being sent when A's check comes due: the check doesn't run, and no other card opens", sentAfter13 === 1 && !byId("qitem-dw-a") && !opensOther(g13, "qitem-dw-a") && current.open !== "qitem-dw-b",
      `sent ${sentAfter13}; listed ${!!byId("qitem-dw-a")}; open ${current.open}; went ${went.slice(g13).map(decodeURIComponent).join(" | ")}`);
  } finally { answerTiming.recheckMs = recheck0; answerDelays.length = 0; data.items = []; }

  scene();
  // 14. Undo refused by a passing failure; then saved again elsewhere; Undo again.
  data.items = [card("qitem-us-a", 1), card("qitem-us-b", 2)];
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  host().querySelector('[data-layer="later"][data-id="qitem-us-a"]')?.click(); await wait(1200);
  layerRefuseOnce = { status: 503, why: "Studio is busy; try again in a moment." };
  host().querySelector('[data-unlater="qitem-us-a"]')?.click(); await wait(1000);
  const kept = !!host().querySelector('[data-saved-line] [data-unlater="qitem-us-a"]:not([disabled])');
  savedAt.set("qitem-us-a", new Date(Date.UTC(2026, 11, 2)).toISOString());   // brought back and saved again on another tab
  host().querySelector('[data-unlater="qitem-us-a"]')?.click(); await wait(1200);
  const line14 = host().querySelector("[data-saved-line]");
  check("Undo after a passing failure, the card saved again elsewhere: refused as changed, and no Undo is left",
    kept && !!line14 && /saved again or moved since/.test(line14.textContent ?? "") && !line14.querySelector("[data-unlater]") && setAside.some((i) => i.id === "qitem-us-a"),
    `kept ${kept}; ${line14?.textContent ?? "no line"}; still saved ${setAside.some((i) => i.id === "qitem-us-a")}`);
  data.items = []; setAside.length = 0;

  scene();
  // 15. Set aside (the next read still lists it), brought back elsewhere, then opened by its bare id: in a person's own view it opens.
  keepInCurrent = true;
  data.items = [card("qitem-lp-a", 1), card("qitem-lp-b", 2)];
  try {
    await open({ layer: "current", stream: "all", open: "" }); await wait(600);
    host().querySelector('[data-layer="later"][data-id="qitem-lp-a"]')?.click(); await wait(1200);
    setAside.splice(0, setAside.length);   // brought back on another tab: in no Later now, still in the team's Current
    findAnswer = { found: true, open: true, id: "qitem-lp-a" };
    scene(); const g15 = went.length;
    void open({ layer: "current", stream: "all", open: "qitem-lp-a" }); await wait(2500);
    const rounds = went.slice(g15).filter((u) => decodeURIComponent(u).includes('"open":"qitem-lp-a"')).length;
    check("a card set aside here, brought back elsewhere, opened by its bare id: the page settles", rounds <= 1, `went to it ${rounds} times`);
    check("a card set aside here, brought back elsewhere, opened by its bare id: it opens (in a person's own view)",
      current.layer === "current" && current.open === "qitem-lp-a" && !!head("qitem-lp-a"), `now ${current.layer} ${current.open}; shown ${!!head("qitem-lp-a")}`);
  } finally { keepInCurrent = false; findAnswer = null; data.items = []; setAside.length = 0; }

  scene();
  // 16. The home card is in Saved for later; another machine's card with the same id is in Current.
  data.items = [card("qitem-hx", 1, { machine: "studio2" })]; setAside.length = 0; setAside.push(card("qitem-hx", 2));
  { const g16 = went.length;
    await open({ layer: "current", stream: "all", open: "qitem-hx" }); await wait(1500);
    check("a home card's link opens the home card (in Saved for later), never another machine's card with the same id",
      current.layer === "later" && current.open === "qitem-hx", `now ${current.layer} ${current.open}; went ${went.slice(g16).map(decodeURIComponent).join(" | ")}`); }
  data.items = []; setAside.length = 0;

  scene();
  // 17. Later on A in Current [A, B, C]; Saved for later looked at; back in Current.
  data.items = [card("qitem-sv-a", 1), card("qitem-sv-b", 2), card("qitem-sv-c", 3)];
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  host().querySelector('[data-layer="later"][data-id="qitem-sv-a"]')?.click(); await wait(1200);
  const at17a = host().querySelector('[data-line-for="qitem-sv-a"]')?.nextElementSibling?.querySelector?.(".hd[data-open]")?.getAttribute("data-open") ?? "none";
  await open({ layer: "later", stream: "all", open: "" }); await wait(800);
  await open({ layer: "current", stream: "all", open: "" }); await wait(800);
  const line17 = host().querySelector('[data-line-for="qitem-sv-a"]');
  const at17 = line17?.nextElementSibling?.querySelector?.(".hd[data-open]")?.getAttribute("data-open") ?? "none";
  check("Saved for later looked at, then Current again: the saved card's line is still where it was, before the next card",
    at17 === "qitem-sv-b", `before ${at17a}; now ${at17}; drawn ${[...host().querySelectorAll(".hd[data-open], [data-line-for]")].map((e) => e.getAttribute("data-open") ?? `line:${e.getAttribute("data-line-for")}`).join(",")}`);
  data.items = []; setAside.length = 0;

  scene();
  // 18. A card opened; another card clicked (the page enters again, the address still Needs you's); then Needs you is left while that
  // page's first read runs. A new visit to the first card scrolls it into view.
  data.items = Array.from({ length: 9 }, (_, n) => card(`qitem-fr-${n + 1}`, n + 1));
  const path0 = location.pathname + location.search;
  hrefBase = "/needs-elsewhere";
  try {
    history.replaceState(null, "", "/needs-elsewhere");   // on Needs you's own address, as the shell is while its views are open
    await open({ layer: "current", stream: "all", open: "qitem-fr-9" }); await wait(800);
    itemsDelays.push(1500); scene();
    void open({ layer: "current", stream: "all", open: "qitem-fr-2" }); await wait(300);   // its first read is still running
    history.replaceState(null, "", path0); ctrl?.abort();   // left for another place
    await wait(3500); vm().scrollTop = 0; await wait(100);
    scene(); await open({ layer: "current", stream: "all", open: "qitem-fr-9" }); await wait(800);
    const t = top(head("qitem-fr-9"));
    check("left Needs you while a page's first read ran: a card opened before, opened on a new visit, is in view", t >= 0 && t < vm().clientHeight, `now ${t} of ${vm().clientHeight}`);
  } finally { hrefBase = ""; itemsDelays.length = 0; history.replaceState(null, "", path0); }
  data.items = [];

  // 19. Grouped by workstream: drawn A1, A2 | B1; the list's own order is A1, B1, A2. L, then A, on A1.
  for (const k of ["l", "a"]) {
    scene();
    data.workstreams = [{ id: "wa", name: "Alpha" }, { id: "wb", name: "Beta" }];
    data.items = [card(`qitem-gk${k}-a1`, 1, { workstream: "wa" }), card(`qitem-gk${k}-b1`, 2, { workstream: "wb" }), card(`qitem-gk${k}-a2`, 3, { workstream: "wa" })];
    await open({ layer: "current", stream: "all", open: `qitem-gk${k}-a1` }); await wait(800);
    head(`qitem-gk${k}-a1`)?.focus(); head(`qitem-gk${k}-a1`)?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
    await wait(answerTiming.undoMs + 1500);
    check(`grouped: ${k.toUpperCase()} on a card opens the next card as drawn, in its own group`, current.open === `qitem-gk${k}-a2`, `open ${current.open}`);
    data.workstreams = []; data.items = []; setAside.length = 0;
  }

  scene();
  // 20a. Set aside on a team view, then changed in Core after the save: a fresh look, so it's in Current again.
  keepInCurrent = true;
  data.items = [card("qitem-fl-a", 1, { updatedAt: "2026-11-01T00:00:00.000Z" }), card("qitem-fl-b", 2)];
  try {
    await open({ layer: "current", stream: "all", open: "" }); await wait(600);
    host().querySelector('[data-layer="later"][data-id="qitem-fl-a"]')?.click(); await wait(1200);
    const hidden = !head("qitem-fl-a");
    byId("qitem-fl-a").updatedAt = "2027-01-01T00:00:00.000Z";
    scene(); await open({ layer: "current", stream: "all", open: "" }); await wait(800);
    check("a card set aside, then changed in Core: it's in Current again on the next read", hidden && !!head("qitem-fl-a"), `hidden after Later ${hidden}; shown now ${!!head("qitem-fl-a")}`);
  } finally { keepInCurrent = false; data.items = []; setAside.length = 0; }

  scene();
  // 20b. Set aside (the next read leaves it out), then brought back on another tab: in Current again.
  data.items = [card("qitem-xt-a", 1), card("qitem-xt-b", 2)];
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  host().querySelector('[data-layer="later"][data-id="qitem-xt-a"]')?.click(); await wait(1200);
  scene(); await open({ layer: "current", stream: "all", open: "" }); await wait(800);   // a read without it
  { const back = setAside.find((i) => i.id === "qitem-xt-a"); setAside.splice(setAside.indexOf(back), 1); data.items.push(back); }   // brought back elsewhere
  scene(); await open({ layer: "current", stream: "all", open: "" }); await wait(800);
  check("a card set aside, then brought back on another tab: it's in Current again on the next read", !!head("qitem-xt-a"), `shown ${!!head("qitem-xt-a")}`);
  data.items = []; setAside.length = 0;

  scene();
  // 20c. Thirteen cards: only the first ten are drawn. L on the tenth opens the eleventh (the first undrawn), never the ninth.
  data.items = Array.from({ length: 13 }, (_, n) => card(`qitem-pg-${String(n + 1).padStart(2, "0")}`, n + 1));
  await open({ layer: "current", stream: "all", open: "qitem-pg-10" }); await wait(800);
  { const drawn = host().querySelectorAll(".hd[data-open]").length;
    head("qitem-pg-10")?.focus(); head("qitem-pg-10")?.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
    await wait(answerTiming.undoMs + 1500);
    check("thirteen cards, ten drawn: L on the tenth opens the eleventh, the next card past the drawn page", current.open === "qitem-pg-11",
      `open ${current.open}; drawn ${drawn}`); }
  data.items = []; setAside.length = 0;

  scene();
  // 21. A lands but comes back unknown; Decide (Blue) is still being sent when A's check comes due, and comes back unknown; Check.
  data.items = [card("qitem-la-a", 1), card("qitem-la-b", 2)];
  landUnknown.add("qitem-la-a"); answerTiming.recheckMs = 600; answerDelays.push(0, 2000);
  try {
    await open({ layer: "current", stream: "all", open: "qitem-la-a" }); await wait(600);
    head("qitem-la-a")?.focus(); head("qitem-la-a")?.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    await wait(answerTiming.undoMs + 150);   // A sent (Green), landed, unknown here
    unknownNext = 1;   // Decide's answer won't come back either
    const picked = await byClick("qitem-la-a", "b", 200); await wait(2600);
    data.items = data.items.filter((x) => x.id !== "qitem-la-a");   // the list catches up: it's closed
    host().querySelector('[data-check="qitem-la-a"]')?.click(); await wait(1200);
    const text = host().textContent ?? "";
    check("A landed, then Decide unknown too: Check finds A's answer and says it, never 'wasn't sent'",
      !/wasn.t sent/.test(text) && /Already answered/.test(text) && /Green/.test(text), `picked ${!!picked}; sent ${answersSent.filter((x) => x.startsWith("qitem-la-a")).join(" ")}; ${text.replace(/\s+/g, " ").slice(0, 300)}`);
  } finally { answerTiming.recheckMs = recheck0; answerDelays.length = 0; unknownNext = 0; closedAs.clear(); landUnknown.clear(); data.items = []; }
  return out;
};
window.harnessReady = true;
