// The Apps place's side of the annotation layer (web/places/apps/annotations-host.mjs, loaded on demand): an open app attaches it over the
// stage of frames with the header's Mark up slot, passes it the four annotation messages from the app on screen (and nothing else of them),
// and lets it go with the page. Without the module, the app works as before. The layer here is a stand-in with attachAnnotations' shape.
import test from "node:test";
import assert from "node:assert/strict";
import { page } from "./apps-frame-harness.mjs";

const BOARD = { id: "board", name: "Board", frame: "/surfaces/board.html", archived: false };
const NOTES = { id: "notes", name: "Notes", frame: "/surfaces/notes.html", archived: false };
const TERM = { id: "term", name: "Terminal", frame: "/surfaces/term.html", archived: false, unmountOnBlur: true };
/** A stand-in layer module: records each attach, the messages it's passed, setActive and destroy. */
function standIn() {
  const calls = [], declares = [];
  return { calls, declares, declare: (id, _frame, data) => { declares.push([id, data.t, data.id ?? data.frame ?? null]); return true; }, attachAnnotations: async (o) => {
    const c = { o, messages: [], active: [], destroyed: 0, slot: undefined };
    o.onMarkupButton((el) => { c.slot = el; });
    calls.push(c);
    return { setActive: (id) => c.active.push(id), message: (data, source) => { c.messages.push([data.t, source]); return true; }, destroy: () => { c.destroyed++; } };
  } };
}

test("an open app attaches the layer over the stage, with its frames, the app on screen and the header's Mark up slot", async (t) => {
  const mod = standIn(), p = page([BOARD, NOTES], { annotations: mod }); t.after(() => p.done());
  await p.open("board");
  assert.match(p.el.innerHTML, /<span class="ap-appacts" id="appactions"[^>]*><\/span><span class="ap-markup" id="appmarkup"><\/span>/, "the slot sits in the actions, after the app's own");
  assert.equal(mod.calls.length, 1);
  const { o, slot, active } = mod.calls[0];
  assert.equal(o.stage, p.stage, "the element that holds the app frames");
  assert.equal(o.frameOf("board"), p.frames[0]); assert.equal(o.frameOf("notes"), null);
  assert.equal(o.activeId(), "board"); assert.deepEqual(active, ["board"]);
  assert.equal(slot, p.part("#appmarkup"), "it draws its button in the header's slot");
  assert.equal(typeof o.ctx.api, "function"); assert.ok(o.signal instanceof AbortSignal);
});

test("the four annotation messages from the app on screen go to the layer, with their source; a background app's don't; nothing else does", async (t) => {
  const mod = standIn(), p = page([BOARD, NOTES], { annotations: mod }); t.after(() => p.done());
  await p.open("board"); const board = p.frame("Board").contentWindow;
  await p.open("notes"); const notes = p.frame("Notes").contentWindow, layer = mod.calls[1];
  assert.ok(layer, "a layer for the second page");
  for (const tt of ["annotation-context", "annotation-target", "annotation-refresh", "open-markup"]) p.send(notes, { t: tt });
  p.send(board, { t: "open-markup" });
  p.send(notes, { t: "header", title: "N" }); p.send(notes, { t: "annotation-other" });
  assert.deepEqual(layer.messages, [["annotation-context", notes], ["annotation-target", notes], ["annotation-refresh", notes], ["open-markup", notes]]);
  assert.deepEqual(mod.calls[0].messages, [], "the earlier page's layer hears nothing more");
});

test("the layer is let go with its page: a switch destroys it and attaches a new one for the next app", async (t) => {
  const mod = standIn(), p = page([BOARD, NOTES], { annotations: mod }); t.after(() => p.done());
  await p.open("board"); await p.open("notes");
  assert.equal(mod.calls.length, 2, "one layer per page");
  assert.equal(mod.calls[0].destroyed >= 1, true);
  assert.equal(mod.calls[1].destroyed, 0); assert.equal(mod.calls[1].o.activeId(), "notes");
  assert.equal(mod.calls[1].o.stage, mod.calls[0].o.stage, "the same stage: the frames stay in it");
  p.leave();
  assert.equal(mod.calls[1].destroyed >= 1, true);
});

