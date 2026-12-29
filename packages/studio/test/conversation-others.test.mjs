// A network agent's Conversation is the viewer's own exchanges with it. When its host says other people have exchanges with it too
// (othersInWork on the requests read), the foot of the tab says where they are, with a link to Work filtered to that agent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { othersInWork } from "../web/places/agents/index.mjs";

test("a Conversation's foot says other people's exchanges with the agent are in Work, only when its host says there are some", () => {
  assert.deepEqual(othersInWork({ requests: [], othersInWork: true }, "Trips"), { before: "Trips's requests with other people are in ", link: "Work" });
  for (const r of [{ requests: [] }, { requests: [], othersInWork: false }, { requests: [], othersInWork: "yes" }, null]) assert.equal(othersInWork(r, "Trips"), null);
  assert.equal(othersInWork({ othersInWork: true }, ""), null, "no name, no line");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /data-others-in-work>\$\{o\.before\}<a href=\$\{ctx\.href\(\{ work: \{ agent: a\.address \} \}\)\}>/, "the link goes to Work, filtered to that agent");
});
