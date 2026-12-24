// The Apps place's side of the annotation layer (web/places/apps/annotations-host.mjs, loaded on demand): an open app attaches it over the
// stage of frames with the header's Mark up slot, passes it the four annotation messages from the app on screen (and nothing else of them),
// and lets it go with the page. Without the module, the app works as before. The layer here is a stand-in with attachAnnotations' shape.
import test from "node:test";
import assert from "node:assert/strict";
import { page } from "./apps-frame-harness.mjs";

const BOARD = { id: "board", name: "Board", frame: "/surfaces/board.html", archived: false };
const NOTES = { id: "notes", name: "Notes", frame: "/surfaces/notes.html", archived: false };
/** A stand-in layer module: records each attach, the messages it's passed, setActive and destroy. */
function standIn() {
  const calls = [];
  return { calls, attachAnnotations: async (o) => {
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
