// A Hosted lead relaunched after the box's first sign-in, which then worked, lost its sign-in mid-work and was signed in again. The Sign in
// app names no attempt (a staged login file has no since), so both sign-ins keyed by the seat alone and the second did nothing: no relaunch,
// no wake, the lead left at Core's sign-in error. The time of Core's own error now tells the two sign-ins apart, and a lead that had worked is
// woken once in its own conversation, never started fresh.
import test from 'node:test'; import assert from 'node:assert/strict'; import http from 'node:http';
import { createHost } from '../server/host.mjs';

test('a second sign-in with no attempt named still wakes a lead whose sign-in stopped working after it worked', async (t) => {
  const seat = 'lead@team', launches = [], sends = [];
  const cfg = { port: 0, daemon: 'http://core.invalid', sdkRuntime: 'http://sdk.invalid', workspace: 'QA', lead: seat, customer: 'owner@team', owner: { name: 'Owner' },
    origins: [], writes: true, appsRoot: null, roots: {}, dataDir: null, tokenWaitMs: 1, tokenPollMs: 1, settleMs: 50 };
  // Phase 1: never started (its conversation holds nothing yet), Core's error from the missing login. Phase 2: it worked, then the error again, later.
  let node = { canonicalSessionName: seat, runtime: 'claude-code', logicalId: 'workshop.lead', nodeKind: 'agent', sessionStatus: 'running', startupStatus: 'ready',
    needsAttention: true, agentActivity: { reason: 'provider_auth_error', eventAt: '2026-12-10T07:45:00.000Z' }, startupCompletedAt: null };
  const conversation = 'original-conversation'; let messages = [];
  const response = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === cfg.sdkRuntime) return response({ current: { claude: { signedIn: true, since: null } } });
    if (u.pathname === '/api/ps') return response([{ rigId: 'team' }]);
    if (u.pathname === '/api/rigs/team/nodes') return response([node]);
    if (u.pathname.startsWith('/api/seat/launch-plan/')) return response({ launchable: true });
    if (u.pathname.startsWith('/api/seat/launch/')) { launches.push(u.pathname); return response({ ok: true }); }
    return response({}, 404);
  };
  const chat = { handle: async (req, verb, body) => {
    if (verb === 'roster') return [200, { groups: [{ agents: [{ key: 'lead-key', seat, runtime: 'claude-code', logicalId: 'workshop.lead', available: true, state: 'running', conversation }] }] }];
    if (req?.method === 'POST') { sends.push(body); return [200, { delivery: 'delivered' }]; }
    return [200, { messages }];
  } };
  const h = await createHost(cfg, { fetchImpl, boxChat: chat, accessGate: null }), server = http.createServer(h);
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close()); cfg.port = server.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const post = async () => { const r = await fetch(origin + '/api/studio/agents/after-sign-in', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'claude' }) }); assert.equal(r.status, 200); return r.json(); };

  const first = await post();
  assert.equal(first.relaunched.length, 1, `the first sign-in starts the lead that never started: ${JSON.stringify(first)}`); assert.equal(launches.length, 1);

  // Its sign-in stopped working mid-work: the same process, a conversation with real answers, Core's error at a later time.
  messages = [{ from: 'agent', text: 'I wrote classes.md and asked you about prices.', at: 't1' }, { from: 'agent', text: 'API Error: 401 · Please run /login', at: 't2' }];
  node = { ...node, agentActivity: { reason: 'provider_auth_error', eventAt: '2026-12-10T08:14:10.699Z' } };
  const second = await post();
  assert.deepEqual(second.relaunched, [], 'never started fresh over its work');
  assert.equal(launches.length, 1, 'no fresh launch');
  assert.deepEqual(second.woke, [{ seat, sent: true }], `woken once: ${JSON.stringify(second)}`);
  assert.equal(sends.length, 1); assert.equal(sends[0].conversation, 'original-conversation'); assert.equal(sends[0].text, 'Claude is signed in now (on Accounts). Please carry on.');

  // Reading the same sign-in again, with the same error still held until its next turn: nothing more.
  const third = await post();
  assert.deepEqual(third.woke, []); assert.equal(sends.length, 1); assert.equal(launches.length, 1);
});
