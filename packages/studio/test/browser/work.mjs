// The Work place drawn with lit-html: the sidebar's views, a view's table and an item page, against a fake ctx whose reads the
// test controls. Items come from Core-shaped rows through the server's own toItem, so the page meets what the host sends. A refresh is the
// shell calling sidebar() / main() again on the same element, which must update in place.
import place from "/web/places/work/index.mjs";
import { toItem } from "/server/places/lib/items.mjs";

const XSS = "<img src=x onerror=alert(1)>";
const who = { person: { entityId: "owner" }, people: [{ id: "owner", name: "Local Owner" }], agents: new Set(["lead@team", "builder@team"]) };
const row = (n, extra = {}) => ({ qitemId: `qitem-20261122000000-${String(n).padStart(16, "0")}`, state: "in-progress", sourceSession: "lead@team",
  destinationSession: "builder@team", summary: `Item ${n}`, body: `The body of item ${n}.`, tags: ["project:demo"], tsUpdated: "2026-11-22T01:00:00Z", ...extra });
const H = {
  rows: [row(1), row(2, { summary: `A title with markup ${XSS}` }), row(3, { state: "pending", destinationSession: "owner@external" })],
  // As local Core records it: the picked person's answer, with an empty recordedIdentity.
  decided: row(9, { state: "done", destinationSession: "owner@external", summary: "Pick a colour", humanIntent: "decision",
    answers: [{ by: "owner@external", text: "Green", at: "2026-11-22T01:05:00Z", recordedIdentity: {} }] }),
  views: { "in-flight": 3, "needs-you": 1, done: 0, "not-in-a-slice": 3 },
  reads: [],
};
const items = () => H.rows.map((r) => toItem(r, { who })).filter(Boolean);
let treeAsks = 0;
const ctx = () => {
  const c = { workspace: "harness", lead: "lead@team", went: [],
    href: (t) => (t.work ? `/work/${Object.entries(t.work).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}` : t.item ? `/work/item/${t.item}` : t.needs ? `/needs?open=${t.needs.open}` : t.agent ? `/agents/${t.agent}` : "/"),
    go: (to, opts) => c.went.push([to, opts?.replace === true]), askAbout: () => {},
    store: { get: (k, d) => d, set: () => {} } };
  c.api = async (path) => {
    H.reads.push(path);
    if (path === "/api/places/work/tree") { treeAsks++; return { ok: true, tree: { views: { ...H.views }, workstreams: [], projects: [], agents: [{ id: "builder@team", name: "builder", count: 2 }] } }; }
    if (path === "/api/studio/network/sent") return { ok: false, status: 404 };
    if (path === "/api/places/work/projects") return { ok: true, projects: [] };
    if (path.startsWith("/api/places/work/list")) return { ok: true, items: items() };
    if (path.startsWith("/api/places/work/item/")) {
      const id = decodeURIComponent(path.split("?")[0].split("/").pop()), r = [...H.rows, H.decided].find((x) => x.qitemId === id);
      return r ? { ok: true, item: toItem(r, { who }), history: [{ state: "pending", at: "2026-11-22T01:00:00Z" }, { state: r.state, at: "2026-11-22T01:05:00Z" }] } : { ok: false, why: "This item isn't available here." };
    }
    if (path.startsWith("/api/places/work/home/")) return { home: decodeURIComponent(path.split("/").pop()) === H.rows[2].qitemId ? "needs" : "work", layer: "current" };
    return { ok: false, why: "not in this harness" };
  };
  return c;
};
const $ = (sel, root = document) => root.querySelector(sel), $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const side = () => $("#side"), main = () => $("#main");
const trs = () => $$("#main table tbody tr[data-item]");

