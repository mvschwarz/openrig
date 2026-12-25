// The Needs page's own badge writer follows the title's rule: a failed read is the unread "?", never a null that reads as
// a confirmed nothing. Two places the page wrote the badge without the rule: the answer-card re-read (a failed re-read
// cleared the "?" the shell's own reader had just written, so the title said nothing-waiting) and the failed first read
// (no prefix at all while the retry ran, because the shell's badge pass skips the current page).
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import needs from "../web/places/needs/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

let saved;
beforeEach(() => { saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s }; });
afterEach(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });

const q1 = { id: "q1", question: "Ship it?", options: [{ id: "yes", label: "Ship it", recommended: true }, { id: "no", label: "Not yet" }] };
const decision = (id, title = "Ship the release?") => ({ id, title, revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
  from: { kind: "agent", name: "dev-build", address: "dev-build@team" }, reference: { ref: "GEN-0042" }, ask: { intent: "decision", questions: [q1], answers: {} } });

// The page's badge writes, as the strip (and so the title and the icon) receive them.
function page(items) {
  const writes = [];
  let down = false;   // the host drops: every read after it fails
  const view = `v-${items[0].id}`;
  const closed = { ...items[0], open: false, ask: { ...items[0].ask, recorded: { text: "Ship it", by: { kind: "you" } } } };
  const ctx = { api: async (u, o) => {
      if (o?.method === "POST") return { ok: true, id: items[0].id, record: { layer: "current" }, outcome: "recorded", item: closed };
      return down ? { ok: false, why: "the daemon can't be reached" }
        : { known: true, viewKey: view, items, counts: { current: items.length }, workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true };
    },
    href: () => "/needs", badge: (n) => writes.push(n), go() {}, store: { get: () => null, set() {} },
    // The shell's own badge read runs beside the page's re-read (woken by the answer's queue event); forced fresh, it
    // fails with the host down and writes its "?" - the value the title then shows.
    refreshSidebar: async () => { ctx.badge("?"); } };
  let ac = null;
  const open = async (route, e = el()) => { ac?.abort(); ac = new AbortController(); await needs.main(e, { layer: "current", stream: "all", ...route }, ctx, ac.signal); return e; };
  return { writes, get down() { return down; }, set down(v) { down = v; }, open };
}
const el = () => fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; } });
const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
const click = (e, dataset) => e.listeners.click({ target: { closest: () => ({ disabled: false, textContent: "", setAttribute() {}, dataset, closest: () => ({}) }) } });

test("an answered card whose re-read fails leaves the title at (?) - the last badge write is the unread mark, not a clear", async () => {
  const a = decision("qitem-bf-a"), b = decision("qitem-bf-b", "Pick the second");
  const p = page([a, b]);
  const e = await p.open({ open: "" });   // a good first read badges the count
  p.down = true;   // the host drops with the move in flight
  await click(e, { layer: "acknowledged", id: a.id });   // an update card's Acknowledge: a confirmed move
  await settle();
  assert.equal(p.writes.at(-1), "?", `the last badge write is the unread mark, not a clear (${p.writes.join(",")})`);
  assert.ok(!p.writes.includes(null), `nothing reads as a confirmed nothing (${p.writes.join(",")})`);
});

test("opening the Needs page while the read fails badges the title (?) while the retry runs", async () => {
  const a = decision("qitem-bf-first"), b = decision("qitem-bf-first-2", "Pick the second");
  const p = page([a, b]);
  p.down = true;
  await p.open({ open: "" });
  await settle();
  assert.equal(p.writes.at(-1), "?", `the failed first read writes the unread mark (${p.writes.join(",")})`);
});