// The real layer host over the kept frames (only the SDK's layer is a stand-in): a kept app doesn't load again when the person comes back, so
// it never declares again, and the new page's layer must still use the board it declared.
test("a kept app keeps the board it declared: Board -> Notes -> Board, the layer's board is still Board's page-2", async (t) => {
  const H = await import("../web/places/apps/annotations-host.mjs"), shells = [];
  const layer = { attach(shell) { shells.push(shell); return { detach() {} }; } };
  const mod = { ...H, attachAnnotations: (o) => H.attachAnnotations({ ...o, importLayer: async () => layer }) };
  const p = page([BOARD, NOTES, TERM], { annotations: mod }); t.after(() => p.done());
  await p.open("board"); const board = p.frame("Board");
  p.send(board.contentWindow, { t: "annotation-context", id: "page-2" });
  assert.equal(shells.at(-1).scope(), "board\u0000page-2");
  await p.open("notes");
  assert.equal(shells.at(-1).scope(), "notes", "the next app's own board");
  await p.open("board");
  assert.equal(p.frame("Board"), board, "the same kept frame, never reloaded");
  assert.equal(shells.at(-1).scope(), "board\u0000page-2", "and still the board it declared, not its default");
  // An app that asks to lose its frame on switch-away starts again on return, with nothing declared.
  await p.open("term"); p.send(p.frame("Terminal").contentWindow, { t: "annotation-context", id: "tab-2" });
  assert.equal(shells.at(-1).scope(), "term\u0000tab-2");
  await p.open("board"); await p.open("term");
  assert.equal(shells.at(-1).scope(), "term", "a fresh frame: its default board until it declares again");
});

test("no layer module, or one that fails: the app opens and works as before", async (t) => {
  for (const annotations of [{}, { attachAnnotations: async () => { throw new Error("broken"); } }, { attachAnnotations: async () => null }]) {
    const warn = console.warn; console.warn = () => {};
    const p = page([BOARD], { annotations });
    try {
      await p.open("board");
      assert.match(p.el.innerHTML, /<span class="ap-markup" id="appmarkup"><\/span>/, "the Mark up slot is there, and stays empty");
      const win = p.frame("Board").contentWindow;
      p.send(win, { t: "open-markup" });   // nothing to pass it to: ignored
      p.send(win, { t: "header", title: "STILL" });
      assert.equal(p.part("#apptitle").textContent, "STILL");
    } finally { p.done(); console.warn = warn; }
  }
});

// What an app declares for its marks (its context or target) is kept for it however it's showing: on screen, kept hidden while another app
// is shown, or before a layer is up. Only the app on screen's messages also reach the layer.
test("an app's annotation context is kept for it whether it's on screen or kept hidden", async (t) => {
  const mod = standIn(), p = page([BOARD, NOTES], { annotations: mod }); t.after(() => p.done());
  await p.open("board"); const board = p.frame("Board").contentWindow;
  await p.open("notes"); const notes = p.frame("Notes").contentWindow;
  p.send(board, { t: "annotation-context", id: "page-3" });   // Board is kept, hidden behind Notes
  p.send(notes, { t: "annotation-target", frame: "inner" });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(mod.declares, [["board", "annotation-context", "page-3"], ["notes", "annotation-target", "inner"]]);
  assert.deepEqual(mod.calls.at(-1).messages, [["annotation-target", notes]], "only the app on screen's message reaches the layer");
});

// A kept app is still running while the Apps page (or an app with no frame here) is shown: what it declares then is kept for it too, so
// it's on the board it declared when it's shown again.
test("an app's annotation context sent while the Apps page is shown is still kept for it", async (t) => {
  const mod = standIn(), p = page([BOARD, NOTES], { annotations: mod }); t.after(() => p.done());
  await p.open("board"); const board = p.frame("Board").contentWindow;
  await p.open("");   // the Apps page: Board is kept, hidden
  p.send(board, { t: "annotation-context", id: "page-3" });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(mod.declares, [["board", "annotation-context", "page-3"]]);
  // And one message is recorded once, whatever is on screen when it comes.
  await p.open("notes"); mod.declares.length = 0;
  p.send(board, { t: "annotation-context", id: "page-4" });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(mod.declares, [["board", "annotation-context", "page-4"]]);
});
