// Needs you under the live-update case: an open Needs you keeps itself current with a bounded poll.
import needs, { NEEDS_POLL_MS } from "/web/places/needs/index.mjs";

const fx = await (await fetch("./needs-fixtures.json")).json();
const clone = (x) => JSON.parse(JSON.stringify(x));
const H = { data: clone(fx.seatListed), reads: 0, hold: null, writes: [] };
const store = new Map();
const ctx = {
  workspace: "harness", lead: null,
  href: (r) => `#${encodeURIComponent(JSON.stringify(r))}`, go: () => {}, badge: () => {}, refreshSidebar: async () => {},
  store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
  api: async (path, opts = {}) => {
    // A move: the server drops the card from Current at once.
    if (path === "/api/places/needs/layer") { H.writes.push(opts.body); H.data = { ...H.data, items: H.data.items.filter((i) => i.id !== opts.body.id) }; return { ok: true, id: opts.body.id, record: { layer: opts.body.layer } }; }
    // A list read answers with the state at the moment it was asked; H.hold delays the answer (a slow read in flight).
    if (path.startsWith("/api/places/needs/items")) { H.reads++; const snap = clone(H.data), hold = H.hold; H.hold = null; if (hold) await hold; return snap; }
    return { ok: true, items: [] };
  },
};
let ctrl = null;
const host = () => document.getElementById("host");
window.harness = {
  H,
  async open(open = "") { ctrl?.abort(); ctrl = new AbortController(); await needs.main(host(), { layer: "current", stream: "all", open }, ctx, ctrl.signal); },
  leave() { ctrl?.abort(); host().replaceChildren(); },
  cards: () => [...host().querySelectorAll(".ask-card")],
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};
window.harness.run = async () => {
  const h = window.harness, out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  await h.open(H.data.items[0].id);   // one card open, as a person reading it would have
  const n0 = h.cards().length;
  check("the recorded list draws its cards", n0 === H.data.items.length && n0 > 0, `${n0} of ${H.data.items.length}`);
  // A draft in a card's reply, a mark on the first card, then a newer read arrives through the poll.
  const first = h.cards()[0]; first.dataset.mark = "kept";
  const ta = [...host().querySelectorAll("textarea")].find((t) => t.offsetParent !== null); const hadDraftBox = !!ta;
  if (ta) { ta.focus(); ta.value = "half a reply"; ta.dispatchEvent(new Event("input", { bubbles: true })); }
  const added = clone(H.data.items[0]); added.id = "qitem-harness-new-ask"; added.title = "A new ask, filed from the CLI <img src=x onerror=alert(1)>";
  H.data = { ...H.data, items: [...H.data.items, added], counts: { ...H.data.counts, current: (H.data.counts?.current ?? 0) + 1 } };
  const readsBefore = H.reads;
  await h.wait(NEEDS_POLL_MS + 1500);
  check("an open Needs you reads again on its own (bounded poll)", H.reads > readsBefore, `${readsBefore} -> ${H.reads}`);
  check("the new ask waits behind Show without moving the cards", h.cards().length === n0 && host().querySelector("[data-showheld]")?.textContent.includes("1 new · Show"), `${n0} -> ${h.cards().length}`);
  check("existing cards are updated in place (same nodes)", h.cards()[0] === first && first.dataset.mark === "kept");
  check("the open card has a box to write in", hadDraftBox);
  if (hadDraftBox) {
    check("a reply draft survives the poll (same box, same words)", ta.isConnected && ta.value === "half a reply", ta.isConnected ? ta.value : "box replaced");
    check("focus stays in the draft", document.activeElement?.tagName === "TEXTAREA", document.activeElement?.tagName);
  }
  host().querySelector("[data-showheld]")?.click(); await h.wait(50);
  check("Show admits the new card without a reload", h.cards().length === n0 + 1 && !host().querySelector("[data-showheld]"), h.cards().length);
  check("an ask's title with markup draws as text after Show", !host().querySelector("img[src='x']") && host().textContent.includes("<img src=x onerror=alert(1)>"));
  // An unchanged read draws nothing new.
  const nodes = h.cards(); await h.wait(NEEDS_POLL_MS + 1500);
  check("an unchanged read keeps every card node", h.cards().every((c, i) => c === nodes[i]));
  // A poll read in flight across a Later click must not bring the moved card back.
  const hasCard = (id) => h.cards().some((c) => c.querySelector(`[data-open="${CSS.escape(id)}"]`));
  let release; H.hold = new Promise((ok) => { release = ok; });
  const readsAt = H.reads; for (let n = 0; n < 30 && H.reads === readsAt; n++) await h.wait(500);   // the next poll read is asked, and held
  check("a poll read is in flight", H.reads > readsAt);
  const target = H.data.items[0].id, later = host().querySelector(`[data-layer="later"][data-id="${CSS.escape(target)}"]`);
  check("the open card offers Later", !!later);
  later?.click(); await h.wait(400);
  check("Later moves the card out at once", !hasCard(target) && H.writes.some((w) => w.id === target && w.layer === "later"));
  release(); await h.wait(800);   // the stale answer (asked before the click, still listing the card) lands now
  check("the stale read doesn't bring the moved card back", !hasCard(target), h.cards().length);
  await h.wait(NEEDS_POLL_MS + 1500);
  check("the next read (after the move) agrees", !hasCard(target) && h.cards().length > 0, h.cards().length);
  // Leaving stops the poll.
  h.leave(); const r = H.reads; await h.wait(NEEDS_POLL_MS + 1500);
  check("leaving stops the poll (the route's signal)", H.reads === r, `${r} -> ${H.reads}`);
  return out;
};
window.harnessReady = true;
