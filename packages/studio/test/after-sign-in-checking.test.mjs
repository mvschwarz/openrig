// Right after a sign-in, Studio started (or woke) the agent that was waiting for it, but Core keeps reporting its old sign-in error
// until the agent's next turn completes. Sign-ins said "Stopped working" right under "Started the agent that was waiting for this sign-in",
// while the agent answered on the new login. The host's own act after Core's error now reads as "checking" (about.signinChecking), never
// lost, until Core reports a newer error or the checking window passes.
import test from 'node:test'; import assert from 'node:assert/strict'; import http from 'node:http';
import { createHost } from '../server/host.mjs';
import { recoveryOf } from '../web/places/agents/recovery.mjs';
import { heldBy } from '../web/places/accounts/index.mjs';

async function hostWith(t, { eventAt, checkingMs } = {}) {
  const seat = 'lead@team';
  const cfg = { port: 0, daemon: 'http://core.invalid', sdkRuntime: 'http://sdk.invalid', workspace: 'QA', lead: seat, customer: 'owner@team', owner: { name: 'Owner' },
    origins: [], writes: true, appsRoot: null, roots: {}, dataDir: null, tokenWaitMs: 1, tokenPollMs: 1, settleMs: 50, ...(checkingMs ? { checkingMs } : {}) };
  // A staged login: signed in, no attempt named (since null), and an account row, so without the host's act this reads as "stopped working".
  const node = { canonicalSessionName: seat, runtime: 'claude-code', logicalId: 'workshop.lead', nodeKind: 'agent', sessionStatus: 'running', startupStatus: 'ready',
    needsAttention: true, agentActivity: { reason: 'provider_auth_error', eventAt }, startupCompletedAt: null };
  const response = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.origin === cfg.sdkRuntime) return response({ current: { claude: { signedIn: true, since: null } }, accounts: { claude: [{ active: true }] } });
    if (u.pathname === '/api/ps') return response([{ rigId: 'team', name: 'team' }]);
    if (u.pathname === '/api/rigs/team/nodes') return response([node]);
    if (u.pathname.startsWith('/api/seat/launch-plan/')) return response({ launchable: true });
    if (u.pathname.startsWith('/api/seat/launch/')) return response({ ok: true });
    return response({}, 404);
  };
  const chat = { handle: async (req, verb) => {
    if (verb === 'roster') return [200, { groups: [{ agents: [{ key: 'lead-key', seat, runtime: 'claude-code', logicalId: 'workshop.lead', available: true, state: 'running', conversation: 'c1' }] }] }];
    if (req?.method === 'POST') return [200, { delivery: 'delivered' }];
    return [200, { messages: [] }];
  } };
  const h = await createHost(cfg, { fetchImpl, boxChat: chat, accessGate: null }), server = http.createServer(h);
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close()); cfg.port = server.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const signIn = async () => (await fetch(origin + '/api/studio/agents/after-sign-in', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'claude' }) })).json();
  const lead = async () => (await (await fetch(origin + '/api/studio/agents', { headers: { origin } })).json()).agents.find((a) => a.id === seat);
  return { signIn, lead };
}

test('after the host starts the agent a sign-in was waiting for, its sign-in reads "checking", never "stopped working"', async (t) => {
  const { signIn, lead } = await hostWith(t, { eventAt: new Date(Date.now() - 60_000).toISOString() });
  const answer = await signIn();
  assert.equal(answer.relaunched.length, 1, JSON.stringify(answer));
  const a = await lead();
  assert.equal(a.about.signinNeeded, "claude", "Core's own fact is kept: " + JSON.stringify(a.about).slice(0, 400));
  assert.equal(a.about.signinChecking, true); assert.equal(a.about.signinLost, false);
  assert.deepEqual(recoveryOf(a), { reason: 'signin', provider: 'claude', lost: false, checking: true });
  assert.deepEqual(heldBy({ agents: [a] }, 'claude', { current: { claude: { signedIn: true } }, accounts: { claude: [{ active: true }] } }), { lost: [], waiting: [], checking: ['lead'] });
});

test('a Core error newer than the host\'s act, or the checking window passing, shows the plain facts again', async (t) => {
  // The error came after the act (a later refusal on the new login): not checking.
  const later = await hostWith(t, { eventAt: new Date(Date.now() + 60_000).toISOString() });
  await later.signIn();
  assert.notEqual((await later.lead()).about.signinChecking, true);
  // The window passed (1 ms here): not checking.
  const passed = await hostWith(t, { eventAt: new Date(Date.now() - 60_000).toISOString(), checkingMs: 1 });
  await passed.signIn(); await new Promise((r) => setTimeout(r, 5));
  assert.notEqual((await passed.lead()).about.signinChecking, true);
});
