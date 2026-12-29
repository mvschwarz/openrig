// Talk on an agent that quit to its shell (about.agentGone): the page follows it back after a Restart without a reload, and a shell's
// prompt never makes Needs you's "waiting at a prompt" card.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { followReturn, quitAgents } from "../web/places/agents/agent-page.mjs";
import { conditionsOf } from "../server/places/recovery.mjs";

test("an agent dropped to its shell is followed back: running with Core's agentGone false redraws the page, and the quit mark clears", async () => {
  const a = { id: "web@team", state: "idle", about: { agentGone: true } };
  quitAgents.add(a.id);
  let answer = { ok: true, agents: [{ id: a.id, state: "idle", about: { agentGone: true } }] }, pane = "gone";
  const ctx = { api: async (u) => (String(u).includes("/typing") ? { typing: pane, front: pane === "on" ? "agent" : "shell" } : answer) };
  const ac = new AbortController(); let back = 0;
  followReturn(a, ctx, ac.signal, () => { back++; }, { everyMs: 10, win: { document: { visibilityState: "visible" } } });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(back, 0, "still gone: no redraw");
  // CodeRabbit on #5770: the roster says running, but the socket saw the quit and the pane is still a shell: that roster may be from before.
  answer = { ok: true, agents: [{ id: a.id, state: "running", about: { agentGone: false } }] };
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(back, 0, "a roster that may predate the quit isn't a return while the pane is a shell");
  pane = "on";
  await new Promise((r) => setTimeout(r, 60));
  ac.abort();
  assert.equal(back, 1, "back: one redraw");
  assert.equal(quitAgents.has(a.id), false, "the page's own quit mark is cleared with it");
});

test("CodeRabbit on #5770, second round: a return is the pane's own reading (front: agent), never typing 'on', which a machine with a shell gives without reading", async () => {
  const a = { id: "api@team", state: "idle", about: { agentGone: true } };
  quitAgents.add(a.id);
  const answer = { ok: true, agents: [{ id: a.id, state: "running", about: { agentGone: false } }] };
  let front = "shell";
  const ctx = { api: async (u) => (String(u).includes("/typing") ? { typing: "on", front } : answer) };
  const ac = new AbortController(); let back = 0;
  followReturn(a, ctx, ac.signal, () => { back++; }, { everyMs: 10, win: { document: { visibilityState: "visible" } } });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(back, 0, "typing 'on' with a shell in front isn't a return");
  assert.equal(quitAgents.has(a.id), true, "the quit mark stays");
  front = "unknown";
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(back, 0, "an unread pane isn't a return either: it keeps following");
  assert.equal(quitAgents.has(a.id), true, "and the quit mark stays");
  front = "agent";
  await new Promise((r) => setTimeout(r, 60));
  ac.abort();
  assert.equal(back, 1, "the agent in front again: one redraw");
  assert.equal(quitAgents.has(a.id), false);
});

test("a shell's prompt in an agent's pane (agentGone) isn't an agent waiting at a prompt", async () => {
  const agent = (id, gone) => ({ id, name: id.split("@")[0], seat: id, state: "waiting", about: { activity: "needs-input", needsInput: "permission_prompt", ...(gone ? { agentGone: true } : {}) } });
  const out = await conditionsOf({ here: { name: "Mac", agents: [agent("web@team", true), agent("ops@team", false)] } });
  const prompts = out.filter((c) => c.kind === "prompt").map((c) => c.agent);
  assert.ok(!prompts.includes("web@team"), "the quit agent makes no prompt card");
  assert.ok(prompts.includes("ops@team"), JSON.stringify(out.map((c) => c.kind)));
});

test("CodeRabbit on #5770: a quit agent's empty screen stands in only where a socket draws it; otherwise its failed read is said", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(\(code !== 200 \|\| typeof t\?\.text !== "string"\) && cfg\.terminalWs === true && !a\.available && await paneLeft\(\)\) \{ code = 200; t = \{ text: "" \}; \}/);
});
