// Live inside Work, in a real page: Calm and Live are the same page at each level (All work's Missions table, a project's Rows, a mission's
// step board), with the level line above the title, Calm / Live and By step / By agent, requests as pieces on their slice, the time bar in
// Live, and a card that glides to its new step when the mission's records say it moved. Nothing here talks to a daemon.
import work from "/web/places/work/index.mjs";
import { makeRouter } from "/web/shell/router.mjs";
import { snap, glide } from "/web/places/work/live-work.mjs";

const $ = (sel, root = document) => root.querySelector(sel), $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const text = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
// A stand-in Agents place: the sidebars link an agent to its page, as in Studio.
const R = makeRouter([work, { id: "agents", href: (t) => `/${encodeURIComponent(t.agent)}` }]);
const NOW = Date.now(), iso = (minAgo) => new Date(NOW - minAgo * 60_000).toISOString();
const maker = { kind: "agent", name: "maker1@bakery", address: "maker1@bakery" }, rev = { kind: "agent", name: "reviewer@bakery", address: "reviewer@bakery" };
// The menu is proven today; last night it was being built (the replay's log, MENU, says so; today's records never stand in for it).
const slices = (moved = false) => [
  { key: "01-menu", id: "m1.1", title: "Menu page with prices, allergens and the seasonal specials board", scope: { total: 2, paired: 2 }, run: {} },
  { key: "02-orders", id: "m1.2", title: "Online orders", run: { open: 2, owner: moved ? rev : maker }, ...(moved ? { reviewLinked: true } : { stage: { key: "build", label: "Building" } }) },
  { key: "03-hours", id: "m1.3", title: "Opening hours, holiday closures and the note customers see when the shop shuts early for a private event or a stock count", run: { open: 1, owner: rev }, reviewLinked: true },
  { key: "04-photos", id: "m1.4", title: "Photos", run: {} },
];
const mission = (moved) => ({ id: "site", project: "bakery", title: "New website", intent: "A site customers can order from.", workshape: "sdlc", ok: true, slices: slices(moved) });
const second = { id: "flyers", project: "bakery", title: "Spring flyers", workshape: "sdlc", ok: true, slices: [{ key: "01-draft", id: "f.1", title: "Draft", run: { open: 1, owner: maker } }] };
const service = { id: "support", project: "bakery", title: "Customer emails", workshape: "service", ok: true, slices: [] };
const ev = (seq, type, o) => ({ seq, type, project: "bakery", createdAt: iso(o.ago ?? 60), qitemId: o.id, ...o });
const OPEN = [
  ev(1, "queue.created", { id: "q1", ago: 300, sourceSession: "lead@bakery", destinationSession: "maker1@bakery", summary: "Build the cart", mission: "site", slice: "02-orders" }),
  ev(2, "queue.created", { id: "q2", ago: 200, sourceSession: "lead@bakery", destinationSession: "maker1@bakery", summary: "Payment page", mission: "site", slice: "02-orders" }),
  ev(3, "queue.created", { id: "q3", ago: 90, sourceSession: "maker1@bakery", destinationSession: "reviewer@bakery", summary: "Review hours", mission: "site", slice: "03-hours" }),
  ev(4, "queue.created", { id: "q4", ago: 30, sourceSession: "lead@bakery", destinationSession: "maker1@bakery", summary: "Tidy the inbox", mission: null, slice: null }),
  // No title; and one blocked for weeks on something else (on hold: never moving or stuck); one in the mission but no slice.
  ev(6, "queue.created", { id: "q6", ago: 40, sourceSession: "lead@bakery", destinationSession: "maker1@bakery", summary: null, mission: "site", slice: "02-orders" }),
  ev(7, "queue.created", { id: "q7", ago: 40_000, sourceSession: "lead@bakery", destinationSession: "maker1@bakery", summary: "Waiting on the payment provider's approval", mission: "site", slice: "03-hours" }),
  { type: "queue.updated", qitemId: "q7", createdAt: iso(39_000), fromState: "pending", toState: "blocked", opening: true },
  ev(8, "queue.created", { id: "q8", ago: 20, sourceSession: "lead@bakery", destinationSession: "maker1@bakery", summary: "Pick a domain name", mission: "site", slice: null }),
  // The open read's snapshot says an in-progress request is claimed (server/live.mjs open).
  { type: "queue.claimed", qitemId: "q1", createdAt: iso(250), destinationSession: "maker1@bakery", opening: true },
];
// With the replay's steps (ctx.steps): a service's request, and one that woke a quiet mission a minute ago.
const NIGHT = [ev(9, "queue.created", { id: "q9", ago: 1, sourceSession: "lead@bakery", destinationSession: "maker1@bakery", summary: "Answer a customer", mission: "support", slice: null }),
  ev(10, "queue.created", { id: "q10", ago: 1, sourceSession: "lead@bakery", destinationSession: "maker1@bakery", summary: "Draft the flyer", mission: "flyers", slice: "01-draft" })];
