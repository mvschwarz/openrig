// Home is the Press, through the template layer, with a fake ctx whose reads the test controls: the day spine and a piece drawn
// from the reads, markup in any value drawn as text, a front page framed with no scripts, a post's Markdown with its raw HTML kept as text,
// Latest's lines (on Work since the Press), and leaving (abort) stopping the reads.
import home from "/web/places/home/index.mjs";
import { latest } from "/web/places/work/latest.mjs";
import { render } from "/web/shell/tpl.mjs";

const XSS = "<img src=x onerror=alert(1)>";
const D = "2026-12-03";
const it = (id, updatedAt, over = {}) => ({ id, title: `Item ${id}`, state: "in-progress", stateWords: "In progress", open: true, assignee: { kind: "agent", name: "workshop-build", address: "workshop-build@nwx" }, updatedAt, ...over });
const piece = (kind, slug, title, extra = {}) => ({ kind, date: D, slug, rev: 1, revs: [1], title, author: `${slug ?? "lead"}-lead@harbor`, at: `${D}T14:00:00Z`, source: "press",
  link: kind === "front-page" ? `/home/${D}/front-page` : `/home/${D}/${kind === "journal" ? "journals" : "posts"}/${slug}`, ...extra });
const spine = (over = {}) => {
  const checkout = piece("post", "checkout", "Checkout is two steps"), weekend = piece("post", "weekend", `Weekend ${XSS}`);
  const day = { date: D, front: piece("front-page", null, "Front"), journals: [{ piece: { ...piece("journal", "booking", "Fewer steps"), name: "Booking journal" }, posts: [{ piece: checkout, alsoIn: [] }] }],
    other: [weekend], broken: [{ rel: `${D}/posts/bad.md`, reasons: ["it has no header"] }], count: 5 };
  return { ok: true, today: D, groups: [{ key: "today", label: "Today", days: [{ date: D, label: "Thu 3 Dec", day }] }], opening: `/home/${D}/front-page`, has: { front: true, journals: true }, empty: false, strays: [], ...over };
};
const reads = {
  front: { ok: true, date: D, kind: "front-page", crumbs: [{ label: "Thu 3 Dec", link: `/home/${D}` }, { label: "Front page", link: null }], alsoIn: [], brokenHere: [],
    piece: { ...piece("front-page", null, "Front"), newest: 1 }, frame: `/api/places/home/press/frame/${D}/front-page?r=1` },
  post: { ok: true, date: D, kind: "post", crumbs: [{ label: "Thu 3 Dec", link: `/home/${D}` }, { label: "Booking journal", link: `/home/${D}/journals/booking` }, { label: `Checkout ${XSS}`, link: null }],
    alsoIn: [{ name: "Payments journal", link: `/home/${D}/journals/payments` }], brokenHere: [], streams: [], piece: { ...piece("post", "checkout", `Checkout ${XSS}`), newest: 1 },
    text: "Hello **there**.\n\n<b>raw</b> stays text. [ND-0141](/needs?ref=ND-0141)" },
};
const H = { reads: [], gate: null };
const ctxOf = (press = spine()) => ({ lead: "lead@harbor", href: (r) => "#" + encodeURIComponent(JSON.stringify(r)),
  api: async (p) => { H.reads.push(p); if (H.gate) await H.gate; if (p.includes("/piece/")) return p.includes("/posts/") ? reads.post : reads.front; if (p.includes("/agents")) return { agents: [] }; return press; } });
const $ = (id) => document.getElementById(id);
const clean = (el) => el.innerHTML.replace(/<!--[\s\S]*?-->/g, "");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fresh = (id) => { const old = $(id), el = document.createElement("div"); el.id = id; old.replaceWith(el); return el; };

