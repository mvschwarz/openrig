// "Fewer like this · More like this" under a card of the person's own: one signal for their Needs you notes, from Studio's feedback route.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { canTeach, teachRow, TEACH_WORDS } from "../web/places/needs/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const mine = { id: "qitem-20261226010000-aaaaaaaaaaaaaaaa", assignee: { kind: "you" }, open: false };
const data = { canAnswer: true, canWrite: true };

test("the pair shows on the person's own card here, open or answered; never on someone else's, another machine's, a link, or a read-only Studio", () => {
  assert.equal(canTeach(mine, data, true), true);
  assert.equal(canTeach({ ...mine, assignee: { kind: "agent" } }, data, true), false);
  assert.equal(canTeach({ ...mine, machine: "station-b" }, data, true), false);
  assert.equal(canTeach({ ...mine, link: { id: "x" } }, data, true), false);
  assert.equal(canTeach(mine, { ...data, canWrite: false }, true), false);
  assert.equal(canTeach(mine, data, false), false);
});

test("the pair, then the line that says it was noted, or why it wasn't", () => {
  const notes = new Map();
  const html = toHtml(teachRow(mine, notes));
  assert.match(html, /data-signal="fewer"[^>]*>Fewer like this<\/button> · <button[^>]*data-signal="more"[^>]*>More like this<\/button>/);
  notes.set(`teach:${mine.id}`, { ok: true, signal: "fewer" });
  assert.match(toHtml(teachRow(mine, notes)), new RegExp(TEACH_WORDS.noted("fewer").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/'/g, "(&#39;|')")));
  notes.set(`teach:${mine.id}`, { ok: false, why: "That wasn't recorded. Try again in a moment." });
  assert.match(toHtml(teachRow(mine, notes)), /That wasn(&#39;|')t recorded/);
});

test("the page draws the pair in the full card and sends a press to the feedback route with the view it was drawn for", () => {
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(src, /canTeach\(i, data, data\.canWrite !== false\) \? teachRow\(i, notes\) : nothing/);
  assert.match(src, /if \(ds\.signal\) \{[^\n]*writeApi\("\/api\/places\/needs\/feedback", \{ method: "POST", body: \{ id: it\?\.id \?\? ds\.id, signal: ds\.signal, viewKey: viewOf\(it\) \} \}\)/);
});