const PAGE = [ev(5, "queue.claimed", { id: "q1", ago: 250, destinationSession: "maker1@bakery" })];
// The replay's log for the menu: asked of maker1 before the night began, claimed, finished a minute ago.
const MENU = [ev(11, "queue.created", { id: "q11", ago: 30 * 60, sourceSession: "lead@bakery", destinationSession: "maker1@bakery", summary: "Build the menu page", mission: "site", slice: "01-menu", gates: [] }),
  ev(12, "queue.claimed", { id: "q11", ago: 29 * 60, destinationSession: "maker1@bakery" }),
  ev(13, "queue.updated", { id: "q11", ago: 1, fromState: "in-progress", toState: "done", actorSession: "maker1@bakery" })];

function makeCtx() {
  const ctx = { reads: [], href: R.href, go: () => {}, lead: "lead@bakery", has: () => false, refreshSidebar: () => {}, moved: false };
  ctx.api = async (path) => {
    ctx.reads.push(path);
    if (path === "/api/places/work/tree") return { ok: true, tree: { projects: [{ id: "bakery", title: "Bakery" }] } };
    if (path === "/api/places/work/projects") return { ok: true, projects: ["bakery"] };
    if (path.startsWith("/api/places/work/plan?") && path.includes("missions=1")) return { ok: true, title: "Bakery", missions: [mission(ctx.moved), second, service] };
    if (path.startsWith("/api/places/work/plan?")) return { ok: true, itemsKnown: true, mission: { ...mission(ctx.moved) }, slices: slices(ctx.moved), items: [] };
    if (path.startsWith("/api/places/work/list?")) return { ok: true, items: [], bookkeeping: [] };
    if (path === "/api/live/open") return { events: ctx.steps ? [...OPEN, ...NIGHT] : OPEN };
    // Core's stuck judgement (the host's stuckOf over Core's pickup): the payment page is unclaimed past its backstop.
    if (path === "/api/live/stuck") return { stuck: { q2: { kind: "unclaimed", since: iso(200) } }, at: iso(0), more: false };
    if (path.startsWith("/api/live/page?")) return { events: path.includes("since=") ? (ctx.steps ? [...PAGE, ...MENU] : PAGE) : [], more: false, next: 5 };
    if (path === "/api/studio/agents") return { agents: [] };
    if (path === "/api/places/machines/") return { ok: true, machines: [] };
    return { ok: true };
  };
  return ctx;
}
// One fake stream for the page (web/live.mjs liveClient reads window.EventSource).
const streams = [];
class FakeES { constructor(u) { this.u = u; this.l = {}; streams.push(this); setTimeout(() => this.l.status?.({ data: JSON.stringify({ status: "up" }) }), 10); } addEventListener(t, f) { this.l[t] = f; } close() { this.closed = true; } }
window.EventSource = FakeES;

