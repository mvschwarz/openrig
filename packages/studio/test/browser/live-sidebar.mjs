// Live's two readings in a real page, at the drawer's width: long names fit, the reading follows the moment a Work page shows, a link opens
// the other reading, and one opened on its own follows the log and stops when the drawer closes. Nothing here talks to a daemon.
import { sidebarPeek, showMoment, SLICE_PEEK, AGENT_PEEK } from "/web/places/work/live-sidebar.mjs";

const $ = (sel, root = document) => root.querySelector(sel), $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const text = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
/** Waits for something to be true, at most `ms`. */
const until = async (f, ms = 3_000) => { const t = performance.now(); while (!f()) { if (performance.now() - t > ms) return false; await new Promise((r) => setTimeout(r, 10)); } return true; };
const NOW = Date.now(), min = (n) => NOW - n * 60_000, FROM = min(600);
const LONG = "Check the checkout page with a screen reader, at phone width and with a card that gets declined, then write down what a customer would be stuck on";
const rq = (id, o) => ({ id, project: "bakery", title: LONG, from: "coordinator@bakery-website", to: "accessibility-reviewer@bakery-website", mission: "site", slice: "02-orders", st: "wait", asked: min(60), since: min(60), backs: 0, how: null, ...o });
const base = () => [rq("a", { to: "storefront-builder@bakery-website", title: "Build the checkout", st: "done", how: "handed_off", asked: min(400), claimedAt: min(390), doneAt: min(200), since: min(200) }),
  rq("b", { from: "storefront-builder@bakery-website", asked: min(200), since: min(200) }), rq("c", { title: null, slice: null, st: "claim", asked: min(30), since: min(25), claimedAt: min(25) }),
  ...Array.from({ length: 60 }, (_, i) => rq(`d${i}`, { st: "done", how: "done", asked: min(580 - i * 8), claimedAt: min(576 - i * 8), doneAt: min(560 - i * 8), since: min(560 - i * 8) }))];
const place = (m, s) => (m === "site" ? { title: s === "02-orders" ? "Online orders, deposits and the receipt customers get by email" : s, missionTitle: "New website", step: "In review", missions: ["site"], names: [s], project: "bakery" } : null);
// The Work page's moment carries Core's stuck judgement now (the host's stuckOf): b is unclaimed past its backstop.
const STUCK = new Map([["b", { kind: "unclaimed", since: new Date(min(200)).toISOString() }]]);
const moment = (rs, now = NOW, stuck = STUCK) => ({ requests: new Map(rs.map((r) => [r.id, r])), now, from: FROM, place, stuck });
function makeCtx() {
  const ctx = { peeks: [], reads: [], href: (t) => (t.agent ? `/agents/${t.agent}` : `/work/${t.work.mission}/${t.work.slice}`), peek: (t) => ctx.peeks.push(t) };
  ctx.api = async (path) => { ctx.reads.push(path);
    if (path === "/api/live/open") return { events: [{ seq: 1, type: "queue.created", createdAt: new Date(min(20)).toISOString(), qitemId: "q1", sourceSession: "lead@bakery", destinationSession: "maker@bakery", summary: "Bake the sample", mission: "site", slice: "02-orders" }] };
    if (path.startsWith("/api/live/page?")) return { events: [], more: false, next: 1 };
    return { ok: true }; };
  return ctx;
}
const streams = [];
class FakeES { constructor() { this.l = {}; streams.push(this); } addEventListener(t, f) { this.l[t] = f; } close() { this.closed = true; } }
window.EventSource = FakeES;

