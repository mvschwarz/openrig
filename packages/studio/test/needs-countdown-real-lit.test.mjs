// The page through the real lit-html (vendored) in a DOM: two steps ticked one after the other on a card of steps. The first's countdown
// writes its span by hand after a second; the second tick redraws the page in place. With a countdown drawn as child text that redraw threw
// ("Cannot set properties of null (setting 'data')") and the card stopped drawing. Skipped where no DOM library is installed.
import test from "node:test";
import assert from "node:assert/strict";

let JSDOM = null;
try { ({ JSDOM } = await import("jsdom")); } catch { /* no DOM library here */ }

const step = (id, question) => ({ id, question, options: [{ id: "done", label: "Done" }, { id: "not-yet", label: "Not yet" }] });
const STEPS = [step("nas", "Connect the NAS"), step("copy", "Copy the archive"), step("check", "Check the backup ran")];

test("two steps ticked during one countdown both draw, and nothing throws", { skip: !JSDOM && "no DOM library installed" }, async (t) => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/needs" });
  const keep = {}; for (const k of ["window", "document", "CSS", "location", "Node", "HTMLElement", "Element", "DocumentFragment", "Text", "Comment"]) keep[k] = globalThis[k];
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, CSS: { escape: (s) => String(s).replace(/["\\]/g, "\\$&").replace(/\n/g, "\\a ") },   // as a browser's CSS.escape (jsdom has none)
    location: dom.window.location, Node: dom.window.Node, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, DocumentFragment: dom.window.DocumentFragment, Text: dom.window.Text, Comment: dom.window.Comment });
  t.after(() => { for (const [k, v] of Object.entries(keep)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const errors = []; const onErr = (e) => errors.push(e); process.on("unhandledRejection", onErr); t.after(() => process.off("unhandledRejection", onErr));
  const { default: needs, _dropHolds } = await import("../web/places/needs/index.mjs");
  t.after(() => _dropHolds());
  const id = "qitem-real-lit-steps";
  const item = { id, title: "Set up the office storage", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
    from: { kind: "agent", name: "dev-build", address: "dev-build@team" }, reference: { ref: "GEN-0042" }, ask: { intent: "decision", questions: STEPS, answers: { nas: "done" } } };
  const posts = [];
  const ctx = { api: async (_u, o) => (o?.method === "POST" ? (posts.push(o.body), { ok: true, outcome: "partial", item })
    : { known: true, viewKey: "v-lit", items: [item], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true }),
    href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};   // jsdom has no layout
  const el = dom.window.document.createElement("div"); dom.window.document.body.append(el);
  const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
  await needs.main(el, { layer: "current", stream: "all", open: id }, ctx, new dom.window.AbortController().signal); await settle();
  const press = async (q) => { el.querySelector(`[data-step="${id}"][data-q="${q}"]`).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); await settle(); };
  await press("copy");
  assert.match(el.querySelector('[data-step-held="copy"]')?.textContent ?? "", /Marking done in 5 s/);
  t.mock.timers.tick(1000); await settle();   // the countdown writes the span by hand
  assert.match(el.querySelector('[data-step-held="copy"]')?.textContent ?? "", /Marking done in 4 s/);
  await press("check");   // an in-place redraw with the first countdown's value changed
  assert.deepEqual(errors, [], "the redraw didn't throw");
  assert.ok(el.querySelector('[data-step-held="copy"]') && el.querySelector('[data-step-held="check"]'), "both held lines are drawn");
  t.mock.timers.tick(5000); await settle();
  assert.deepEqual(posts.map((b) => b.choices), [{ copy: "done" }, { check: "done" }]);
  assert.deepEqual(errors, []);
});