window.harness = {};
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  const show = async (r, ctx = makeCtx()) => { const ctrl = new AbortController(); window.__ctrl?.abort(); window.__ctrl = ctrl; await work.main($("#main"), r, ctx, ctrl.signal); await wait(120); return ctx; };

  // A mission, Calm: today's page, the line above its title, the switches, pieces on each card.
  await show({ mission: "site", project: "bakery" });
  check("the level line names every level, this one marked", /Workspace\s*All work.*Project\s*bakery.*Mission\s*New website.*Slice.*Request/.test(text($(".lw-lad"))) && $(".lw-lad [aria-current=page]")?.textContent.includes("New website"), text($(".lw-lad")));
  check("Calm / Live and Rows / Board / Diagram keep the level; Board is the mission's own", $("[data-lw-mode=live]")?.getAttribute("href")?.includes("/work/mission/site?project=bakery&live=1") && $("[data-lw-as=diagram]")?.getAttribute("href")?.includes("as=diagram") && $("[data-lw-as=board]")?.getAttribute("aria-pressed") === "true", $("[data-lw-mode=live]")?.getAttribute("href"));
  check("Calm keeps today's slices table", $("table.wk-slices") && !$(".lw-feed"));
  // The sentence under the title: worked on and waiting, what's stuck and for whom, what's on hold; Calm adds the link that opens Live.
  const say = text($("[data-lw-say]"));
  check("calm Work's sentence: worked on, waiting, stuck, and the one on hold apart", /1 request is being worked on and 4 are waiting\./.test(say) && /1 is stuck\./.test(say) && /1 more is on hold\./.test(say) && $("[data-lw-watch]"), say);
  check("it names the stuck request and whom it waits for, as Core judges it", /“Payment page” has waited 3 h for maker1; nobody has picked it up\./.test(say), say);
  check("the sentence sits under the mission's title", $("[data-lw-under] .lw-under [data-lw-say]") && $("h2.t")?.compareDocumentPosition($("[data-lw-say]")) & Node.DOCUMENT_POSITION_FOLLOWING, !!$("[data-lw-under] .lw-under"));
  check("a board card names its agent by short name, the address in its title", [...document.querySelectorAll(".wk-bmeta")].some((x) => x.textContent.trim() === "maker1" && x.title === "maker1@bakery"), [...document.querySelectorAll(".wk-bmeta")].map((x) => `${x.textContent.trim()}|${x.title}`).join(","));
  const orders = $(".wk-bcard[data-step-slice='02-orders']");
  check("the board card carries its requests as pieces (one claimed, two waiting, one untitled)", orders && $$(".lw-pcs i", orders).length === 3 && $(".lw-pcs i.claim", orders), orders?.innerHTML.slice(0, 300));
  check("a request blocked for weeks is on hold, never late", $(".wk-bcard[data-step-slice='03-hours'] .lw-pcs i.hold") && !$(".wk-bcard[data-step-slice='03-hours'] .lw-pcs i.late"), $(".wk-bcard[data-step-slice='03-hours']")?.innerHTML.slice(-300));
  check("its card stands in Building", orders?.closest("[data-step]")?.dataset.step === "building", orders?.closest("[data-step]")?.dataset.step);
  check("no time bar in Calm", !$(".lw-tm"));

  // The same mission, Live: the time bar, and the card glides to In review when its records move.
  const ctx = await show({ mission: "site", project: "bakery", live: true });
  await wait(200);
  check("Live adds the time bar", $(".lw-tm") && $("[data-lw-play]"), $(".lw-tmw")?.innerHTML.slice(0, 200));
  $("[data-lw-now]")?.click(); await wait(50);
  check("Now goes live", /Live/.test(text($(".lw-clk"))), text($(".lw-clk")));
  ctx.moved = true;
  streams.at(-1)?.l.batch?.({ data: JSON.stringify([ev(9, "queue.created", { id: "q9", ago: 0, sourceSession: "maker1@bakery", destinationSession: "reviewer@bakery", summary: "Review the cart", mission: "site", slice: "02-orders" })]) });
  await wait(1_900);
  const moved = $(".wk-bcard[data-step-slice='02-orders']");
  check("a step change in its records moves the card to In review", moved?.closest("[data-step]")?.dataset.step === "review", moved?.closest("[data-step]")?.dataset.step);
  check("and the new request shows as a piece on it", $$(".lw-pcs i", moved).length === 4, $$(".lw-pcs i", moved).length);
  const feed = $$(".lw-feed [data-lw-slice]").map((tr) => tr.dataset.lwSlice);
  check("Live: the slices table is the feed, the slice something just happened on first", feed[0] === "bakery/site/02-orders" && /maker1.*asked.*reviewer/.test(text($(".lw-feed [data-lw-slice]"))), feed.join(",") + " | " + text($(".lw-feed [data-lw-slice]")));
  const side = () => { const a = $(".lw-work")?.getBoundingClientRect(), b = $(".lw-side")?.getBoundingClientRect(); return a && b ? (b.left >= a.right - 1 ? "right" : b.top >= a.bottom - 1 ? "below" : "?") : "none"; };
  const want = innerWidth >= 1410 ? "right" : "below";
  check(`Live: the mission's feed is ${want} at this width (the one width for every level)`, side() === want, `${innerWidth}: ${side()}`);
  check("and the page has no second slices table in Live", !$(".lw-work table.wk-slices"));
  // A request in no slice is a row of its own, under its mission; in Live only what something happened to is listed; no title says so.
  check("the feed lists a request in no slice, under its mission", /Pick a domain name/.test(text($(".lw-feed [data-lw-req='q8']"))) && /New website/.test(text($(".lw-feed [data-lw-req='q8']"))), text($(".lw-feed")).slice(0, 300));
  check("and leaves out work in another mission, or in none, on a mission's page", !$(".lw-feed [data-lw-req='q4']"), text($(".lw-feed")).slice(0, 200));
  check("in Live, a slice nothing happened to isn't listed", !$(".lw-feed [data-lw-slice='site/04-photos']") && !/Nothing has happened here yet/.test(text($(".lw-feed"))), $$(".lw-feed [data-lw-slice]").map((x) => x.dataset.lwSlice).join(","));
  check("a request with no title reads 'an untitled request'", !/“a request”/.test(text($(".lw-feed"))), text($(".lw-feed")).slice(0, 300));

  // A time bar at Now must distinguish a live wire from a disconnected one, and recover on that same page.
  streams.at(-1)?.l.status?.({ data: JSON.stringify({ status: "down" }) }); await wait(250);
  check("the time bar says it is reconnecting when the stream drops", /Not live: reconnecting/.test(text($(".lw-tm"))), text($(".lw-tm")));
  streams.at(-1)?.l.status?.({ data: JSON.stringify({ status: "up" }) }); await wait(250);
  check("the time bar returns to Live after the stream recovers", /Live/.test(text($(".lw-clk"))) && !/reconnecting/.test(text($(".lw-tm"))), text($(".lw-tm")));

  // A busy stream must not postpone a real record change until every request stops arriving.
  ctx.moved = false; let burst = 0;
  const traffic = setInterval(() => streams.at(-1)?.l.batch?.({ data: JSON.stringify([ev(1_000 + ++burst, "queue.created", { id: `busy${burst}`, ago: 0, sourceSession: "maker1@bakery", destinationSession: "reviewer@bakery", mission: "site", slice: "02-orders" })]) }), 100);
  try {
    await wait(2_200);
    check("records refresh while requests keep arriving", $(".wk-bcard[data-step-slice='02-orders']")?.closest("[data-step]")?.dataset.step === "building", $(".wk-bcard[data-step-slice='02-orders']")?.closest("[data-step]")?.dataset.step);
  } finally { clearInterval(traffic); }

  // A project: Rows, one line per slice across the steps; services; the unfiled line.
  await show({ project: "bakery" });
  const rows = $$(".lw-row[data-lw-slice]");
  check("Rows: a line per slice that's moving or planned (closed and paused fold away)", rows.length === 5, rows.map((r) => r.dataset.lwSlice).join(","));
  const step = (k) => getComputedStyle($(`.lw-row[data-lw-slice='${k}']`)).getPropertyValue("--c").trim();
  check("each at its step: proven 4, building 1, review 2, planned 0", step("site/01-menu") === "4" && step("site/02-orders") === "1" && step("site/03-hours") === "2" && step("site/04-photos") === "0", ["site/01-menu", "site/02-orders", "site/03-hours", "site/04-photos"].map(step).join(","));
  check("work in no mission or service is one line", /Not in a mission or service/.test(text($(".lw-unf"))), text($(".lw-unf")));
  check("Rows: the agent's name rides beside its slice's marker, no column of its own", $(".lw-row[data-lw-slice='site/02-orders'] .lw-tr .lw-who")?.textContent.trim() === "maker1" && !$(".lw-cols > span:nth-child(3)"), $(".lw-row[data-lw-slice='site/02-orders']")?.innerHTML.slice(0, 200));
  check("no row spills past the page", rows.every((r) => r.scrollWidth <= r.clientWidth + 1), rows.map((r) => `${r.scrollWidth}/${r.clientWidth}`).join(" "));

  check("the project's slices table: five, then Show all", $$(".lw-feed tbody tr").length === 5 && /Show all 5/.test(text($(".lw-feed"))) === false, $$(".lw-feed tbody tr").length);
  await show({ project: "bakery", live: true }); await wait(300);
  check("a project in Live: the time bar under the title, as wide as the work", (() => { const b = $(".lw-tm")?.getBoundingClientRect(), w = $(".lw-work .v2-page")?.getBoundingClientRect(), h = $(".v2-title")?.getBoundingClientRect(); return b && w && h && b.top > h.top && b.width >= w.width - 80; })(), JSON.stringify([$(".lw-tm")?.getBoundingClientRect().width, $(".lw-work .v2-page")?.getBoundingClientRect().width, innerWidth]));
  check(`a project in Live: the feed ${innerWidth >= 1410 ? "right" : "below"}, the same as the mission`, side() === (innerWidth >= 1410 ? "right" : "below"), `${innerWidth}: ${side()}`);

  // Board: each mission a row of five step columns.
  await show({ project: "bakery", as: "board" });
  check("Board: a project's slices by step, each mission a row", $(".lw-bd .lw-bc[data-step=review] [data-lw-slice='site/03-hours']") && $(".lw-bd .lw-bc[data-step=proven] [data-lw-slice='site/01-menu']"), $(".lw-bd")?.innerHTML.slice(0, 200));
  await show({ mission: "site", project: "bakery", as: "rows" });
  check("a mission in Rows: its slices as lines", $$(".lw-row[data-lw-slice^='site/']").length === 4 && !$(".wk-board"), $$(".lw-row").length);

  // Diagram.
  await show({ project: "bakery", as: "diagram" });
  const ag = $$(".lw-ab").map((a) => a.dataset.lwAgent);
  check("the Diagram: slices under who has them (maker1, reviewer, Not started, Done)", ["maker1", "reviewer", "~none", "~done"].every((k) => ag.includes(k)), ag.join(","));
  check("reviewer stands under In review", $(".lw-ab[data-lw-agent=reviewer]")?.closest("[data-step]")?.dataset.step === "review", $(".lw-ab[data-lw-agent=reviewer]")?.closest("[data-step]")?.dataset.step);

  // All work, Live: the Missions table with what's moving.
  await show({ missions: "all", live: true }); await wait(400); $("[data-lw-now]")?.click(); await wait(300);
  check("All work Live: the Missions table with a Moving column", $("table.wk-missions") && /Moving/.test(text($("table.wk-missions thead"))), text($("table.wk-missions thead")));
  check("the website's row shows its 5 moving requests (not the one on hold)", $$("tr[data-mission=site] .lw-pcs i").length === 5, $$("tr[data-mission=site] .lw-pcs i").length);
  // All work in the replay: a mission's row is the moment shown (its slices then, no flags, its last move by the clock); Now brings today's.
  { const c = makeCtx(); c.steps = true; await show({ missions: "all", live: true }, c); await wait(400);
    const bar = $(".lw-bar"); bar.value = "0"; bar.dispatchEvent(new Event("input", { bubbles: true })); await wait(450);
    const row = text($("tr[data-mission=site]"));
    check("All work in the replay: a mission's row is that moment, not today's (no Proven, no flags)", /Playing back/.test(text($(".lw-clk"))) && !/Proven|stuck|needs? you/.test(row) && /—/.test(row), row);
    $("[data-lw-now]").click(); await wait(300);
    check("and Now brings today's row back", /Proven/.test(text($("tr[data-mission=site]"))), text($("tr[data-mission=site]"))); }
  // The workspace (the sidebar's top row): each mission a line, each slice a block in its step, its open requests as dots; the feed beside it.
  await show({ workspace: "all" });
  check("the workspace: a line per mission, a block per slice in its step", $$(".lw-wl[data-lw-mission]").length === 2 && $(".lw-wc[data-step=review] [data-lw-slice='site/03-hours']") && $(".lw-wc[data-step=proven] [data-lw-slice='site/01-menu']"), $$(".lw-wl").length);
  check("a slice's dots are its open requests", $$("[data-lw-slice='site/02-orders'] .lw-ds i").length === 3 && $("[data-lw-slice='site/02-orders'] .lw-ds i.claim"), $$("[data-lw-slice='site/02-orders'] .lw-ds i").length);
  check("each mission line has a No slice spot for its work in no slice", /No slice/.test(text($(".lw-wl[data-lw-mission=site] .lw-nos"))) && $$(".lw-wl[data-lw-mission=site] .lw-nos .lw-ds i").length === 1, text($(".lw-wl[data-lw-mission=site]")));
  // At a wide window, where the headings show: a page of its own in a frame, since this window may be narrow.
  const wide = document.createElement("iframe"); wide.style.cssText = "width:1440px;height:900px;border:0"; wide.src = "./work-live.html?show=workspace"; document.body.append(wide);
  for (let i = 0; i < 100 && !wide.contentDocument?.querySelector(".lw-nos .lw-ds i"); i++) await wait(50);
  const lines = [...wide.contentDocument.querySelectorAll(".lw-wl")].filter((l) => l.querySelector(".lw-five") && !l.closest(".lw-quiet")).map((l) => [...l.querySelectorAll(".lw-five > *")].map((x) => Math.round(x.getBoundingClientRect().left)).join(","));
  check("a mission's steps stand under their headings beside its work in no slice", lines.length >= 2 && !lines[0].startsWith("0,") && lines.every((x) => x === lines[0]) && wide.contentDocument.querySelector(".lw-wh .lw-nos"), lines.join(" | "));
  wide.remove();
  check("the workspace's sentence keeps the page's margin", Math.round($(".lw-under").getBoundingClientRect().left) === Math.round($("h2.lw-wst").getBoundingClientRect().left), `${$(".lw-under").getBoundingClientRect().left} ${$("h2.lw-wst").getBoundingClientRect().left}`);
  check("a mission with nothing in the last day folds into a count", /1 quiet mission/.test(text($(".lw-quiet summary"))) && $(".lw-quiet [data-lw-mission=flyers]"), text($(".lw-quiet summary")));
  check("a long slice name takes two lines, not one cut short", (() => { const t = $("[data-lw-slice='site/03-hours']")?.closest(".lw-wc") ? $(".lw-feed a[href*='03-hours']") : null; return !t || getComputedStyle(t).webkitLineClamp === "2"; })(), "");
  check("the feed sits beside the work on a wide window", (() => { const a = $(".lw-work")?.getBoundingClientRect(), b = $(".lw-side")?.getBoundingClientRect(); return innerWidth < 1280 || (a && b && b.left >= a.right - 1); })(), `${innerWidth}`);
  check("the level line starts at the workspace", $(".lw-lad [aria-current=page]") && /Workspace/.test(text($(".lw-lad [aria-current=page]"))), text($(".lw-lad")));
  const capped = makeCtx(), ordinary = capped.api;
  capped.api = (p) => p === "/api/live/open" ? Promise.resolve({ events: OPEN, more: true }) : ordinary(p);
  await show({ project: "bakery" }, capped);
  check("Calm says when its open snapshot is incomplete and doesn't give a complete moving count", /Some open requests aren't shown\./.test(text($(".lw-under"))) && !$("[data-lw-say]"), text($(".lw-under")));
  await show({ project: "bakery", live: true }, capped); await wait(250);
  check("Live also says when its open snapshot is incomplete", /Some open requests aren't shown\./.test(text($(".lw-under"))), text($(".lw-under")));
  // The replay: drag the time bar back and the slices stand where the log puts them then; Now brings them back, gliding.
  for (const [what, route, where] of [["a mission's board", { mission: "site", project: "bakery", live: true }, (s) => $(`.wk-bcol[data-step=${s}] [data-step-slice='01-menu']`)], ["the workspace", { workspace: "all", live: true }, (s) => $(`.lw-wc[data-step=${s}] [data-lw-slice='site/01-menu']`)],
    ["a project's Rows", { project: "bakery", live: true }, (s) => $(".lw-row[data-lw-slice='site/01-menu']")?.getAttribute("style") === `--c:${s === "building" ? 1 : 4}`]]) {
    const c = makeCtx(); c.steps = true; await show(route, c); await wait(400);
    const bar = $(".lw-bar"); bar.value = "0"; bar.dispatchEvent(new Event("input", { bubbles: true })); await wait(450);
    const then = !!where("building"), lines = () => $$(".lw-wl[data-lw-mission]").filter((l) => !l.closest(".lw-quiet")).map((l) => l.dataset.lwMission).join(","), was = lines();
    $("[data-lw-now]").click(); await wait(450);
    if (what === "the workspace") { check("every line keeps its place while the night plays", was === lines() && was.includes("flyers"), `${was} | ${lines()}`);
      check("a service's request goes by the service's name in the feed", /Customer emails/.test(text($(".lw-feed [data-lw-req='q9']"))), text($(".lw-feed [data-lw-req='q9']"))); }
    check(`the replay puts a slice back where it stood (${what}), and Now brings it home`, then && !!where("proven"), `then ${then}, now ${!!where("proven")}`);
    if (what !== "a project's Rows") check(`it glides there (${what})`, where("proven")?.getAnimations().length > 0, "");
  }
  // The night plays once per tab: after Now, another level opens at Now, not the night again; a moment the person stopped on stays put
  // when the view changes.
  { await show({ project: "bakery", live: true }); await wait(300);
    check("after Now, another level opens at Now, not the night again", /Live/.test(text($(".lw-clk"))) && !$("[data-lw-play]"), text($(".lw-clk")));
    const bar = $(".lw-bar"); bar.value = "300"; bar.dispatchEvent(new Event("input", { bubbles: true })); await wait(300);
    const at = text($(".lw-clk"));
    await show({ project: "bakery", live: true, as: "board" }); await wait(300);
    check("a moment the person stopped on stays put when the view changes", /Playing back/.test(at) && text($(".lw-clk")) === at && !!$("[data-lw-now]"), `${at} | ${text($(".lw-clk"))}`);
    $("[data-lw-now]").click(); await wait(200); }
  // Paused at the present (dragged to the end) is still a moment of the log, not Now: the menu, finished a minute ago, stands In QA (proof
  // is never shown for a past moment), not in today's Proven; Now brings today's step back.
  { const c = makeCtx(); c.steps = true; await show({ mission: "site", project: "bakery", live: true }, c); await wait(400);
    const bar = $(".lw-bar"); bar.value = "1000"; bar.dispatchEvent(new Event("input", { bubbles: true })); await wait(450);
    const col = (s) => $(`.wk-bcol[data-step=${s}] [data-step-slice='01-menu']`), paused = !!col("qa") && !col("proven"), said = `paused: qa ${!!col("qa")}, proven ${!!col("proven")}`;
    const pastSay = text($("[data-lw-say]"));
    check("a past moment says nothing about stuck: no record says what Core judged then", !/stuck/.test(pastSay), pastSay);
    $("[data-lw-now]").click(); await wait(450);
    check("a moment less than a minute ago comes from the log, not today's records; Now is today's", paused && !!col("proven"), `${said}; Now: proven ${!!col("proven")}`); }
  // At replay speed a highlight ends with its move, or most slices would glow at once; in Live it stays a moment longer.
  const lane = document.createElement("div"); lane.innerHTML = "<i data-lw-slice='a' style='position:absolute;left:0'>a</i><i data-lw-slice='b' style='position:absolute;left:0'>b</i>"; document.body.append(lane);
  const from = snap(lane, "data-lw-slice"); for (const e of lane.children) e.style.left = "90px";
  glide(lane, "data-lw-slice", from, { only: new Set(["a"]), fast: true }); glide(lane, "data-lw-slice", from, { only: new Set(["b"]) });
  const lit = () => $$(".hot", lane).map((e) => e.textContent).join(""), first = lit(); await wait(950);
  check("a highlight is short at replay speed and longer in Live", first === "ab" && lit() === "b", `${first} then ${lit()}`); lane.remove();
  // Agents: the workspace's second view; a project's fourth; the Diagram only where slices have recorded steps.
  await show({ workspace: "all", live: true }); await wait(400); $("[data-lw-now]")?.click(); await wait(300);
  check("the workspace's feed lists work in no mission, saying so", /Tidy the inbox/.test(text($(".lw-feed [data-lw-req='q4']"))) && /Not in a mission/.test(text($(".lw-feed [data-lw-req='q4']"))), text($(".lw-feed")).slice(0, 300));
  check("a request in no slice names itself once, not again in its sentence", (text($(".lw-feed [data-lw-req='q4']")).match(/Tidy the inbox/g) ?? []).length === 1, text($(".lw-feed [data-lw-req='q4']")));
  check("the time bar's marks stay on its slider", (() => { const b = $(".lw-bar").getBoundingClientRect(), m = $(".lw-marks").getBoundingClientRect(); return m.left >= b.left && m.right <= b.right && m.width > 0; })(), "");
  await show({ workspace: "all", as: "agents" });
  check("workspace Agents: a line per agent with what it's working on and what's waiting", $(".lw-al[data-lw-agent=maker1]") && $$(".lw-al[data-lw-agent=maker1] .lw-ab-b").length >= 2, $$(".lw-al").map((a) => a.dataset.lwAgent).join(","));
  check("work in no slice goes by its mission's name and opens it, never a dead link", $$(".lw-ab-b").every((a) => a.getAttribute("href") !== "#") && $$(".lw-ab-b:not([data-lw-slice*='/02-']):not([data-lw-slice*='/03-'])").every((a) => !/^(site|flyers|bakery\/?)$/.test(text($(".lw-bn", a)))), $$(".lw-ab-b").map((a) => `${text($(".lw-bn", a))} ${a.getAttribute("href")}`).join(" | "));
  check("the workspace offers Work and Agents only", $$("[data-lw-as]").map((a) => a.dataset.lwAs).join(",") === "work,agents", $$("[data-lw-as]").map((a) => a.dataset.lwAs).join(","));
  await show({ project: "bakery", as: "agents" });
  check("a project's Agents: here, and how much each holds elsewhere", $(".lw-agents .lw-alh") && /Elsewhere/.test(text($(".lw-alh"))) && $(".lw-al[data-lw-agent=reviewer]"), text($(".lw-agents")).slice(0, 200));
  check("a project offers Rows, Board, Diagram (its slices record steps) and Agents", $$("[data-lw-as]").map((a) => a.dataset.lwAs).join(",") === "rows,board,diagram,agents", $$("[data-lw-as]").map((a) => a.dataset.lwAs).join(","));
  // The sidebars (live-sidebar.mjs): a slice opens in Work's drawer, its agents open theirs by full address, and back.
  check("a slice opens in the sidebar", /peek=live-slice%3Abakery%2Fsite%2F02-orders/.test($("[data-lw-agent=maker1] a.lw-ab-b[data-lw-slice='bakery/site/02-orders']")?.getAttribute("href") ?? ""), $("[data-lw-agent=maker1] a.lw-ab-b")?.getAttribute("href"));
  check("an agent opens its sidebar by its full address", /peek=live-agent%3Amaker1%40bakery/.test($("[data-lw-agent=maker1] a.lw-n")?.getAttribute("href") ?? ""), $("[data-lw-agent=maker1] a.lw-n")?.getAttribute("href"));
  const pane = document.createElement("div"), ac = new AbortController(); document.body.append(pane);
  const sp = await work.peek(pane, { kind: "live-slice", ref: "site/02-orders" }, makeCtx(), ac.signal); await wait(30);
  check("the slice's sidebar: who asked whom, and who has it now", /Who asked whom/.test(text(pane)) && /lead.*asked.*maker1/.test(text(pane)) && sp?.kind === "Slice", text(pane).slice(0, 240));
  check("it knows the slice's place from the page", sp?.name && sp.name !== "02-orders", sp?.name);
  check("its agents open their sidebars", pane.querySelector("a.ls-a[title='maker1@bakery']"), [...pane.querySelectorAll("a.ls-a")].map((a) => a.title).join(","));
  ac.abort(); const ac2 = new AbortController();
  const ap = await work.peek(pane, { kind: "live-agent", ref: "maker1@bakery" }, makeCtx(), ac2.signal); await wait(30);
  check("the agent's sidebar: now, waiting, earlier", /Now|Waiting for it|Free right now/.test(text(pane)) && /Earlier/.test(text(pane)) && ap?.kind === "Agent", text(pane).slice(0, 240));
  check("and its slices link back to theirs", /site\/02-orders|02-orders/.test(text(pane)) || pane.querySelector("a[href*='slice']"), text(pane).slice(0, 240));
  ac2.abort();
  pane.remove();
  window.__ctrl?.abort();
  return out;
};
window.harnessReady = true;
// ?show=<level> draws one state to look at (no checks): mission, mission-live, project, project-agent, all-live.
const pick = new URLSearchParams(location.search).get("show");
if (pick) {
  const routes = { mission: { mission: "site", project: "bakery" }, "mission-live": { mission: "site", project: "bakery", live: true }, project: { project: "bakery" },
    "project-agent": { project: "bakery", as: "diagram" }, workspace: { workspace: "all" }, "workspace-agents": { workspace: "all", as: "agents" }, "project-agents": { project: "bakery", as: "agents" }, "project-board": { project: "bakery", as: "board" }, "project-live": { project: "bakery", live: true }, all: { missions: "all" }, "all-live": { missions: "all", live: true } };
  work.main($("#main"), routes[pick], makeCtx(), new AbortController().signal);
}

// ?show=scale: a large workspace (8 projects, 64 missions, 320 slices, 2,000 open requests, 200 agents),
// Live, with a batch of stream events every 200 ms; reports the first draw and each update's time, and long tasks, on window.scale.
if (pick === "scale") {
  const P = 8, M = 8, S = 5, A = 200, Q = Number(new URLSearchParams(location.search).get("q") ?? 900), steps = ["planned", "building", "review", "qa", "proven"];
  const mk = (p, m, i) => { const st = steps[(p + m + i) % 5], owner = { kind: "agent", name: `agent${(p * 31 + m * 7 + i) % A}@x` };
    return { key: `s${i}`, id: `p${p}m${m}s${i}`, title: `Slice ${i + 1} of mission ${m + 1}: the checkout, receipts and refunds work${i === 0 && m === 0 ? " that also covers the follow-up emails customers get when an order is late or a refund takes longer than a week" : ""}`, ...(st === "proven" ? { scope: { total: 1, paired: 1 } } : st === "planned" ? { run: {} } : { run: { open: 1, owner } }),
      ...(st === "review" ? { reviewLinked: true } : st === "qa" ? { qaLinked: true } : {}) }; };
  const plans = new Map(Array.from({ length: P }, (_, p) => [`proj${p}`, { ok: true, title: `Project ${p + 1}`, missions: Array.from({ length: M }, (_, m) => ({ id: `p${p}m${m}`, title: `Mission ${p + 1}.${m + 1}`, workshape: "sdlc", ok: true, slices: Array.from({ length: S }, (_, i) => mk(p, m, i)) })) }]));
  let seq = 0; const open = [];
  for (let q = 0; q < Q; q++) { const p = q % P, m = (q >> 3) % M, i = q % S; open.push({ seq: ++seq, type: "queue.created", createdAt: new Date(Date.now() - (q % 600) * 60_000).toISOString(), qitemId: `q${q}`, sourceSession: `agent${q % A}@x`, destinationSession: `agent${(q + 1) % A}@x`, summary: `Request ${q}`, mission: `p${p}m${m}`, slice: `s${i}` });
    // About three in four open requests are blocked (on hold); some in progress; the rest waiting.
    if (q % 4 !== 0) open.push({ type: "queue.updated", qitemId: `q${q}`, createdAt: new Date(Date.now() - 40 * 86_400_000).toISOString(), fromState: "pending", toState: "blocked", opening: true });
    else if (q % 8 === 0) open.push({ type: "queue.claimed", qitemId: `q${q}`, createdAt: new Date(Date.now() - (q % 300) * 60_000).toISOString(), destinationSession: `agent${(q + 1) % A}@x`, opening: true }); }
  const ctx = { href: R.href, go: () => {}, lead: null, has: () => false, refreshSidebar: () => {}, workspace: "Big workspace",
    api: async (path) => path === "/api/places/work/tree" ? { ok: true, tree: { projects: [...plans.keys()].map((id) => ({ id })) } } : path === "/api/places/work/projects" ? { ok: true, projects: [...plans.keys()] }
      : path.startsWith("/api/places/work/plan?") ? plans.get(new URLSearchParams(path.split("?")[1]).get("project")) ?? { ok: false } : path === "/api/live/open" ? { events: open }
      : path.startsWith("/api/live/page?") ? { events: [], more: false, next: seq } : { ok: true } };
  const long = []; try { new PerformanceObserver((l) => long.push(...l.getEntries().map((e) => Math.round(e.duration)))).observe({ type: "longtask", buffered: true }); } catch {}
  window.scale = { long };
  const t0 = performance.now();
  work.main($("#main"), { workspace: "all", live: true }, ctx, new AbortController().signal).then(async () => {
    await wait(1_500); document.querySelector("[data-lw-now]")?.click();
    const first = performance.now() - t0; await wait(500);
    const ups = [];
    for (let n = 0; n < 50; n++) {
      const b = Array.from({ length: 4 }, () => { const q = Math.floor(Math.random() * Q); return { seq: ++seq, type: n % 2 ? "queue.claimed" : "queue.updated", createdAt: new Date().toISOString(), qitemId: `q${q}`, destinationSession: "agent1@x", fromState: "in-progress", toState: "done" }; });
      const a = performance.now(); streams.at(-1)?.l.batch?.({ data: JSON.stringify(b) }); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); ups.push(performance.now() - a); await wait(200);
    }
    ups.sort((x, y) => x - y);
    Object.assign(window.scale, { slices: document.querySelectorAll("[data-lw-slice]").length, dots: document.querySelectorAll(".lw-ds i").length, firstMs: Math.round(first),
      updateMedianMs: Math.round(ups[25]), updateP95Ms: Math.round(ups[47]), updateMaxMs: Math.round(ups.at(-1)), longTasks: long.length, longestMs: Math.max(0, ...long), done: true });
  });
}