window.harness = { H };
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  side().replaceChildren(); main().replaceChildren();
  let ctrl = new AbortController(), c = ctx();

  // 1. The sidebar's views.
  await place.sidebar(side(), { view: "in-flight" }, c, ctrl.signal);
  const viewLink = (v) => $$("#side a.or-tree-item").find((a) => a.getAttribute("href") === c.href({ work: { view: v } }));
  check("the sidebar lists the views", ["in-flight", "needs-you", "done", "not-in-a-slice"].every((v) => viewLink(v)), $$("#side a.or-tree-item").map((a) => a.textContent.trim()).join("|"));
  check("no Sent to network agents view without the network module", !$$("#side a.or-tree-item").some((a) => a.textContent.includes("Sent to network agents")));
  check("In flight carries its count and is current", viewLink("in-flight")?.querySelector(".or-tree-count")?.textContent === "3" && viewLink("in-flight").getAttribute("aria-current") === "page");
  check("By agent lists the builder", $$("#side a.or-tree-item").some((a) => a.textContent.includes("builder")));
  const inflight = viewLink("in-flight"); inflight.dataset.mark = "kept";
  H.views["in-flight"] = 4; c = ctx();
  await place.sidebar(side(), { view: "in-flight" }, c, ctrl.signal);
  check("a refresh keeps the view links and updates the count", viewLink("in-flight") === inflight && inflight.dataset.mark === "kept" && inflight.querySelector(".or-tree-count")?.textContent === "4", inflight.querySelector(".or-tree-count")?.textContent);

  // 1b. "+ New view" asks the person's lead by the name the roster gives it: with the kernel's Advisor as lead, "ask Advisor…" (its pod's
  // name, never the address or a title); with no roster answer, just "+ New view…".
  {
    const k = ctx(); k.lead = "advisor-lead@kernel"; const base = k.api;
    k.api = async (p) => (p === "/api/studio/agents" ? { agents: [{ id: "advisor-lead@kernel", name: "Advisor", app: "claude" }] } : base(p));
    await place.sidebar(side(), { view: "in-flight" }, k, ctrl.signal);
    const nv = $("#side a.wk-newview");
    check("+ New view asks the Advisor by name", nv?.textContent.trim() === "+ New view: ask Advisor…" && nv.getAttribute("href") === "/agents/advisor-lead@kernel", nv?.outerHTML);
    const bare = ctx(); bare.lead = "advisor-lead@kernel";
    await place.sidebar(side(), { view: "in-flight" }, bare, ctrl.signal);
    check("+ New view with no roster answer names nobody", $("#side a.wk-newview")?.textContent.trim() === "+ New view…", $("#side a.wk-newview")?.outerHTML);
    await place.sidebar(side(), { view: "in-flight" }, c, ctrl.signal);
  }

  // 2. A view's table.
  await place.main(main(), { view: "in-flight" }, c, ctrl.signal);
  check("the table has a row per item", trs().length === H.rows.length, trs().length);
  check("a title with markup draws as text", !$("#main img[src='x']") && main().textContent.includes(XSS));
  check("an open item addressed to you reads you", !!trs()[2] && $$("b", trs()[2]).some((b) => b.textContent === "you"), trs()[2]?.textContent.slice(0, 120));
  const first = trs()[0]; first.dataset.mark = "kept";
  H.rows = [...H.rows.map((r, i) => (i === 0 ? { ...r, state: "blocked" } : r)), row(4)];
  c = ctx(); await place.main(main(), { view: "in-flight" }, c, ctrl.signal);
  check("a newer read adds its row", trs().length === 4, trs().length);
  check("rows update in place (same nodes)", trs()[0] === first && first.dataset.mark === "kept");
  check("a changed state shows in the same row", /Blocked|Waiting/i.test(first.textContent), first.textContent.slice(0, 160));

  // 3. An ended item's Who.
  H.rows = [...H.rows, H.decided];
  c = ctx(); await place.main(main(), { view: "done" }, c, ctrl.signal);
  const done = trs().find((t) => t.dataset.item === H.decided.qitemId);
  check("an ended item answered by the picked person reads 'as you · answered'", !!done && /as\s*you\s*·\s*answered/.test(done.textContent.replace(/\s+/g, " ")), done?.textContent.replace(/\s+/g, " ").slice(0, 200));
  check("never 'someone' for that answer", !!done && !/someone/.test(done.textContent));

  // 4. An item page.
  ctrl.abort(); ctrl = new AbortController(); main().replaceChildren();
  c = ctx(); await place.main(main(), { item: H.decided.qitemId }, c, ctrl.signal);
  check("the item page shows its title", $("#main h1.v2-title")?.textContent === "Pick a colour", $("#main h1.v2-title")?.textContent);
  check("its recorded answer names the picked person", /Green/.test(main().textContent) && /as you/.test($("#main section[aria-label='Recorded answer']")?.textContent ?? ""), $("#main section[aria-label='Recorded answer']")?.textContent);
  check("its history draws its steps", $$("#main .hist .ev3").length >= 1, $$("#main .hist .ev3").length);
  const qid = $("#main [data-qid]"); qid?.click();
  check("Item id asks the page to redraw (kept in the URL)", c.went.length === 1 && c.went[0][1] === true, JSON.stringify(c.went));
  ctrl.abort(); ctrl = new AbortController();
  c = ctx(); await place.main(main(), { item: H.rows[2].qitemId }, c, ctrl.signal);
  check("an item in your Needs you opens there (replace)", c.went.length === 1 && c.went[0][0].startsWith("/needs") && c.went[0][1] === true, JSON.stringify(c.went));
  ctrl.abort(); ctrl = new AbortController(); main().replaceChildren();
  c = ctx(); await place.main(main(), { item: "qitem-20261122000000-0000000000000077" }, c, ctrl.signal);
  check("an item that can't be read says why", main().textContent.includes("This item isn't available here."));
  ctrl.abort();
  return out;
};
window.harnessReady = true;