window.harness = {};
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail).slice(0, 600) });
  let ctrl = new AbortController();
  // 1. The sidebar: the day spine.
  const side = fresh("side"); await home.sidebar(side, {}, ctxOf(), ctrl.signal);
  const s = clean(side);
  check("sidebar: today's row, open", /<b>Thu 3 Dec<\/b><span class="or-tree-sub"> · today<\/span>/.test(s), s);
  check("sidebar: the front page is current on opening", side.querySelector('a[aria-current="page"]')?.getAttribute("href") === `/home/${D}/front-page`);
  check("sidebar: a journal with how many posts it used", /Booking journal<\/span><span class="or-tree-count">1<\/span>/.test(s), s);
  check("sidebar: Other posts · N and the unreadable file", /Other posts<\/span><span class="or-tree-count">1<\/span>/.test(s) && /bad\.md<span class="or-tree-sub"> · can't be read/.test(s), s);
  side.querySelector('[data-ptoggle="o:2026-12-03"]').click(); await wait(30);
  check("sidebar: Other posts opens, and markup in a title is text", side.textContent.includes(XSS) && !side.querySelector("img"), clean(side));
  // 2. The main area: the front page, framed.
  const main = fresh("main"); await home.main(main, {}, ctxOf(), ctrl.signal);
  const f = main.querySelector("iframe.press-frame");
  check("main: the front page in a frame with no scripts and no Studio origin", f && f.getAttribute("sandbox") === "allow-top-navigation-by-user-activation allow-popups allow-popups-to-escape-sandbox", f?.outerHTML);
  check("main: the breadcrumb and Made by", /Thu 3 Dec/.test(main.textContent) && /Made by\s*lead-lead/.test(main.textContent.replace(/\s+/g, " ")), main.textContent);
  // Opening Home is the piece on a phone too (no day list, nothing hidden on a phone); the framed page fills the main area, with no sheet.
  const page = main.querySelector(".press-page");
  check("main: opening Home draws the piece for every width, framed to fill", !main.querySelector(".v2-drill") && page?.className === "press-page press-page-framed" && !main.querySelector(".press-sheet"), clean(main));
  check("main: the phone's Home crumb opens the day list", main.querySelector(".press-crumbs li.v2-phone-only a")?.getAttribute("href") === "/home?days=1", clean(main));
  // Page/Cards on a correction must read the selected revision, including when it carries search context.
  const vm = fresh("main"), revisionReads = [];
  const revisionCtx = { ...ctxOf(), api: async (url) => {
    if (url.includes("/piece/")) {
      revisionReads.push(url);
      const revision = new URL(url, location.href).searchParams.get("r") ?? "3";
      return { ...reads.front, marks: { stories: 1, why: [] }, frame: `/api/places/home/press/frame/${D}/front-page?r=${revision}` };
    }
    return url.includes("/agents") ? { agents: [] } : spine();
  } };
  await home.main(vm, { date: D, kind: "front-page", rev: 1, view: "cards", q: "booking" }, revisionCtx, ctrl.signal);
  check("Cards on an earlier version: the piece request keeps the revision", new URL(revisionReads[0], location.href).searchParams.get("r") === "1", revisionReads[0]);
  check("Cards on an earlier version: the frame shows that version", new URL(vm.querySelector("iframe").src).searchParams.get("r") === "1", vm.querySelector("iframe")?.outerHTML);
  // The day list (/home?days=1): the rows on a phone; a computer still shows the piece beside the sidebar.
  const dm = fresh("main"); await home.main(dm, { days: true }, ctxOf(), ctrl.signal);
  check("main: the day list draws the rows, and the piece only for a computer", dm.querySelector(".v2-drill") && dm.querySelector(".press-page")?.classList.contains("v2-desk-only") && dm.querySelector("iframe.press-frame"), clean(dm));
  // 3. A post: its Markdown in Studio's style; raw HTML stays text; a Studio link stays a link.
  const pm = fresh("main"); await home.main(pm, { date: D, kind: "post", slug: "checkout" }, ctxOf(), ctrl.signal); await wait(50);
  check("post: Markdown drawn, raw HTML as text", pm.querySelector(".press-body strong")?.textContent === "there" && /<b>raw<\/b> stays text/.test(pm.querySelector(".press-body")?.textContent ?? ""), clean(pm));
  check("post: a Needs you link stays a Studio link", pm.querySelector('.press-body a[href="/needs?ref=ND-0141"]'), clean(pm));
  check("post: Also in the Payments journal →", pm.querySelector(".press-also")?.textContent === "Also in the Payments journal →");
  check("post: markup in a value is text", !pm.querySelector("img") && pm.textContent.includes(XSS));
  // The author on this Studio's roster with a conversation: Made by links to it, and "Ask <author> about this" puts the piece in its box.
  const AUTH = "checkout-lead@harbor", conv = ctxOf().href({ agent: AUTH, tab: "conv" });
  const actx = { ...ctxOf(), workspace: "harness", store: { get: (k, d) => d, set() {} }, api: async (p) => (p.includes("/agents") ? { agents: [{ id: AUTH, name: "checkout-lead", app: "codex", capabilities: { conversation: true } }] } : ctxOf().api(p)) };
  const am = fresh("main"); await home.main(am, { date: D, kind: "post", slug: "checkout" }, actx, ctrl.signal); await wait(80);
  const ask = am.querySelector("[data-ask-author]");
  check("post: Made by links to its author's conversation", am.querySelector(".press-made a[data-author-link]")?.getAttribute("href") === conv && am.querySelector(".press-made a[data-author-link]")?.textContent === "checkout-lead", clean(am).slice(0, 600));
  check("post: Ask checkout-lead about this, beside it, to the same conversation", ask?.textContent === "Ask checkout-lead about this" && ask?.getAttribute("href") === conv && !!ask?.closest(".press-bar"), ask?.outerHTML);
  const draftKey = `studio:harness:agents:draft:${JSON.stringify([AUTH, ""])}`;
  try { localStorage.removeItem(draftKey); } catch { /* none */ }
  ask?.addEventListener("click", (e) => e.preventDefault(), { once: true });   // stay on the harness page
  ask?.click();
  let kept = null; try { kept = JSON.parse(localStorage.getItem(draftKey) ?? "null"); localStorage.removeItem(draftKey); localStorage.removeItem(`studio:harness:agents:arrive:${AUTH}`); } catch { /* none */ }
  check("post: pressing Ask puts the piece in the author's Conversation box", kept === `About your post “Checkout ${XSS}”: `, String(kept));
  // 4. Before the first post: the board's line.
  const em = fresh("main"); await home.main(em, {}, ctxOf(spine({ empty: true, groups: [], opening: null })), ctrl.signal);
  check("empty: the board's line", /Your team's posts land here by day\./.test(em.textContent), em.textContent);
  // 5. Latest's lines (on Work since the Press).
  const scratch = $("scratch"), lctx = { href: (x) => "/x" + encodeURIComponent(JSON.stringify(x)) };
  const L = (d) => { render(latest(d, lctx), scratch); return clean(scratch); };
  const now = Date.now(), ago = (m) => new Date(now - m * 60000).toISOString();
  const l1 = L({ ok: true, items: [it("c", ago(4)), it("d", ago(30), { state: "done", stateWords: "Done", open: false, closer: { actor: "workshop-review@nwx", reason: "no-follow-on" } }),
    it("e", ago(60), { state: "handed-off", stateWords: "Handed on", open: false, handedTo: { kind: "agent", name: "workshop-review", address: "workshop-review@nwx" } })] });
  check("Latest: the newest's time beside the title", /<h3>Latest<\/h3><span class="sub" style="display:inline" title="[^"]+">Last update 4 min ago<\/span>/.test(l1), l1);
  check("Latest: '<time> · <title> · <what happened>, <who>'", /<li><span class="lt" title="[^"]+">4 min ago<\/span> · <a class="lnkin" href="[^"]+">Item c<\/a> · <span class="sub" style="display:inline">in progress, <span title="workshop-build@nwx">workshop-build<\/span><\/span><\/li>/.test(l1), l1);
  check("Latest: handed to, done", /Item e<\/a> · <span class="sub" style="display:inline">handed to <span title="workshop-review@nwx">workshop-review<\/span><\/span>/.test(l1) && /Item d<\/a> · <span class="sub" style="display:inline">done, /.test(l1), l1);
  check("Latest: nothing yet / a failed read / a partial read", /<p class="sub">Nothing has happened yet\.<\/p>/.test(L({ ok: true, items: [] }))
    && /The latest updates couldn't be read just now\./.test(L({ ok: false, why: "The latest updates couldn't be read just now." }))
    && /couldn't be read/.test(L(null)) && /may be missing an item/.test(L({ ok: true, partial: true, items: [it("c", ago(4))] })));
  const sweep = { id: "r1", title: "Stuck sweep: stalled-after-claim", state: "done", stateWords: "Done", open: false, updatedAt: ago(9), closer: { actor: { kind: "unknown", address: "stuck-sweep@system" }, provenance: null, reason: "no-follow-on" } };
  check("Latest: a sweep-closed item names OpenRig", /done, OpenRig<\/span>/.test(L({ ok: true, items: [sweep] })));
  render("", scratch);
  // 6. Leaving: an aborted draw draws nothing more and reads nothing more.
  const lm = fresh("main"); ctrl = new AbortController();
  let rel; H.gate = new Promise((r) => { rel = r; });
  const pending = home.main(lm, { date: D, kind: "post", slug: "other" }, ctxOf(spine({ groups: [] })), ctrl.signal);
  await wait(20); ctrl.abort(); const n = H.reads.length; H.gate = null; rel(); await pending; await wait(200);
  check("leaving: nothing is drawn after the route's signal aborts", /Reading the Press…/.test(lm.textContent) && !lm.querySelector(".press-bar"), lm.textContent);
  check("leaving: no reads after the route's signal aborts", H.reads.length === n, `${n} -> ${H.reads.length}`);
  // 7. Repeating a search after its data changes must not reuse an old resolved Promise from the first query.
  ctrl = new AbortController();
  const sm = fresh("main"), ss = fresh("side"), queries = [];
  let revision = "Old checkout";
  const searchCtx = { ...ctxOf(), api: async (url) => {
    if (url.includes("/press/find")) {
      const q = new URL(url, location.href).searchParams.get("q"); queries.push(q);
      const p = { ...piece("post", "checkout", revision), under: [], journals: [], ws: [], place: ["Thu 3 Dec"], structured: false };
      const total = q === "missing" ? 0 : 1;
      return { ok: true, q, words: [q], today: D, total, shown: total, more: 0, days: total, counts: { kind: { all: total, "front-page": 0, journal: 0, post: total }, ws: [], wsAll: total, authors: [], rigs: [], authorAll: total, partial: false },
        results: total ? [{ date: D, label: "Thu 3 Dec", count: 1, results: [p] }] : [], groups: total ? [{ key: "today", label: "Today", count: 1, days: [{ date: D, label: "Thu 3 Dec", count: 1, pieces: [p] }] }] : [], unknown: { whys: [], broken: 0 } };
    }
    if (url.includes("/agents")) return { agents: [] };
    return spine();
  } };
  await Promise.all([home.sidebar(ss, { q: "checkout" }, searchCtx, ctrl.signal), home.main(sm, { q: "checkout" }, searchCtx, ctrl.signal)]);
  const beforeRepeat = queries.filter(q => q === "checkout").length;
  const enter = async (q) => { const i = ss.querySelector("input[data-pq]"); i.value = q; i.dispatchEvent(new Event("input", { bubbles: true })); await wait(400); };
  await enter("missing"); revision = "New checkout"; await enter("checkout");
  check("search again: changed data is shown in both slots", sm.textContent.includes("New checkout") && ss.textContent.includes("New checkout"), sm.textContent);
  check("search again: asks for a fresh result", queries.filter(q => q === "checkout").length > beforeRepeat, queries.join(","));
  ctrl.abort();
  return out;
};
window.harnessReady = true;
