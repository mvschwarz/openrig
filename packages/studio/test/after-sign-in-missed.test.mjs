// An owner's request reached a fresh lead before its first sign-in and was refused at the banner. The
// credential was staged; guidance notices then gave the lead good turns on the new login, which cleared Core's sign-in error seconds before
// the owner's Sign-ins asked after-sign-in. Studio saw no seat held, woke nobody, and the request stayed unanswered. A running, idle Claude
// whose recent replies include the banner, though its latest doesn't, gets one wake in its own conversation: never a launch, never while working.
import test from 'node:test'; import assert from 'node:assert/strict'; import http from 'node:http';
import { createHost } from '../server/host.mjs';

async function hostWith(t, { messages, display = 'idle', nodeOverride = {} }) {
  const seat = 'lead@team', launches = [], sends = [];
  const cfg = { port: 0, daemon: 'http://core.invalid', sdkRuntime: 'http://sdk.invalid', workspace: 'QA', lead: seat, customer: 'owner@team', owner: { name: 'Owner' },
    origins: [], writes: true, appsRoot: null, roots: {}, dataDir: null, tokenWaitMs: 1, tokenPollMs: 1, settleMs: 50 };
  // Healthy now: Core holds nothing (needsAttention false), the session finished starting long ago.
  const node = { canonicalSessionName: seat, runtime: 'claude-code', logicalId: 'workshop.lead', nodeKind: 'agent', sessionStatus: 'running', startupStatus: 'ready',
    needsAttention: false, activityState: { display }, startupCompletedAt: '2026-12-10T16:00:57.356Z', ...nodeOverride };
  const response = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.origin === cfg.sdkRuntime) return response({ current: { claude: { signedIn: true, since: null } } });
    if (u.pathname === '/api/ps') return response([{ rigId: 'team', name: 'team' }]);
    if (u.pathname === '/api/rigs/team/nodes') return response([node]);
    if (u.pathname.startsWith('/api/seat/launch')) { launches.push(u.pathname); return response({ ok: true, launchable: true }); }
    return response({}, 404);
  };
  const chat = { handle: async (req, verb, body) => {
    if (verb === 'roster') return [200, { groups: [{ agents: [{ key: 'lead-key', seat, runtime: 'claude-code', logicalId: 'workshop.lead', available: true, state: 'running', conversation: 'c1' }] }] }];
    if (req?.method === 'POST') { sends.push(body); return [200, { delivery: 'delivered' }]; }
    return [200, { messages }];
  } };
  const h = await createHost(cfg, { fetchImpl, boxChat: chat, accessGate: null }), server = http.createServer(h);
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close()); cfg.port = server.address().port;
  const origin = `http://127.0.0.1:${cfg.port}`;
  const post = async () => (await fetch(origin + '/api/studio/agents/after-sign-in', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'claude' }) })).json();
  return { post, launches, sends };
}
// Times as the read gives them (ISO), relative to now: the recorded refusal came 67 s before the after-sign-in ask.
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const refusedThenNotices = [
  { from: 'agent', text: 'Not logged in · Please run /login', at: ago(130_000) },   // the identity context
  { from: 'agent', text: 'Not logged in · Please run /login', at: ago(67_000) },    // the owner's request, handed off
  { from: 'agent', text: 'Got it: workspace-basics.', at: ago(7_000) },     // guidance notices on the new login
  { from: 'agent', text: 'Got it: leading-the-work.', at: ago(6_000) },
];

test('a healthy, idle lead whose request was refused at the banner before the sign-in is woken once, never launched', async (t) => {
  const { post, launches, sends } = await hostWith(t, { messages: refusedThenNotices });
  const first = await post();
  assert.deepEqual(first.woke, [{ seat: 'lead@team', sent: true }], JSON.stringify(first));
  assert.deepEqual(first.relaunched, []); assert.equal(launches.length, 0, 'never a launch');
  assert.equal(sends.length, 1); assert.equal(sends[0].conversation, 'c1'); assert.equal(sends[0].text, 'Claude is signed in now (on Accounts). Please carry on.');
  const again = await post();
  assert.deepEqual(again.woke, []); assert.equal(sends.length, 1, 'once per sign-in');
});

