// An open agent page follows its sleep (CodeRabbit on #5747): the live read carries it (null once it has none), and the Now line applies it
// and tells the page, so a wake that fails while the page is open reads "Didn't wake", never asleep still.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const flushAll = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
const asleep = () => ({ rigId: "r1", name: "team", nodes: [{ canonicalSessionName: "build@team", logicalId: "dev.build", sessionStatus: "exited", intentionallyStopped: true, standbyStopped: true }] });

test("the agents latest read carries the agent's sleep: asleep, then a failed wake, then null once it runs", async (t) => {
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "build@team", customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
  let rig = asleep(), available = false;
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ key: "k", seat: "build@team", runtime: "claude-code", logicalId: "dev.build", available, conversation: "c1", state: available ? "running" : "exited" }] }] }] : [404, {}] };
  let clock = Date.parse("2026-12-20T12:00:00.000Z");
  const h = await createHost(cfg, { boxChat: chat, now: () => clock, fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [rig] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const latest = async () => (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/latest?ids=${encodeURIComponent("build@team")}`)).json()).agents[0];
  const later = async () => { clock += 11 * 60_000; await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json(); await flushAll(); };
  assert.equal((await latest()).sleep?.state, "asleep", "asleep: the live read says so");
  rig = { ...rig, nodes: [{ ...rig.nodes[0], lifecycleState: "wake_failed", lifecycleReason: "the launch failed" }] };
  await later();
  assert.equal((await latest()).sleep?.state, "wake_failed", "a wake that failed while the page is open: the live read says so");
  rig = { ...rig, nodes: [{ canonicalSessionName: "build@team", logicalId: "dev.build", sessionStatus: "running" }] }; available = true;
  await later();
  assert.equal((await latest()).sleep, null, "running again: the live read says it isn't asleep");
});

test("the Now line's live read follows the agent's sleep into the agent and tells the page, both ways", async (t) => {
  const { nowLine } = await import("../web/places/agents/agent-page.mjs");
  const a = { id: "build@team", name: "Builder", state: "exited", capabilities: { conversation: true }, about: { activity: null, sleep: { state: "asleep", reason: null, lastWokeAt: null, wakeStartedAt: null } } };
  const failed = { state: "wake_failed", reason: "the launch failed", lastWokeAt: null, wakeStartedAt: null };
  let answer = { agents: [{ id: a.id, state: "exited", activity: null, lastActivity: null, usageLimit: null, sleep: failed, chat: { changed: false } }] };
  let moved = 0;
  const ac = new AbortController(); t.after(() => ac.abort());
  nowLine({ addEventListener() {} }, a, { api: async () => answer }, ac.signal, () => { moved++; }, { win: { document: { visibilityState: "visible" } }, paint: () => {}, everyMs: 10 });
  await flushAll();
  assert.deepEqual(a.about.sleep, failed, "a wake that failed after the page opened reaches the agent"); assert.equal(moved, 1, "and the page hears it");
  answer = { agents: [{ ...answer.agents[0], state: "running", sleep: null }] };
  await new Promise((r) => setTimeout(r, 30)); await flushAll();
  ac.abort();
  assert.equal(a.about.sleep, undefined, "awake: its sleep leaves the agent"); assert.ok(moved >= 2);
});

test("the page's stopped line follows a wake that fails while it's open (its sleep read now, never the page's first look)", async () => {
  const fs = await import("node:fs");
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(page, /const sleeping = \(\) => !!a\.about\?\.sleep && a\.about\.sleep\.state !== "wake_failed", asleep = sleeping\(\);/);
  assert.match(page, /if \(stopped \|\| need \|\| sleeping\(\) \|\| !stoppedNow\(a\)/);
  assert.match(page, /if \(!stopped && !need && !sleeping\(\) && stoppedNow\(a\)\) \{ refreshStopped\(\); return; \}/);
});
