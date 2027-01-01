// Find in an agent's terminal (web/places/agents/term-find.mjs): the key, Core's found frame, the search's state, and the match's column.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FIND_WORDS, FIND_WAIT_MS, FIND_TEXT_MAX, isFindKey, foundFrame, finder, matchCell } from "../web/places/agents/term-find.mjs";

const bin = (o) => new TextEncoder().encode(JSON.stringify(o)).buffer;

test("the words", () => {
  assert.equal(FIND_WORDS.button, "Find");
  assert.equal(FIND_WORDS.tip(true), "Find in this terminal's history (Cmd-F)");
  assert.equal(FIND_WORDS.tip(false), "Find in this terminal's history (Ctrl-Shift-F)");
  assert.equal(FIND_WORDS.placeholder, "Find in the terminal");
  assert.deepEqual([FIND_WORDS.prev, FIND_WORDS.next, FIND_WORDS.close], ["Previous match", "Next match", "Close find"]);
  assert.equal(FIND_WORDS.count(3, 12), "3 of 12");
  assert.equal(FIND_WORDS.none(10000), "No matches in the last 10,000 lines");
  assert.equal(FIND_WORDS.none(0), "No matches");
  assert.equal(FIND_WORDS.down, "Can't search while the terminal is disconnected.");
  assert.equal(FIND_WORDS.old("Mac mini"), "Find needs a newer OpenRig on Mac mini. It works once that machine is updated.");
  assert.equal(FIND_WORDS.old("Box 2", true), "Find needs a newer OpenRig on Box 2. It works after its next update.");
});

test("Cmd-F opens it on a Mac, Ctrl-Shift-F elsewhere; plain Ctrl-F stays the agent's", () => {
  assert.equal(isFindKey({ key: "f", metaKey: true }, true), true);
  assert.equal(isFindKey({ key: "f", ctrlKey: true }, true), false);
  assert.equal(isFindKey({ key: "F", ctrlKey: true, shiftKey: true }, false), true);
  assert.equal(isFindKey({ key: "f", ctrlKey: true }, false), false, "readline's forward-char");
  assert.equal(isFindKey({ key: "f", metaKey: true, shiftKey: true }, true), false);
  assert.equal(isFindKey({ key: "g", metaKey: true }, true), false);
});

test("Core's found frame, and nothing else", () => {
  assert.deepEqual(foundFrame(bin({ type: "found", total: 3, index: 1, offset: 28, row: 2, searched: 60 })), { total: 3, index: 1, offset: 28, row: 2, searched: 60 });
  assert.deepEqual(foundFrame(bin({ type: "found", total: 0, index: 0, offset: 0, row: -1, searched: 0 })), { total: 0, index: 0, offset: 0, row: -1, searched: 0 });
  assert.equal(foundFrame(bin({ type: "scroll", offset: 3, top: false })), null);
  assert.equal(foundFrame(bin({ type: "found", total: -1, index: 0, offset: 0, row: 0, searched: 0 })), null);
  assert.equal(foundFrame("text"), null);
});

test("words are cut to what Core searches, and an answer is taken only when it echoes the latest Find", () => {
  const sent = [];
  const f = finder({ send: (x) => sent.push(x) });
  f.search("x".repeat(FIND_TEXT_MAX + 50));
  assert.equal(sent[0].text.length, FIND_TEXT_MAX);
  assert.equal(f.search(" ".repeat(FIND_TEXT_MAX) + "late words"), false, "nothing but spaces in what Core would search");
  f.search("error"); f.next();
  assert.equal(f.latest({ text: "error", asked: 1 }), true);
  assert.equal(f.latest({ text: "error", asked: 0 }), false, "an answer to the Find before");
  assert.equal(f.latest({ text: "warn", asked: 1 }), false);
  assert.equal(f.latest({}), true, "a Core that doesn't echo: taken");
  assert.deepEqual(foundFrame(bin({ type: "found", total: 1, index: 0, offset: 0, row: 3, searched: 60, text: "x".repeat(200), asked: -2 })),
    { total: 1, index: 0, offset: 0, row: 3, searched: 60, text: "x".repeat(200), asked: -2 }, "the echo is read, words and all");
});

test("new words start at the newest match, the same words go on to the next; Next and Previous move from Core's answer", () => {
  const sent = [];
  const f = finder({ send: (x) => sent.push(x) });
  assert.equal(f.next(), false, "nothing to move through yet");
  assert.equal(f.search("  "), false);
  f.search("error");
  f.search("error");
  f.heard({ index: 0 });   // Core wrapped back to the newest
  f.next(); f.prev(); f.prev();
  f.search("warn");
  assert.deepEqual(sent.map((x) => [x.text, x.index]), [["error", 0], ["error", 1], ["error", 1], ["error", 0], ["error", -1], ["warn", 0]]);
});

/** A drawn row of cells, `wide` marking two-cell characters. */
const row = (cells) => ({ getCell: (x) => cells[x] ? { getChars: () => cells[x][0], getWidth: () => cells[x][1] } : undefined });

test("the match's cell column, case-insensitive, and right after a wide character", () => {
  const plain = row([..."an Error here"].map((c) => [c, 1]));
  assert.equal(matchCell(plain, 13, "error"), 3);
  assert.equal(matchCell(plain, 13, "nope"), -1);
  const wide = row([["界", 2], ["", 0], ["e", 1], ["r", 1], ["r", 1]]);
  assert.equal(matchCell(wide, 5, "err"), 2);
});

test("the Terminal tab wires Find: the button, the bar, the key, and Core's found frame", () => {
  const page = readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(page, /data-tfind-open/);
  assert.match(page, /isFindKey\(e, mac\)/);
  assert.match(page, /onFound:/);
  assert.match(page, /if \(findOpen && !findAnswered\) say\(FIND_WORDS\.old\(/, "only a machine that never answered a Find is said to need a newer OpenRig");
  assert.ok(FIND_WAIT_MS >= 2000 && FIND_WAIT_MS <= 8000);
  const sock = readFileSync(new URL("../web/places/agents/term-socket.mjs", import.meta.url), "utf8");
  assert.match(sock, /foundFrame\(m\.data\)/);
});