test('not while it works, and not when no recent reply was the banner', async (t) => {
  const working = await hostWith(t, { messages: refusedThenNotices, display: 'working' });
  assert.deepEqual((await working.post()).woke, []); assert.equal(working.sends.length, 0);
  const clean = await hostWith(t, { messages: [{ from: 'agent', text: 'Got it: workspace-basics.', at: 't1' }] });
  assert.deepEqual((await clean.post()).woke, []); assert.equal(clean.sends.length, 0);
});

test('an old banner owes nothing: a startup banner from the day before, answered since, never wakes the lead on a later sign-in', async (t) => {
  const day = 24 * 60 * 60_000;
  const old = await hostWith(t, { messages: [
    { from: 'agent', text: 'Not logged in · Please run /login', at: ago(day) },
    { from: 'agent', text: 'Done: the request is answered.', at: ago(day - 60_000) },
    { from: 'agent', text: 'Got it: leading-the-work.', at: ago(5_000) },
  ] });
  assert.deepEqual((await old.post()).woke, []); assert.equal(old.sends.length, 0);
  // A banner whose time can't be read never counts either.
  const timeless = await hostWith(t, { messages: [{ from: 'agent', text: 'Not logged in · Please run /login', at: '' }, { from: 'agent', text: 'Got it.', at: ago(5_000) }] });
  assert.deepEqual((await timeless.post()).woke, []); assert.equal(timeless.sends.length, 0);
});

test('a request refused hours before the sign-in is still owed: the lead is woken once', async (t) => {
  const late = await hostWith(t, { messages: [
    { from: 'agent', text: 'Not logged in · Please run /login', at: ago(5 * 60 * 60_000) },   // refused in the morning
    { from: 'agent', text: 'Got it: workspace-basics.', at: ago(7_000) },              // the afternoon's sign-in, guidance first
  ] });
  assert.deepEqual((await late.post()).woke, [{ seat: 'lead@team', sent: true }]); assert.equal(late.sends.length, 1);
});

for (const [name, options] of [
  ['a permission prompt', { display: 'needs-input' }],
  ['unknown activity', { display: 'unknown' }],
  ['missing activity', { nodeOverride: { activityState: undefined } }],
  ['a pending startup', { nodeOverride: { startupStatus: 'pending', startupCompletedAt: null } }],
  ['a startup in progress', { nodeOverride: { startupStatus: 'starting', startupCompletedAt: null } }],
]) test(`missed recovery leaves ${name} alone`, async (t) => {
  const h = await hostWith(t, { messages: refusedThenNotices, ...options });
  assert.deepEqual((await h.post()).woke, [], 'only a known idle seat with a ready startup is eligible');
  assert.equal(h.sends.length, 0); assert.equal(h.launches.length, 0);
});

test('two refused turns and seven guidance turns fit the twenty-reply window; older banners expire', async (t) => {
  const good = Array.from({ length: 14 }, (_, i) => ({ from: 'agent', text: `Read and acknowledged guidance ${i + 1}.` }));
  const h = await hostWith(t, { messages: [...refusedThenNotices.slice(0, 2), ...good] });
  const results = await Promise.all([h.post(), h.post()]);
  assert.equal(results.flatMap((r) => r.woke).length, 1); assert.equal(h.sends.length, 1);
  assert.equal(h.launches.length, 0, 'the measured timeline only wakes the existing conversation');
  const boundary = await hostWith(t, { messages: [refusedThenNotices[0], ...Array.from({ length: 19 }, () => good[0])] });
  assert.equal((await boundary.post()).woke.length, 1, 'the twentieth own reply is still recent');
  const old = await hostWith(t, { messages: [refusedThenNotices[0], ...Array.from({ length: 20 }, () => good[0])] });
  assert.deepEqual((await old.post()).woke, []); assert.equal(old.sends.length, 0);
});
