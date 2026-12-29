// Work's Ask on a mission with unfiled work sends the filing request as Home's Ask does: to the Advisor when one is available, with or
// without a recorded lead, and with the request in that conversation's box (navigation alone carried no words there). Invented records.
import test from "node:test"; import assert from "node:assert/strict";
import { askFiling, WORK_ASK } from "../web/places/work/index.mjs";
import { askTargetOf } from "../web/places/home/index.mjs";

const ADVISOR = "advisor-lead@kernel";
const roster = { agents: [{ id: ADVISOR, rig: "kernel", state: "idle", about: { logicalId: "advisor.lead" } }] };
const plan = { unfiled: 2, mission: { id: "pottery-website", title: "Pottery website" } };
function run(lead, ro) {
  const drafts = [], asked = [];
  askFiling({ lead, askAbout: (a) => asked.push(a) }, plan, ro, { askTargetOf, setConversationDraft: (_c, agent, text) => drafts.push([agent, text]) });
  return { drafts, asked };
}

test("Ask reaches the Advisor even when no lead is recorded, with the filing request in its box", () => {
  const words = WORK_ASK.file(2, "Pottery website");
  for (const lead of [undefined, null, "lead@team"]) {
    const { drafts, asked } = run(lead, roster);
    assert.deepEqual(drafts, [[ADVISOR, words]], String(lead));
    assert.deepEqual(asked, [{ agent: ADVISOR, title: words }], String(lead));
  }
});

test("Ask falls back to the lead, and with neither opens the agents page with no draft written", () => {
  const words = WORK_ASK.file(2, "Pottery website");
  assert.deepEqual(run("lead@team", { agents: [] }), { drafts: [["lead@team", words]], asked: [{ agent: "lead@team", title: words }] });
  assert.deepEqual(run(undefined, null), { drafts: [], asked: [{ agent: null, title: words }] });
});
