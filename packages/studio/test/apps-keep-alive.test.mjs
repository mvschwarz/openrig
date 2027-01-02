// Apps keeps each visited app's frame while the person stays in Apps (the shell contract's surface lifecycle: "created on first visit and
// kept alive when the user switches away"), so a background app keeps its state and keeps polling for what an agent asks of it. The opt-outs
// hold: unmountOnBlur drops the frame on switch-away; popout opens a new tab instead of a frame. Leaving Apps lets the frames go.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { page } from "./apps-frame-harness.mjs";
import * as H from "../server/host.mjs";

const BOARD = { id: "board", name: "Board", frame: "/surfaces/board.html", archived: false };
const NOTES = { id: "notes", name: "Notes", frame: "/surfaces/notes.html", archived: false };
const TERM = { id: "term", name: "Terminal", frame: "/surfaces/term.html", archived: false, unmountOnBlur: true };
const TAB = { id: "tab", name: "Big view", frame: "/surfaces/tab.html", url: "https://tab.example/", archived: false, popout: true };

test("switching apps keeps the first app's frame (the same element, never reloaded) hidden, and shows it again on return", async (t) => {
  const p = page([BOARD, NOTES]); t.after(() => p.done());
  await p.open("board");
  assert.ok(p.stage, "a stage beside the main area holds the frames");
  assert.match(p.el.innerHTML, /<div class="ap-open" data-staged="">/, "the page says its frame is in the stage");
  assert.doesNotMatch(p.el.innerHTML, /<iframe/, "not drawn in the page, which the shell redraws on every address");
  const board = p.frames[0];
  assert.equal(board.src, "/surfaces/board.html"); assert.equal(board.hidden, false);
  await p.open("notes");
  assert.equal(p.frames.length, 2);
  assert.equal(p.frames[0], board, "Board's frame is the same element: its page and its polling go on");
  assert.equal(board.hidden, true); assert.equal(p.frames[1].hidden, false);
  await p.open("board");
  assert.equal(p.frames.length, 2, "no new frame on return");
  assert.equal(p.frames[0], board); assert.equal(board.hidden, false); assert.equal(p.frames[1].hidden, true);
  assert.equal(board.loads, 1, "its first-load listener was added once, not on every return");
  assert.equal(board.srcWrites, 0, "and it was never navigated again (no src write, even of the same address)");
});

test("the Apps page hides the kept frames and keeps them; a redraw of the same app keeps its frame", async (t) => {
  const p = page([BOARD, NOTES]); t.after(() => p.done());
  await p.open("board"); const board = p.frame("Board");
  assert.ok(p.stage, "kept in the stage");
  await p.open("");
  assert.doesNotMatch(p.el.innerHTML, /data-staged/, "the cards page has no frame on screen");
  assert.equal(board.hidden, true); assert.equal(p.frames.length, 1);
  await p.open("board"); await p.open("board");
  assert.equal(p.frames.length, 1); assert.equal(p.frames[0], board); assert.equal(board.hidden, false);
});

test("unmountOnBlur: its frame goes when another app is shown (or the Apps page), and starts again on return", async (t) => {
  const p = page([BOARD, TERM]); t.after(() => p.done());
  await p.open("term"); const first = p.frames[0];
  await p.open("board");
  assert.deepEqual(p.frames.map((f) => f.title), ["Board"], "the terminal's frame was removed, not hidden");
  assert.equal(first.isConnected, false);
  await p.open("term");
  assert.notEqual(p.frames.find((f) => f.title === "Terminal"), first, "a fresh frame on return");
  await p.open("");
  assert.deepEqual(p.frames.map((f) => f.title), ["Board"], "the Apps page drops it too");
});

test("leaving Apps for another place lets every kept frame go", async (t) => {
  const p = page([BOARD, NOTES]); t.after(() => p.done());
  await p.open("board"); await p.open("notes");
  const stage = p.stage;
  assert.ok(stage, "the frames were kept in a stage");
  p.leave("/agents");
  assert.equal(stage.isConnected, false); assert.equal(p.stage, null);
  await p.open("board");
  assert.equal(p.frames.length, 1, "a new visit starts with only what it opens");
});

