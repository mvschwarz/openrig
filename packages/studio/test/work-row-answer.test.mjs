// Work's row button (the same rule as openrig.ai's Work): one small secondary action under a
// row's progress. "Answer" on a row waiting on the person's answer opens that question in Needs you; "Answer in its terminal" on a row whose
// agent waits at a prompt opens its terminal; an update for the person (FYI), a paused-by-the-person row, a closed item and another
// machine's item have none.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { rowOf, rowActTpl, tableTpl, WKWORDS } from "../web/places/work/list.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const ctx = { href: (/** @type {any} */ x) => (x.needs ? `/needs?open=${encodeURIComponent(x.needs.open)}` : x.agent ? `/agents/${encodeURIComponent(x.agent)}?tab=${x.tab}` : x.item ? `/work/item/${x.item}` : "/") };
const item = (o = {}) => ({ id: "qitem-20261208120000-abcdef12", title: "Morning or afternoon?", open: true, state: "pending", assignee: { kind: "you", address: "owner@external" }, ...o });
const html = (r) => toHtml(rowActTpl(r, ctx));

test("a row waiting on the person's answer: Answer, to that question in Needs you", () => {
  const h = html(rowOf(item(), new Map()));
  assert.match(h, /<a class="or-btn small secondary wk-act" data-row-act href="\/needs\?open=qitem-20261208120000-abcdef12">Answer<\/a>/);
});

test("a row whose agent waits at a prompt: Answer in its terminal, to that agent's terminal", () => {
  const agents = new Map([["dev-build@starter", { name: "dev-build", prompt: true }]]);
  const r = rowOf(item({ state: "in-progress", assignee: { kind: "agent", address: "dev-build@starter" } }), agents);
  assert.equal(r.paused, true);
  assert.match(html(r), /href="\/agents\/dev-build%40starter\?tab=term">Answer in its terminal<\/a>/);
});

test("no button: an FYI update, a row the person paused, a closed item, another machine's, an agent simply working", () => {
  assert.equal(html(rowOf(item({ fyi: true, humanIntent: "update" }), new Map())), "", "FYI: the row opens it");
  assert.equal(html(rowOf(item({ open: false, state: "done" }), new Map())), "");
  assert.equal(html(rowOf(item({ machine: "laptop" }), new Map())), "");
  assert.equal(html(rowOf(item({ state: "in-progress", assignee: { kind: "agent", address: "dev-build@starter" } }), new Map([["dev-build@starter", { name: "dev-build" }]]))), "");
});

test("the table puts the button in the progress cell, above the row's own link", () => {
  const m = { rows: [rowOf(item(), new Map())], shown: [rowOf(item(), new Map())] };
  const h = toHtml(tableTpl(/** @type {any} */ (m), ctx));
  assert.match(h, /<td data-label="[^"]*" class="wk-prog warn">[\s\S]*<span class="wk-progw">[^<]*<\/span><a class="or-btn small secondary wk-act"/);
  const css = fs.readFileSync(new URL("../web/places/work/work-v2.css", import.meta.url), "utf8");
  assert.ok(css.includes(".wk-table .wk-act{position:relative;z-index:1;"), "it sits above the stretched row link");
  assert.ok(css.includes("openrig-shell[narrow] .wk-table .wk-act{min-height:40px;"), "a 40px touch target on a phone");
  assert.equal(WKWORDS.answer, "Answer"); assert.equal(WKWORDS.answerThere, "Answer in its terminal");
});
