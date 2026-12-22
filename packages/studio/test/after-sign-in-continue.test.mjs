// A lead's startup turn was refused at Claude's sign-in screen, and Core held that startup as owed. After a sign-in, Studio woke or
// relaunched the lead, so it went on working WITHOUT its startup context, while Core's startupStatus stayed attention_required (the
// header then said it had stopped working and needed a sign-in). Core's own continue (POST /api/seat/continue/<seat>) delivers the whole
// startup to the same conversation and completes it, so after a sign-in that's what Studio does first. Core's real refusal text below.
import test from 'node:test'; import assert from 'node:assert/strict'; import http from 'node:http';
import { createHost } from '../server/host.mjs';

const REFUSAL = "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context. Continuing delivers the whole startup again, the refused turn included.; After resolving it in lead@team, run: rig seat continue 'lead@team'";

async function signIn(t, { continueAnswer, node = {} }) {
  const seat = 'lead@team', writes = [], sends = [];
  const cfg = { port: 0, daemon: 'http://core.invalid', sdkRuntime: 'http://sdk.invalid', workspace: 'QA', lead: seat, customer: 'owner@team', owner: { name: 'Owner' }, origins: [], writes: true, appsRoot: null, roots: {}, dataDir: null, tokenWaitMs: 1, tokenPollMs: 1 };
  const response = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === cfg.sdkRuntime) return response({ current: { claude: { signedIn: true, since: '2026-01-05T10:00:00Z' } } });
    if (u.pathname === '/api/ps') return response([{ rigId: 'team' }]);
    if (u.pathname === '/api/rigs/team/nodes') return response([{ canonicalSessionName: seat, runtime: 'claude-code', logicalId: 'workshop.lead', nodeKind: 'agent', sessionStatus: 'running',
      startupStatus: 'attention_required', latestErrorStage: 'post_delivery_readiness', latestError: REFUSAL, needsAttention: true, ...node }]);
    if (init.method === 'POST') writes.push({ path: u.pathname, body: JSON.parse(init.body || '{}') });
    if (u.pathname === '/api/seat/continue/lead%40team') return response(continueAnswer.body, continueAnswer.status);
    if (u.pathname.startsWith('/api/seat/stop/')) return response({ code: 'already_stopped' }, 409);
    if (u.pathname === '/api/rigs/team/nodes/workshop.lead/launch') return response({ ok: true });
    return response({}, 404);
  };
  const chat = { handle: async (req, verb, body) => {
    if (verb === 'roster') return [200, { groups: [{ agents: [{ key: 'lead-key', seat, runtime: 'claude-code', logicalId: 'workshop.lead', available: true, conversation: 'original-conversation', state: 'running' }] }] }];
    if (req?.method === 'POST') { sends.push(body); return [200, { delivery: 'delivered' }]; }
    return [200, { messages: [{ from: 'me', text: 'Make the seed label template.', at: 't1' }, { from: 'agent', text: 'Not logged in · Please run /login', at: 't2' }] }];
  } };
  const h = await createHost(cfg, { fetchImpl, boxChat: chat, accessGate: null }), server = http.createServer(h);
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close()); cfg.port = server.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const post = async () => { const r = await fetch(origin + '/api/studio/agents/after-sign-in', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'claude' }) }); assert.equal(r.status, 200); return r.json(); };
  const answers = await Promise.all([post(), post()]);
  return { writes, sends, answers };
}

test("after a sign-in, an owed startup is continued by Core in the same conversation: no wake, no relaunch, once", async (t) => {
  const { writes, sends, answers } = await signIn(t, { continueAnswer: { status: 200, body: { ok: true } } });
  assert.equal(writes.filter((w) => w.path === '/api/seat/continue/lead%40team').length, 1, "Core's continue, once for two asks");
  assert.equal(writes.filter((w) => w.path.includes('/launch') || w.path.startsWith('/api/seat/stop/')).length, 0, 'no stop, no launch');
  assert.equal(sends.length, 0, 'no wake: the startup Core delivers includes the refused turn');
  assert.deepEqual(answers.flatMap((a) => a.relaunched), [{ seat: 'lead@team', launched: true, continued: true }], "it reads as started (the page's 'Started the agent that was waiting for this sign-in')");
});

test("Core won't continue (409 with its code): today's path runs (a running lead with the person's request gets one wake)", async (t) => {
  const { writes, sends } = await signIn(t, { continueAnswer: { status: 409, body: { ok: false, code: 'continuation_unavailable' } } });
  assert.equal(writes.filter((w) => w.path === '/api/seat/continue/lead%40team').length, 1);
  assert.equal(sends.length, 1, 'the existing wake');
  assert.equal(sends[0].text, 'Claude is signed in now (on Accounts). Please carry on.');
});

// A continue that may have gone through (no answer, a timeout, a 5xx) is never followed by a wake or launch, which would
// answer the refused turn twice. Only Core's definite refusals (409 with its code, 404 for a Core without the route) fall through.
test("an unconfirmed continue (a 5xx, or no answer) sends nothing more; a 404 (no route) falls through like a 409", async (t) => {
  for (const status of [503, 500]) {
    const r = await signIn(t, { continueAnswer: { status, body: { error: 'down' } } });
    assert.equal(r.sends.length, 0, `${status}: no wake`);
    assert.equal(r.writes.filter((w) => w.path.includes('/launch') || w.path.startsWith('/api/seat/stop/')).length, 0, `${status}: no stop or launch`);
    assert.deepEqual(r.answers.flatMap((a) => a.relaunched), [{ seat: 'lead@team', launched: false, why: "OpenRig didn't confirm it continued this agent's start, so nothing else was sent" }]);
  }
  // An answered refusal that isn't Core's continue refusal (another 4xx, or a 2xx without ok) says it didn't continue, and sends nothing.
  for (const answer of [{ status: 400, body: { error: 'bad' } }, { status: 200, body: { ok: false } }]) {
    const r = await signIn(t, { continueAnswer: answer });
    assert.equal(r.sends.length, 0, `${answer.status}: no wake`);
    assert.deepEqual(r.answers.flatMap((a) => a.relaunched), [{ seat: 'lead@team', launched: false, why: "OpenRig didn't continue this agent's start, so nothing else was sent" }]);
  }
  const old = await signIn(t, { continueAnswer: { status: 404, body: {} } });
  assert.equal(old.sends.length, 1, 'a Core without the route: today\'s wake');
});

// Core's node inventory: startupContinuable true, false (with startupContinuableReason), or null when no startup is owed.
test("Core's startupContinuable decides where Core reports it; only an older Core (no field) is read from the words", async (t) => {
  const asked = (r) => r.writes.filter((w) => w.path.startsWith('/api/seat/continue/')).length;
  const ok = { status: 200, body: { ok: true } };
  assert.equal(asked(await signIn(t, { continueAnswer: ok, node: { startupContinuable: false, startupContinuableReason: 'continuing isn\'t offered for a resumed start' } })), 0, 'false: never asked');
  assert.equal(asked(await signIn(t, { continueAnswer: ok, node: { startupContinuable: null } })), 0, "null (no startup owed): never asked, even though the words name continue (an earlier session's error)");
  assert.equal(asked(await signIn(t, { continueAnswer: ok, node: { startupContinuable: true, latestError: 'Claude cannot continue until the user logs in.' } })), 1, 'true: asked, whatever the words');
});
