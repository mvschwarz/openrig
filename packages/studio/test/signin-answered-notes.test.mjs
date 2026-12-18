// A lead can ask before its Claude sign-in refuses the turn, and Core then holds its startup as owed (attention_required, with Claude's
// sign-in words). Once the person signs in the agents answer, but Core (0.7.29 and later) doesn't deliver the held startup after a
// sign-in, so it stays attention_required and Studio would keep saying "Claude isn't signed in" everywhere. A completed
// turn since (Core's own hook record: a Stop or PostToolBatch, newer than the session's start, not a provider auth failure) answers the
// sign-in. What's left is said truly: the agent started without its setup notes, with Give it its notes (Core's continue). Core's real
// refusal text and record shapes; invented seats and times.
import test from "node:test"; import assert from "node:assert/strict"; import http from "node:http";
import { createHost } from "../server/host.mjs";
import { startupOf, contextPendingOf, answeredSince, _forgetAnswered } from "../server/places/machines.mjs";
import { NOTES_WORDS } from "../web/places/agents/recovery.mjs";
import { buildModel } from "../web/places/agents/locations.mjs";
import { cardTpl } from "../web/places/agents/views.mjs";
import { notesTpl } from "../web/places/agents/setup-notes.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const REFUSAL = "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context. Continuing delivers the whole startup again, the refused turn included.; After resolving it in lead@team, run: rig seat continue 'lead@team'";
// Core's shapes (0.7.29 agent-activity-store): a fresh hook record is served as is within 5 minutes; past that it's served stale with its
// rawEvent and eventAt kept (state unknown, reason stale_runtime_hook); another occupant's is generation_mismatch.
const STOP = { state: "idle", reason: "runtime_hook_stop", evidenceSource: "runtime_hook", rawEvent: "Stop", eventAt: "2026-12-13T00:46:01Z", sampledAt: "2026-12-13T00:47:00Z", stale: false };
const AGED = { ...STOP, state: "unknown", reason: "stale_runtime_hook", sampledAt: "2026-12-13T01:00:00Z", stale: true };
const OTHER = { ...STOP, state: "unknown", reason: "generation_mismatch", stale: true };
const node = (extra = {}) => ({ nodeId: "node-a", rigId: "rig-a", activityState: { display: "idle" }, canonicalSessionName: "lead@team", runtime: "claude-code", logicalId: "workshop.lead", nodeKind: "agent", sessionStatus: "running",
  startupStatus: "attention_required", latestErrorStage: "post_delivery_readiness", latestError: REFUSAL, needsAttention: false,
  sessionStartedAt: "2026-12-13T00:40:50Z", startupContinuable: true, agentActivity: STOP, ...extra });

test.beforeEach(() => _forgetAnswered());

test("a completed turn since answers the sign-in; what's left is the setup notes", () => {
  assert.equal(startupOf(node()), null, "not 'needs a sign-in' any more");
  assert.deepEqual(contextPendingOf(node()), { continuable: true });
  assert.equal(answeredSince(node({ agentActivity: { ...STOP, rawEvent: "PostToolBatch" } })), true);
  const why = "this start didn't keep its startup context for continuing";
  assert.deepEqual(contextPendingOf(node({ startupContinuable: false, startupContinuableReason: why })), { continuable: false, why }, "Core can't continue: its reason, never nothing");
  // Core 0.7.29 doesn't report startupContinuable: its error text offering "rig seat continue" decides; a staged paste naming a fresh launch doesn't.
  const { startupContinuable, ...old029 } = node();
  assert.deepEqual(contextPendingOf(old029), { continuable: true });
  assert.deepEqual(contextPendingOf({ ...old029, latestError: "Claude is running but cannot continue until the user logs in.; Paste this to start it fresh: rig seat launch 'lead@team'" }), { continuable: false });
});

test("never on less than a completed turn in this session: still the sign-in", () => {
  for (const [what, n] of [
    ["no hook record at all", node({ agentActivity: null })],
    ["the auth failure itself", node({ agentActivity: { ...STOP, rawEvent: "StopFailure", reason: "provider_auth_error" } })],
    ["a session start (a restart, /login)", node({ agentActivity: { ...STOP, rawEvent: "SessionStart", reason: "session_start_observed" } })],
    ["an idle notification", node({ agentActivity: { ...STOP, rawEvent: "Notification", reason: "notification" } })],
    ["a turn from an earlier session", node({ agentActivity: { ...STOP, eventAt: "2026-12-13T00:30:00Z" } })],
    ["another occupant's record (generation_mismatch)", node({ agentActivity: OTHER })],
    ["a pane reading, not the hook", node({ agentActivity: { ...STOP, evidenceSource: "tmux_session" } })],
  ]) {
    _forgetAnswered();
    assert.equal(startupOf(n)?.signinNeeded, "claude", what);
    assert.equal(contextPendingOf(n), null, what);
  }
  assert.equal(contextPendingOf(node({ startupStatus: "ready" })), null, "a ready seat");
  assert.equal(contextPendingOf(node({ latestError: "Startup requires attention: trust this folder?" })), null, "another startup attention isn't this");
});

