// Talk on an agent that quit to its shell (about.agentGone): the page follows it back after a Restart without a reload, and a shell's
// prompt never makes Needs you's "waiting at a prompt" card.
import test from "node:test";
import assert from "node:assert/strict";
import { followReturn, quitAgents } from "../web/places/agents/agent-page.mjs";
import { conditionsOf } from "../server/places/recovery.mjs";

test("an agent dropped to its shell is followed back: running with Core's agentGone false redraws the page, and the quit mark clears", async () => {
  const a = { id: "web@team", state: "idle", about: { agentGone: true } };
  quitAgents.add(a.id);
  let answer = { ok: true, agents: [{ id: a.id, state: "idle", about: { agentGone: true } }] };
  const ctx = { api: async () => answer };
  const ac = new AbortController(); let back = 0;
  followReturn(a, ctx, ac.signal, () => { back++; }, { everyMs: 10, win: { document: { visibilityState: "visible" } } });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(back, 0, "still gone: no redraw");
  answer = { ok: true, agents: [{ id: a.id, state: "running", about: { agentGone: false } }] };
  await new Promise((r) => setTimeout(r, 60));
  ac.abort();
  assert.equal(back, 1, "back: one redraw");
  assert.equal(quitAgents.has(a.id), false, "the page's own quit mark is cleared with it");
});

test("a shell's prompt in an agent's pane (agentGone) isn't an agent waiting at a prompt", async () => {
  const agent = (id, gone) => ({ id, name: id.split("@")[0], seat: id, state: "waiting", about: { activity: "needs-input", needsInput: "permission_prompt", ...(gone ? { agentGone: true } : {}) } });
  const out = await conditionsOf({ here: { name: "Mac", agents: [agent("web@team", true), agent("ops@team", false)] } });
  const prompts = out.filter((c) => c.kind === "prompt").map((c) => c.agent);
  assert.ok(!prompts.includes("web@team"), "the quit agent makes no prompt card");
  assert.ok(prompts.includes("ops@team"), JSON.stringify(out.map((c) => c.kind)));
});