window.harness = {};
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  const el = $("#drawer"); let ctrl = new AbortController(); let ctx = makeCtx();
  const fits = () => [el, ...$$("*", el)].filter((e) => e.getBoundingClientRect().right > el.getBoundingClientRect().right + 1 && getComputedStyle(e.parentElement).overflowX === "visible").map((e) => e.className);

  showMoment(moment(base()));
  const head = await sidebarPeek(el, { kind: SLICE_PEEK, ref: "site/02-orders" }, ctx, ctrl.signal);
  check("the slice's head names it, with its own page", head.kind === "Slice" && head.name.startsWith("Online orders") && head.fullHref === "/work/site/02-orders", JSON.stringify(head));
  check("it says who has it and that Core judges it stuck", /Waiting for accessibility-reviewer for 3h 20m; nobody has picked it up\./.test(text(el)), text(el).slice(0, 120));
  check("time with each agent: a bar each, waiting apart from working", $$(".ls-held li", el).length === 2 && $$(".ls-bar i.w", el).length === 2, text($(".ls-held", el)));
  check("an agent's name is whole beside its bar", $$(".ls-held .ls-a", el).every((a) => a.scrollWidth <= a.clientWidth + 1), $$(".ls-held .ls-a", el).map((a) => `${a.textContent} ${a.clientWidth}/${a.scrollWidth}`).join(", "));
  check("nothing runs past the drawer with real-length names", !fits().length && el.scrollWidth <= el.clientWidth, fits().join(","));
  check("with a Work page's moment it reads nothing of its own", ctx.reads.length === 0, ctx.reads.join(","));
  $(".ls-chain .ls-a[title^='storefront']", el).click();
  check("an agent's name opens its reading", JSON.stringify(ctx.peeks) === JSON.stringify([{ kind: AGENT_PEEK, ref: "storefront-builder@bakery-website" }]), JSON.stringify(ctx.peeks));

  const first = $("[data-ls-req='b']", el);
  showMoment(moment(base().map((r) => (r.id === "b" ? { ...r, st: "claim", since: min(1), claimedAt: min(1) } : r))));
  check("a new moment updates it in place", /accessibility-reviewer has it now\./.test(text(el)) && $("[data-ls-req='b']", el) === first && first.className === "claim", first?.className);
  showMoment(moment([...base(), rq("e", { from: "accessibility-reviewer@bakery-website", to: "accessibility-reviewer@bakery-deliveries", asked: min(190), since: min(190) })]));
  const twins = $$(".ls-held .ls-a", el).map(text).filter((t) => t.startsWith("accessibility-reviewer"));
  check("two agents with one short name show their teams, whole, inside the drawer", twins.join("|") === "accessibility-reviewer · bakery-website|accessibility-reviewer · bakery-deliveries"
    && $$(".ls-held .ls-a", el).every((a) => a.scrollWidth <= a.clientWidth + 1) && !fits().length && el.scrollWidth <= el.clientWidth, `${twins.join("|")} ${fits().join(",")} ${el.scrollWidth}/${el.clientWidth}`);
  showMoment(moment(base().map((r) => (r.id === "b" ? { ...r, st: "claim", since: min(1), claimedAt: min(1) } : r))));
  ctrl.abort(); showMoment(moment([]));
  check("a closed drawer stops following", /has it now/.test(text(el)), text(el).slice(0, 80));

  ctrl = new AbortController(); el.replaceChildren(); ctx = makeCtx(); showMoment(moment(base()));
  const ah = await sidebarPeek(el, { kind: AGENT_PEEK, ref: "accessibility-reviewer@bakery-website" }, ctx, ctrl.signal);
  check("the agent's head names it, with its own page", ah.kind === "Agent" && ah.name === "accessibility-reviewer" && ah.fullHref === "/agents/accessibility-reviewer@bakery-website", JSON.stringify(ah));
  check("what it has, what waits, what it finished", $$("h3.lab", el).map(text).join("|") === "Now|Waiting for it|Earlier", $$("h3.lab", el).map(text).join("|"));
  check("an untitled request says so, and one in no slice too", /Untitled request/.test(text(el)) && /Not in a slice/.test(text(el)));
  check("a busy agent's list is cut and counted", /And 30 more\./.test(text(el)), $$(".ls-chain li", el).length);
  check("when it was working stays inside its bar", $$(".ls-when i", el).length === 61 && $$(".ls-when i", el).every((i) => i.offsetLeft >= 0 && i.offsetLeft + i.offsetWidth <= $(".ls-when", el).clientWidth + 1), $$(".ls-when i", el).length);
  check("the agent's reading fits too", !fits().length && el.scrollWidth <= el.clientWidth, fits().join(","));
  $(".ls-chain a", el).click();
  check("an entry opens its slice's reading", ctx.peeks[0]?.kind === SLICE_PEEK && ctx.peeks[0]?.ref === "bakery/site/02-orders", JSON.stringify(ctx.peeks));
  ctrl.abort();

  // Opened from a link, with no Work page showing Live: it follows the log itself.
  ctrl = new AbortController(); el.replaceChildren(); ctx = makeCtx(); showMoment(null);
  await sidebarPeek(el, { kind: AGENT_PEEK, ref: "maker@bakery" }, ctx, ctrl.signal);
  check("on its own it reads the log", /1 thing waiting, nothing picked up\./.test(text(el)) && /Bake the sample/.test(text(el)), text(el).slice(0, 120));
  streams.at(-1)?.l.batch?.({ data: JSON.stringify([{ seq: 2, type: "queue.claimed", createdAt: new Date().toISOString(), qitemId: "q1", destinationSession: "maker@bakery" }]) });
  check("and follows the stream", await until(() => /Working on 1 thing\./.test(text(el))), text(el).slice(0, 120));
  ctrl.abort();
  return out;
};
window.harnessReady = true;
// ?show=slice or ?show=agent draws one to look at (no checks).
const pick = new URLSearchParams(location.search).get("show");
if (pick) { showMoment(moment(base())); sidebarPeek($("#drawer"), pick === "agent" ? { kind: AGENT_PEEK, ref: "accessibility-reviewer@bakery-website" } : { kind: SLICE_PEEK, ref: "site/02-orders" }, makeCtx(), new AbortController().signal); }