test("the card and the page: the line, and Give it its notes only on this machine when Core can continue", () => {
  const agent = { id: "lead@team", name: "workshop-lead", app: "claude-code", rig: "team", state: "running", capabilities: { conversation: true, terminal: true },
    about: { runtime: "claude-code", signinNeeded: null, contextPending: { continuable: true }, thisMachine: true } };
  const m = buildModel({ hereName: "Studio", agents: [agent] });
  const row = m.locations.flatMap((l) => l.rows).find((r) => r.id === "lead@team");
  assert.equal(row.says, NOTES_WORDS.line("workshop-lead"));
  assert.deepEqual(row.notes, { continuable: true, here: true });
  const ctx = { href: (/** @type {any} */ o) => (o.agent ? `/agents/${o.agent}` : "/"), api: async () => ({ ok: true }), has: () => false, lead: "" };
  const card = toHtml(cardTpl(row, ctx, "Studio", "default"));
  assert.match(card, /workshop-lead started without its setup notes, so it may not know this team's work yet\./);
  assert.match(card, /data-give-notes="lead@team">Give it its notes</);
  assert.doesNotMatch(card, /isn't signed in/);
  const paired = toHtml(notesTpl({ id: "lead@team", name: "workshop-lead", notes: { continuable: true, here: false } }, ctx));
  assert.match(paired, /started without its setup notes/); assert.doesNotMatch(paired, /data-give-notes/, "another machine's agent: no action from here");
  const why = toHtml(notesTpl({ id: "x", name: "x", notes: { continuable: false, here: true, why: "this start didn't keep its startup context for continuing" } }, ctx));
  assert.match(why, /data-notes-why>this start didn't keep/, "Core can't continue: its reason");
  assert.deepEqual([NOTES_WORDS.give, NOTES_WORDS.done("workshop-lead"), NOTES_WORDS.failed], ["Give it its notes", "Done. workshop-lead has its setup notes now.", "That didn't go through. Try again in a minute."]);
});

async function host(t, { continueAnswer = { status: 200, body: { ok: true } }, nodeExtra = {} } = {}) {
  const seat = "lead@team", writes = [];
  const cfg = { port: 0, daemon: "http://core.invalid", sdkRuntime: "http://sdk.invalid", workspace: "QA", lead: seat, customer: "owner@team", owner: { name: "Owner" }, origins: [], writes: true, appsRoot: null, roots: {}, dataDir: null, tokenWaitMs: 1, tokenPollMs: 1 };
  const response = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
    const u = new URL(url);
    if (u.origin === cfg.sdkRuntime) return response({ current: { claude: { signedIn: true, since: "2026-12-13T00:44:00Z" } } });
    if (u.pathname === "/api/ps") return response([{ rigId: "team", name: "team" }]);
    if (u.pathname === "/api/rigs/team/nodes") return response([{ rigId: "team", ...node(nodeExtra) }]);
    if (init.method === "POST") writes.push({ path: u.pathname });
    if (u.pathname === "/api/seat/continue/lead%40team") return response(continueAnswer.body, continueAnswer.status);
    return response({}, 404);
  };
  const chat = { handle: async (/** @type {any} */ req, /** @type {string} */ verb) => {
    if (verb === "roster") return [200, { groups: [{ agents: [{ key: "lead-key", seat, rig: "team", runtime: "claude-code", logicalId: "workshop.lead", available: true, conversation: "c1", state: "running" }] }] }];
    return [200, { messages: [] }];
  } };
  const h = await createHost(cfg, { fetchImpl, boxChat: chat, accessGate: null }), server = http.createServer(h);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const agents = async () => (await (await fetch(origin + "/api/studio/agents", { headers: { origin } })).json());
  const give = async () => { const r = await fetch(origin + "/api/studio/agents/lead%40team/notes", { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" }); return { status: r.status, body: await r.json() }; };
  return { writes, agents, give };
}

test("served: the roster carries it (never 'needs a sign-in'); Give it its notes runs Core's continue once and says Done", async (t) => {
  const h = await host(t);
  const lead = (await h.agents()).agents?.find((/** @type {any} */ a) => a.id === "lead@team");
  assert.equal(lead?.about?.signinNeeded, null); assert.deepEqual(lead?.about?.contextPending, { continuable: true });
  assert.notEqual(lead?.about?.activity, "needs-input", "not 'waiting at a prompt'");
  const r = await h.give();
  assert.equal(r.status, 200); assert.deepEqual(r.body, { ok: true, words: NOTES_WORDS.done(lead.name) });
  assert.equal(h.writes.filter((w) => w.path === "/api/seat/continue/lead%40team").length, 1);
});

test("served: Core refuses or can't continue: 'That didn't go through', or Core's reason; nothing else is sent", async (t) => {
  const refused = await host(t, { continueAnswer: { status: 409, body: { ok: false, code: "continuation_unavailable" } } });
  assert.deepEqual((await refused.give()).body, { ok: false, why: NOTES_WORDS.failed });
  assert.equal(refused.writes.length, 1, "only the continue");
  const cant = await host(t, { nodeExtra: { startupContinuable: false, startupContinuableReason: "the seat's session has ended" } });
  assert.deepEqual((await cant.give()).body, { ok: false, why: "the seat's session has ended" });
  assert.equal(cant.writes.length, 0, "Core said it can't: nothing sent");
});

test("served: never into a seat that's mid-turn (Core's continue redelivers the whole startup): nothing sent", async (t) => {
  const busy = await host(t, { nodeExtra: { activityState: { display: "working" } } });
  assert.deepEqual((await busy.give()).body, { ok: false, why: NOTES_WORDS.failed });
  assert.equal(busy.writes.length, 0);
});

test("answered stays answered: past Core's 5-minute freshness the turn is still seen, and what Studio saw is remembered", () => {
  assert.equal(startupOf(node({ agentActivity: AGED })), null, "aged out by time alone (stale_runtime_hook keeps rawEvent and eventAt): still answered");
  _forgetAnswered();
  assert.equal(startupOf(node())?.signinNeeded, undefined, "seen answered once (a fresh Stop)");
  for (const later of [{ state: "idle", reason: "pane_idle", evidenceSource: "tmux_session", sampledAt: "2026-12-13T01:20:00Z" },
    { state: "running", reason: "window_activity_motion", evidenceSource: "terminal_activity", sampledAt: "2026-12-13T01:20:00Z" }, OTHER, null])
    assert.equal(startupOf(node({ agentActivity: later })), null, `then ${later?.reason ?? "no record"}: still answered (remembered)`);
  assert.deepEqual(contextPendingOf(node({ agentActivity: null })), { continuable: true }, "and the setup-notes line stays");
});

test("a new auth failure wins what was remembered; the memory goes when the startup attention clears", () => {
  assert.equal(startupOf(node()), null);
  const failed = node({ needsAttention: true, agentActivity: { ...STOP, rawEvent: "StopFailure", reason: "provider_auth_error", eventAt: "2026-12-13T01:30:00Z" } });
  assert.equal(startupOf(failed)?.signinNeeded, "claude", "signed out again");
  assert.equal(startupOf(node({ agentActivity: null }))?.signinNeeded, "claude", "and the old answer isn't used after it");
  assert.equal(startupOf(node()), null);
  assert.equal(startupOf(node({ startupStatus: "ready", agentActivity: null })), null, "Core cleared it");
  assert.equal(startupOf(node({ agentActivity: null }))?.signinNeeded, "claude", "a later startup attention starts unanswered");
});

test("two machines' seats of one name never share an answer: one answered stays answered while the other is fine or still waits", () => {
  const boxA = (extra = {}) => node({ nodeId: "node-box-a", rigId: "rig-box-a", canonicalSessionName: "workshop-lead@hosted", ...extra });
  const boxB = (extra = {}) => node({ nodeId: "node-box-b", rigId: "rig-box-b", canonicalSessionName: "workshop-lead@hosted", ...extra });
  assert.equal(startupOf(boxA()), null, "box A answered");
  assert.equal(startupOf(boxB({ startupStatus: "ready", agentActivity: null })), null, "box B is fine (not at attention): its read forgets only its own");
  assert.equal(startupOf(boxA({ agentActivity: null })), null, "box A is still answered after box B's read");
  assert.equal(startupOf(boxB({ agentActivity: null }))?.signinNeeded, "claude", "box B at attention never inherits box A's answer");
});
