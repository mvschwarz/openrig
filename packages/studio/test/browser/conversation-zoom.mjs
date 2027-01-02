// A conversation in a zoomed-in window. The header, tabs, composer and bottom bar kept their height and the messages got what was left: three
// lines at 200%, none at 400%. A short page now scrolls as a whole, so these check what a reader can see, and that following the newest
// message and keeping their place both work whichever box scrolls (the thread, or the page).
const FRAME = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="stylesheet" href="/web/kit/tokens.css"><link rel="stylesheet" href="/web/kit/components.css"><link rel="stylesheet" href="/web/shell/studio.css"></head>
<body><div id="studio" class="dev"><openrig-shell product="Studio"><div class="vmain" tabindex="-1"><div id="slot-main" style="display:contents"></div></div></openrig-shell></div>
<script type="module">import "/web/kit/openrig-shell.mjs"; import place from "/web/places/agents/index.mjs"; window.place = place;</script></body></html>`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 5000) => { for (let t = 0; t < ms && !fn(); t += 50) await wait(50); return !!fn(); };
const at = (i) => new Date(Date.UTC(2026, 10, 21, 8, i * 5)).toISOString();
const said = (i, text = `Message ${i}: ${"some words that wrap in a narrow window ".repeat(i % 4 + 1)}`) => ({ id: `m${i}`, from: i % 2 ? "agent" : "me", text, at: at(i) });
const LOCAL = "builder@team", PEER = "net:peer";
let messages = [];
const answer = (path) => {
  if (path === "/api/studio/agents") return { ok: true, canSend: true, agents: [{ id: LOCAL, name: "builder", rig: "team", pod: "dev", app: "claude-code", state: "running", capabilities: { conversation: true, work: true } }] };
  if (/\/conversation\?.*find=/.test(path)) return { ok: true, generation: "g", done: true, hits: messages.slice(0, 12).map((m, i) => ({ offset: i, id: m.id, from: m.from === "me" ? "user" : "agent", at: m.at, snippet: m.text })) };
  if (path.endsWith("/conversation")) return { ok: true, canSend: true, messages };
  if (path === "/api/studio/network") return { agents: [{ id: "peer", name: "peer", app: "openrig" }], network: { id: "n", name: "Fixture" } };
  if (path.endsWith("/requests")) return { requests: messages.map((m, i) => ({ id: `q${i}`, at: m.at, direction: m.from === "me" ? "sent" : "received", state: "done", text: m.text })) };
  if (path.endsWith("/messages")) return { available: true, messages: [] };
  return { ok: true, items: [] };
};

async function open(agent, zoom, ref) {
  const frame = document.createElement("iframe"); frame.style.border = "0"; frame.srcdoc = FRAME;
  const size = (z) => { frame.style.width = `${Math.round(1280 * 100 / z)}px`; frame.style.height = `${Math.round(800 * 100 / z)}px`; };
  size(zoom); document.body.append(frame);
  await until(() => frame.contentWindow?.place && frame.contentDocument.querySelector("openrig-shell")?.shadowRoot);
  const win = /** @type {any} */ (frame.contentWindow), doc = win.document, store = new Map(), ctrl = new AbortController();
  const ctx = { workspace: "harness", lead: null, has: () => false, href: () => "/", go() {}, live() {}, refreshSidebar: async () => {},
    store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) }, api: async (path) => JSON.parse(JSON.stringify(answer(path))) };
  void win.place.main(doc.getElementById("slot-main"), { agent, tab: "conv", ref }, ctx, ctrl.signal);
  const page = doc.querySelector(".vmain"), thread = () => doc.querySelector(".conv-b"), rows = () => [...doc.querySelectorAll(".conv-b .msg")];
  await until(() => rows().length >= messages.length); await wait(400);
  // What shows of an element: inside each box that clips it, and below the tabs.
  const shows = (el) => {
    const boxes = [page, thread()].filter((b) => b.contains(el) && win.getComputedStyle(b).overflowY !== "visible").map((b) => b.getBoundingClientRect()), r = el.getBoundingClientRect();
    return Math.round(Math.max(0, Math.min(r.bottom, ...boxes.map((b) => b.bottom)) - Math.max(r.top, doc.querySelector(".v2a-tabs").getBoundingClientRect().bottom, ...boxes.map((b) => b.top))));
  };
  return { shows, thread, rows, page, find: (sel) => doc.querySelector(sel),
    press: async (sel) => { win.focus(); const e = doc.querySelector(sel); e.focus(); e.click(); await wait(200); },
    newest: () => shows(rows().at(-1)), composer: () => shows(thread().nextElementSibling),
    first: () => rows().find((r) => shows(r) > 0)?.textContent.match(/Message \d+/)?.[0],
    scroll: async (by) => { page.scrollTop += by; thread().scrollTop += by; await wait(150); },
    halfway: async () => { const r = rows().find((x) => shows(x) > 0); const by = shows(r) - r.offsetHeight / 2; page.scrollTop += by; thread().scrollTop += by; await wait(150); },   // the top message, half read
    zoom: async (z) => { size(z); await wait(300); },
    add: async (n = 1) => { const want = messages.length + n; for (let i = 0; i < n; i++) messages = [...messages, said(messages.length, `Message ${messages.length}: new`)]; await until(() => rows().filter((r) => /Message/.test(r.textContent)).length >= want); await wait(150); },
    close: () => { ctrl.abort(); frame.remove(); } };
}

window.harness = { run: async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  for (const [who, agent] of [["an agent", LOCAL], ["a network agent", PEER]]) {
    messages = Array.from({ length: 30 }, (_, i) => said(i));
    let p = await open(agent, 100);
    check(`${who}, 100%: opens on the newest message, with the composer`, p.newest() > 20 && p.composer() > 80, `${p.newest()} ${p.composer()}`);
    for (const z of [125, 150, 200, 400, 200, 100]) { await p.zoom(z); check(`${who}: zoomed to ${z}% from the end, the newest message is in view`, p.newest() > 20, p.newest()); }
    await p.zoom(200); await p.add();
    check(`${who}, 200%: at the end, a new message is followed`, p.newest() > 20, p.newest());
    await p.scroll(-900); await p.halfway();
    check(`${who}, 200%: the messages can take the window while reading back`, p.shows(p.thread()) >= 200, p.shows(p.thread()));
    const reading = p.first(), row = p.rows().find((r) => r.textContent.includes(`${reading}:`)), was = row?.getBoundingClientRect().top;
    await p.add(2);
    check(`${who}, 200%: reading back, new messages don't move it`, !!row && Math.abs(row.getBoundingClientRect().top - was) <= 1, `${reading} ${was} -> ${row?.getBoundingClientRect().top}`);
    for (const z of [100, 150, 400, 200]) { await p.zoom(z); check(`${who}: zoomed to ${z}% reading back, the same message is at the top`, p.first() === reading, `${reading} -> ${p.first()}`); }
    p.close();
    p = await open(agent, 400);
    check(`${who}, 400%: opens on the newest message`, p.newest() > 20, p.newest());
    await p.add();
    check(`${who}, 400%: at the end, a new message is followed`, p.newest() > 20, p.newest());
    await p.scroll(9999);
    check(`${who}, 400%: the composer is below it`, p.composer() > 60, p.composer());
    p.close();
  }
  for (const z of [100, 200, 400]) {
    const p = await open(PEER, z, "q9");
    check(`a network agent, ${z}%: a Work link opens on its own exchange`, p.first() === "Message 9", p.first());
    p.close();
  }
  // Search is above the thread, so where the page scrolls it went off the top with it, and so did Back once a hit opened.
  for (const z of [200, 220]) {
    const p = await open(LOCAL, z), search = () => p.find(".v2a-search"), top = (el) => Math.round(el.getBoundingClientRect().top);
    await p.scroll(-900);
    check(`${z}%: reading back, Search is in view`, p.shows(p.find("[data-search-open]")) >= 16, p.shows(p.find("[data-search-open]")));
    const row = p.rows().filter((r) => p.shows(r) > 0).at(-1), was = top(row);
    await p.press("[data-search-open]");
    check(`${z}%: opening Search doesn't move the messages`, Math.abs(top(row) - was) <= 1, `${was} -> ${top(row)}`);
    const q = p.find("[data-search-q]"); q.value = "some words"; q.dispatchEvent(new Event("input"));
    p.find(".v2a-search-form").requestSubmit(); await until(() => p.find("[data-search-hit]")); await wait(150);
    check(`${z}%: a long list of hits leaves some of the thread in view`, p.page.getBoundingClientRect().bottom - search().getBoundingClientRect().bottom >= 24, `${search().getBoundingClientRect().bottom} of ${p.page.getBoundingClientRect().bottom}`);
    const hits = search().querySelectorAll("[data-search-hit]"), last = hits[hits.length - 1];
    search().scrollTop = search().scrollHeight; await wait(100);
    check(`${z}%: its last hit can be scrolled to`, last.getBoundingClientRect().bottom <= search().getBoundingClientRect().bottom + 1 && p.shows(last) >= last.offsetHeight - 1, `${p.shows(last)} of ${last.offsetHeight}`);
    const link = p.rows()[0].ownerDocument.createElement("button"); link.textContent = "a link"; p.rows()[20].prepend(link);
    p.page.scrollTop += top(link) - top(search()) - 10; await wait(150); link.focus(); await wait(150);
    check(`${z}%: a link focused in the thread isn't left under it`, top(link) >= search().getBoundingClientRect().bottom - 1, `${top(link)}, under ${search().getBoundingClientRect().bottom}`);
    link.remove(); await wait(100); const at = p.page.scrollTop;
    await p.press('[data-search-hit="2"]');
    check(`${z}%: a hit opens in view, with Back`, p.shows(p.find(".v2a-hit")) > 20 && p.shows(p.find("[data-search-back]")) >= 16, `${p.shows(p.find(".v2a-hit"))} ${p.shows(p.find("[data-search-back]"))}`);
    await p.press("[data-search-back]"); await wait(200);
    check(`${z}%: Back returns to the same place`, Math.abs(p.page.scrollTop - at) <= 1, `${at} -> ${p.page.scrollTop}`);
    p.close();
  }
  { const p = await open(LOCAL, 400); await p.scroll(-900);
    check("400%: Search scrolls away, so the messages keep the window", p.shows(p.find(".v2a-search")) === 0 && p.shows(p.thread()) >= 70, `${p.shows(p.find(".v2a-search"))} ${p.shows(p.thread())}`);
    p.close(); }
  return out;
} };
window.harnessReady = true;
