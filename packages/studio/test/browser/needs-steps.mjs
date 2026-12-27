// Needs you, five things a person meets on the page:
//   1. Two cards can share a ref: each card's chip copies a link to that card itself.
//   2. A on an open card comes back unknown; before its check the person picks the same option and presses Decide. That's a click: the card
//      closes where it is and no other card opens.
//   3. Undo on "Saved for later" refused: the line stays, saying why, with Undo to try again.
//   4. Grouped by workstream, a card answered by click leaves its line where the card was on the screen, inside its own group.
//   5. A card opened on an earlier visit, opened again on a new one (after leaving Needs you), scrolls into view.
//   6. A card on another machine: its copied link, opened after the card was saved for later, opens it in Saved for later.
import needs, { answerTiming } from "/web/places/needs/index.mjs";

const fx = await (await fetch("./needs-fixtures.json")).json();
const clone = (x) => JSON.parse(JSON.stringify(x));
const proto = clone(fx.seatListed).items[0];
const card = (id, n, extra = {}) => ({ ...clone(proto), id, title: `Card ${id}`, revision: "rev-1", parked: false, inTerminal: false, readOnly: false,
  createdAt: new Date(Date.UTC(2026, 10, 22, 0, 0, 59 - n)).toISOString(), reference: null, workstream: null, stream: null,
  ask: { intent: "decision", questions: [{ id: "q1", question: `Which for ${id}?`, options: [{ id: "g", label: "Green", recommended: true }, { id: "b", label: "Blue" }] }] }, ...extra });
const data = { ...clone(fx.seatListed), canAnswer: true, items: [], workstreams: [] };
const setAside = [], unknownFirst = new Set(), went = [], store = new Map();
let layerRefuseOnce = false, hrefBase = "";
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
    if (path.startsWith("/api/places/needs/items")) return /layer=(later|withdrawn)/.test(path) ? { ...clone(data), items: clone(setAside) }
      : /layer=/.test(path) ? { ...clone(data), items: [] } : clone(data);   // FYI, History and Your replies: none here
    if (path === "/api/places/needs/layer") {
      if (layerRefuseOnce) { layerRefuseOnce = false; return { ok: false, why: "Core is busy; try again in a moment." }; }
      if (opts.body.layer === "current") { const back = setAside.find((i) => i.id === opts.body.id); if (back) { setAside.splice(setAside.indexOf(back), 1); data.items.push(back); } }
      else { const it = byId(opts.body.id); if (it) setAside.push(it); data.items = data.items.filter((i) => i.id !== opts.body.id); }
      return { ok: true, id: opts.body.id, record: { layer: opts.body.layer } };
    }
    if (path.startsWith("/api/places/needs/answer")) {
      const it = byId(opts.body?.id); if (!it) return { ok: false, why: "gone" };
      if (unknownFirst.delete(it.id)) return { ok: false, status: 0, outcome: "unknown", why: "This machine isn't answering." };
      const done = { ...clone(it), open: false, ask: { ...clone(it.ask), answers: opts.body?.choices ?? {}, recorded: { by: { kind: "you", address: "owner@external" }, at: new Date().toISOString(), choices: opts.body?.choices ?? null } } };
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
    host().querySelector('[data-opt="qitem-dp-a"][data-q="q1"][data-o="g"]')?.click(); await wait(150);
    const decide = host().querySelector('[data-decide="qitem-dp-a"]');
    decide?.click(); await wait(1500);
    check("A unknown, then Decide by click: it's answered", !!decide && !byId("qitem-dp-a"), `Decide ${!!decide}, listed ${!!byId("qitem-dp-a")}`);
    check("A unknown, then Decide by click before A's check: no other card opens", !opensOther(goes, "qitem-dp-a") && current.open !== "qitem-dp-b", `open ${current.open}; went ${went.slice(goes).map(decodeURIComponent).join(" | ")}`);
    await wait(answerTiming.recheckMs);
  } finally { answerTiming.recheckMs = recheck0; }

  scene();
  // 3. Saved for later, then Undo refused.
  data.items = [card("qitem-ur-a", 1), card("qitem-ur-b", 2)];
  await open({ layer: "current", stream: "all", open: "" }); await wait(600);
  host().querySelector('[data-layer="later"][data-id="qitem-ur-a"]')?.click(); await wait(1200);
  const line0 = host().querySelector("[data-saved-line]");
  layerRefuseOnce = true;
  host().querySelector('[data-unlater="qitem-ur-a"]')?.click(); await wait(1200);
  const line1 = host().querySelector("[data-saved-line]");
  check("Saved for later: its line with Undo", !!line0, line0?.textContent ?? "no line");
  check("Undo refused: the line stays, says why, and Undo is there to try again", !!line1 && /Core is busy/.test(line1.textContent ?? "") && !!line1.querySelector('[data-unlater="qitem-ur-a"]:not([disabled])'),
    line1?.textContent ?? "no line");

  scene();
  // 4. Grouped by workstream: drawn A1, A2 | B1 (newest first is A1, B1, A2).
  data.workstreams = [{ id: "wa", name: "Alpha" }, { id: "wb", name: "Beta" }];
  data.items = [card("qitem-g-a1", 1, { workstream: "wa" }), card("qitem-g-b1", 2, { workstream: "wb" }), card("qitem-g-a2", 3, { workstream: "wa" })];
  await open({ layer: "current", stream: "all", open: "qitem-g-a1" }); await wait(800);
  const before = [...host().querySelectorAll(".hd[data-open], h3")].map((e) => e.getAttribute("data-open") ?? `[${e.textContent?.trim().slice(0, 12)}]`).join(",");
  host().querySelector('[data-opt="qitem-g-a1"][data-q="q1"][data-o="b"]')?.click(); await wait(150);
  host().querySelector('[data-decide="qitem-g-a1"]')?.click(); await wait(1500);
  const lineAt = host().querySelector('[data-line-for="qitem-g-a1"]');
  let next = lineAt?.nextElementSibling; while (next && !next.querySelector?.(".hd[data-open]")) next = next.nextElementSibling;
  check("grouped: a card answered by click leaves its line where it was, before the next card of its own group",
    !!lineAt && next?.querySelector(".hd[data-open]")?.getAttribute("data-open") === "qitem-g-a2", `${!!lineAt}; next ${next?.querySelector(".hd[data-open]")?.getAttribute("data-open")}; before ${before}; drawn ${[...host().querySelectorAll(".hd[data-open], [data-line-for], .nd-group, h2, h3")].map((e) => e.getAttribute("data-open") ?? e.getAttribute("data-line-for") ?? `[${e.textContent?.trim().slice(0, 12)}]`).join(",")}`);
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
  return out;
};
window.harnessReady = true;
