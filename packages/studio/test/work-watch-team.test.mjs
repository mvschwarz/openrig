// 'Watch the team →' is gone from Work's slice and mission pages: it opened the old Agents wall FOLLOWING that
// slice or mission, and the wall is now Cards, with no such filter, so the link would open every agent. The old wall address still
// opens Agents, as Cards (no follow).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeRouter } from "../web/shell/router.mjs";
import { PLACES } from "../web/shell/registry.mjs";
const R = makeRouter(PLACES);

test("the old wall address opens Agents as Cards, with no follow", () => {
  const r = R.parse(R.href({ agent: "wall", follow: "slice:04-agents-wall" }));
  assert.equal(r.place.id, "agents"); assert.equal(r.route.agent, ""); assert.equal(r.route.view, "cards");
  assert.equal(r.route.follow, undefined, "v2 has no follow");
});

test("Work's slice and mission pages draw no 'Watch the team' link", () => {
  const src = fs.readFileSync(new URL("../web/places/work/plan.mjs", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(src, /Watch the team|watchTeam|follow:/);
});