test("an app the host no longer lists, or frames somewhere else now, loses its kept frame", async (t) => {
  const list = [BOARD, NOTES];
  const p = page(list); t.after(() => p.done());
  await p.open("board"); await p.open("notes");
  list.splice(0, 1, { ...BOARD, frame: "/surfaces/board2.html" });
  await p.open("notes");
  assert.deepEqual(p.frames.map((f) => f.title), ["Notes"], "Board's old address isn't kept under its new one");
  await p.open("board");
  assert.equal(p.frames.find((f) => f.title === "Board").src, "/surfaces/board2.html");
  list.splice(1, 1);
  await p.open("board");
  assert.deepEqual(p.frames.map((f) => f.title), ["Board"]);
});

test("popout: no frame here; its page says it opens in its own tab, and a click opens that tab (a redraw or a visit by Back doesn't)", async (t) => {
  const p = page([BOARD, TAB]); t.after(() => p.done());
  await p.open("board");
  await p.open("tab", { click: true });
  assert.doesNotMatch(p.el.innerHTML, /data-staged/);
  assert.match(p.el.innerHTML, /<p class="v2-sub ap-empty" data-app-popout>This app opens in its own tab\. <a class="or-link" href="https:\/\/tab\.example\/" target="_blank" rel="noopener">Open Big view<\/a><\/p>/);
  assert.deepEqual(p.opened, [["https://tab.example/", "_blank", "noopener"]]);
  assert.equal(p.frames.find((f) => f.title === "Board").hidden, true, "the app kept behind it is hidden, not shown under the page");
  await p.open("tab", { click: true });
  assert.equal(p.opened.length, 1, "the same page drawn again a moment later doesn't open a second tab");
  await p.open("board"); await p.open("tab");
  assert.equal(p.opened.length, 1, "no click, no tab");
});

test("the host passes unmountOnBlur and popout from an app's manifest row, only when true", (t) => {
  const { registeredApps, frameRules } = H;
  assert.equal(typeof frameRules, "function", "the host reads the two frame rules");
  assert.deepEqual(frameRules({ unmountOnBlur: true }), { unmountOnBlur: true });
  assert.deepEqual(frameRules({ surface: { popout: true, path: "/surfaces/x.html" } }), { popout: true });
  assert.deepEqual(frameRules({ unmountOnBlur: "yes", popout: false }), {});
  assert.deepEqual(frameRules(null), {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apps-keep-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "studio.json"), JSON.stringify({ apps: ["term", "tab", "plain"] }));
  const app = (id, m) => { fs.mkdirSync(path.join(dir, "extensions", "apps", id), { recursive: true }); fs.writeFileSync(path.join(dir, "extensions", "apps", id, "app.json"), JSON.stringify({ id, name: id, surface: { path: `/surfaces/${id}.html` }, ...m })); };
  app("term", { unmountOnBlur: true }); app("tab", { surface: { path: "/surfaces/tab.html", popout: true } }); app("plain", {});
  const got = Object.fromEntries((registeredApps({ studioDir: dir, sdkRuntime: "http://127.0.0.1:1" }) ?? []).map((a) => [a.id, { u: a.unmountOnBlur, p: a.popout }]));
  assert.deepEqual(got, { term: { u: true, p: undefined }, tab: { u: undefined, p: true }, plain: { u: undefined, p: undefined } });
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(src, /\.\.\.\(x\.unmountOnBlur === true \? \{ unmountOnBlur: true \} : \{\}\), \.\.\.\(x\.popout === true \? \{ popout: true \} : \{\}\) \};/, "and /api/studio/apps carries them");
});

test("the stage shows only while an app with a frame is open, over the frame area", () => {
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /#studio > openrig-shell > \.ap-stage\{position:fixed;z-index:1;display:none;/);
  assert.match(css, /#studio > openrig-shell:has\(\.ap-open\[data-staged\]\) > \.ap-stage\{display:flex\}/);
  assert.match(css, /\.ap-stage > iframe\[hidden\]\{display:none\}/);
});

test("a preview's own page hides the kept frames and keeps them, as the Apps page does", async (t) => {
  const p = page([BOARD, NOTES]); t.after(() => p.done());
  await p.open("board"); const board = p.frame("Board");
  assert.equal(board.hidden, false);
  // /apps/preview/<project>/<branch>: the place's preview route, drawn by the same place.
  const { default: apps } = await import("../web/places/apps/index.mjs");
  await apps.main(p.el, { preview: "shed-site/feature-quote" }, p.ctx, new AbortController().signal);
  assert.equal(board.hidden, true, "no app's frame over a preview's page");
  assert.equal(p.frames.length, 1, "kept, not dropped");
  await p.open("board");
  assert.equal(p.frames[0], board); assert.equal(board.hidden, false);
});
