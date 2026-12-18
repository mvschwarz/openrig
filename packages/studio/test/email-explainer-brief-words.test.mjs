// Three Studio word fixes.
// - An email address in an agent's text (a commit author) read "sam.rivera@example.test (not available)": GFM autolinks it as mailto:.
// - The Press explainer said a front page comes "once there are several teams", though one team had just chosen a daily front page.
// - A Work item between agents showed one agent's brief to another as the item's text; the title and How it ended are the person's.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { markdown } from "../web/shell/markdown.mjs";
import { WKWORDS } from "../web/places/work/list.mjs";

test("an email address reads as written: no '(not available)', no file lookup", async () => {
  const calls = [];
  const ctx = { href: () => "/x", api: async (u) => { calls.push(u); return { ok: false }; } };
  const h = await markdown("Commit author: Sam Rivera sam.rivera@example.test (approved). Mail [us](mailto:a@e.test).", { ctx });
  assert.match(h, /sam\.rivera@example\.test/); assert.doesNotMatch(h, /not available/); assert.doesNotMatch(h, /href="mailto:/);
  assert.equal(calls.length, 0, "an address is never looked up as a file");
  assert.match(await markdown("See [the notes](notes-missing.md).", { ctx }), /\(not available\)/, "a missing file still says so");
});

test("the Press explainer never waits for 'several teams' (its front-page line comes from the duty: press-default-home)", () => {
  const src = fs.readFileSync(new URL("../web/places/home/index.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /several teams|as your team grows/);
});

test("an item between agents keeps its brief folded under its own name; yours keep the clipped text", () => {
  assert.equal(WKWORDS.briefShow("dev-build"), "What dev-build was asked · Show");
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('i.body && i.assignee?.kind === "agent" && !showAll.has(i.id) ? html`<button class="lnk" type="button" data-full'));
  assert.ok(src.includes('<div class="qbody ${showAll.has(i.id) || i.assignee?.kind === "agent" ? "" : "clip"}">'));
});
