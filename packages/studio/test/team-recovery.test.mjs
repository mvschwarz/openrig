// Team recovery: one reason per stuck agent, and Needs you's conditions (a team waiting for a sign-in, a
// stopped agent with open work) that clear themselves. Invented agents and rows; nothing reaches a real Core.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startupOf, agentOf } from '../server/places/machines.mjs';
import { aboutOf } from '../server/host.mjs';
import { recoveryOf, signinLine } from '../web/places/agents/recovery.mjs';
import { conditionsOf, createConditionHistory, HISTORY_MS, signinsOn, machineRead } from '../server/places/recovery.mjs';
import { handle as needs } from '../server/places/needs.mjs';
import needsPlace from '../web/places/needs/index.mjs';
import { _closeStores, _resetAgents } from '../server/places/lib/context.mjs';
import { fakeEl } from './browser/tpl-string.mjs';

const dirs = []; test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

test('Core facts: a sign-in that stopped working (Claude refused mid-session, Codex refused its token) is told from one never made', () => {
  const lostClaude = { runtime: 'claude-code', needsAttention: true, agentActivity: { reason: 'provider_auth_error' }, canonicalSessionName: 'lead@team' };
  assert.deepEqual(startupOf(lostClaude), { needsInput: 'sign_in', signinNeeded: 'claude', coreAuthError: true });
  const codexRefused = { runtime: 'codex', startupStatus: 'attention_required', latestError: 'Startup requires attention: Codex could not refresh the stored access token; an operator must sign in again before the session can resume.' };
  assert.equal(startupOf(codexRefused).signinLost, true);
  const codexNever = { runtime: 'codex', startupStatus: 'attention_required', latestError: 'Startup requires attention: Codex needs you to sign in.' };
  assert.deepEqual(startupOf(codexNever), { needsInput: 'sign_in', signinNeeded: 'codex', signinLost: false });
  const claudeNever = { runtime: 'claude-code', startupStatus: 'attention_required', latestError: 'Startup requires attention: Claude cannot continue until the user logs in.' };
  assert.equal(startupOf(claudeNever).signinLost, false);
  assert.equal(startupOf({ runtime: 'claude-code', sessionStatus: 'running' }), null);
  // Both readers carry it: this machine's About and another machine's agent.
  assert.equal(aboutOf({ ...lostClaude, sessionStatus: 'running' }).signinLost, false, 'the fresh missing-login hook proves no earlier account');
  assert.equal(aboutOf({ ...lostClaude, sessionStatus: 'running' }, { current: { claude: { signedIn: true } } }).signinLost, true, 'a real failure still overrides a green app');
  assert.equal(aboutOf({ runtime: 'claude-code', sessionStatus: 'running' }).signinLost, false);
  assert.equal(agentOf({ ...lostClaude, sessionStatus: 'running' }, 'mac1').signinLost, false, 'another machine without account evidence stays plain');
});

// Core keeps a provider_auth_error until the agent's next turn, so right after a FIRST sign-in the agent
// still reads as held. That sign-in came after Core's error: it answers it, it never "stopped working". One made before the error did.
test('a sign-in made after Core\'s error never reads as one that stopped working; one made before it does', async () => {
  const { signinLostWithAccount } = await import('../web/places/agents/recovery.mjs');
  const err = '2026-12-06T16:00:00.000Z';
  const node = { runtime: 'claude-code', needsAttention: true, agentActivity: { reason: 'provider_auth_error', eventAt: err, sampledAt: '2026-12-06T16:10:00.000Z' }, sessionStatus: 'running', canonicalSessionName: 'lead@team' };
  assert.equal(startupOf(node).signinErrorAt, err, 'the error\'s own time, never when it was read');
  assert.equal(agentOf(node, 'mac1').signinErrorAt, err);
  const after = { current: { claude: { signedIn: true, since: '2026-12-06T16:05:00.000Z' } } }, before = { current: { claude: { signedIn: true, since: '2026-12-01T09:00:00.000Z' } } };
  assert.equal(aboutOf(node, after).signinLost, false, 'the first sign-in that answers it');
  assert.equal(aboutOf(node, before).signinLost, true, 'a sign-in from before the error stopped working');
  assert.equal(aboutOf(node, { current: { claude: { signedIn: true } } }).signinLost, true, 'no since: as before');
  const { agentActivity: { eventAt, ...noTime } } = node;
  assert.equal(aboutOf({ ...node, agentActivity: noTime }, after).signinLost, true, 'no error time: as before');
  // The page's own read: the roster carries signinErrorAt on about.
  assert.equal(signinLostWithAccount({ about: { signinNeeded: 'claude', signinErrorAt: err } }, after.current), false);
  assert.equal(signinLostWithAccount({ about: { signinNeeded: 'claude', signinErrorAt: err } }, before.current), true);
});

test('one reason per agent, in order: sign-in, stopped, at a prompt, waiting on you; nothing for working, idle or unknown', () => {
  const signedOutStopped = { state: 'stopped', about: { signinNeeded: 'claude', signinLost: true } };
  assert.deepEqual(recoveryOf(signedOutStopped), { reason: 'signin', provider: 'claude', lost: true }, 'Restart alone won\'t help it');
  assert.equal(recoveryOf({ state: 'exited', about: {} }).reason, 'stopped');
  assert.equal(recoveryOf({ state: 'running', about: { activity: 'needs-input' } }, { asked: true }).reason, 'prompt');
  assert.equal(recoveryOf({ state: 'running', about: { activity: 'idle' } }, { asked: true }).reason, 'asked');
  for (const activity of ['working', 'idle', 'unknown', null]) assert.equal(recoveryOf({ state: 'running', about: { activity } }), null, `${activity}: no repair`);
  assert.equal(recoveryOf({ state: 'mystery' }), null, 'an unknown state is never called stopped');
  assert.equal(recoveryOf({ signinNeeded: 'codex', state: 'running' }).provider, 'codex', 'another machine\'s agent carries the fact on itself');
  assert.equal(signinLine('claude', true), "This agent's Claude sign-in stopped working.");
  assert.equal(signinLine('codex', false), "This agent isn't signed in to Codex.");
});

const here = (agents) => ({ name: 'Bench', agents });
const lead = (over = {}) => ({ id: 'lead@team', name: 'lead', state: 'running', about: {}, ...over });

test('conditions: who can\'t work and why, grouped by machine and provider, with the one action; nothing for a healthy team', async () => {
  assert.deepEqual(await conditionsOf({ here: here([lead({ about: { activity: 'idle' } }), lead({ id: 'w@team', name: 'w', state: 'stopped' })]) }), [],
    'healthy idle, and a stopped agent with nothing open (stopped on purpose): no card');
  const two = await conditionsOf({ here: here([lead({ about: { signinNeeded: 'claude' } }), lead({ id: 'w@team', name: 'w', about: { signinNeeded: 'claude' } })]) });
  assert.equal(two.length, 1);
  assert.equal(two[0].title, "2 agents on Bench can't work until Claude is signed in");
  assert.deepEqual(two[0].action, { label: 'Sign in', href: '/accounts', external: false });
  const lost = await conditionsOf({ here: here([lead({ about: { signinNeeded: 'claude', signinLost: true } })]) });
  assert.equal(lost[0].title, "lead on Bench can't work until you sign in to Claude again");
  assert.equal(lost[0].action.label, 'Sign in again');
  // A second machine's lead waiting for Claude, said on the home Studio.
  const far = await conditionsOf({ here: here([]), machines: [{ id: 'mss2', name: 'Research', page: 'https://research.example/', agents: [{ id: 'm:mss2:research-lead@r', name: 'research-lead', state: 'running', signinNeeded: 'claude' }] }] });
  assert.equal(far[0].title, "research-lead on Research can't work until Claude is signed in");
  assert.deepEqual(far[0].action, { label: 'Sign in', href: 'https://research.example/accounts', external: true });
  const nopage = await conditionsOf({ here: here([]), machines: [{ id: 'm2', name: 'Spare', agents: [{ id: 'x', name: 'x', state: 'running', signinNeeded: 'codex' }] }] });
  assert.equal(nopage[0].action, null); assert.equal(nopage[0].note, "Sign in on Spare's own Studio.");
  assert.equal(signinsOn('not a url'), null);
});

test('conditions: an agent that stopped unexpectedly with open work gets one card naming the item and Restart; one stopped on purpose gets none, and a signed-out one the sign-in card only', async () => {
  const asked = [];
  const openOf = async (a) => { asked.push(a.id); return a.id === 'w@team' || a.id === 'z@team' ? { id: 'qitem-20261206120000-aaaaaaaa', title: 'Write the release notes' } : null; };
  const cards = await conditionsOf({ here: here([lead({ id: 'w@team', name: 'writer', state: 'detached' }), lead({ id: 'x@team', name: 'x', state: 'exited', about: { signinNeeded: 'codex' } }), lead({ id: 'y@team', name: 'y', state: 'detached' }), lead({ id: 'z@team', name: 'z', state: 'stopped' })]), openOf });
  assert.deepEqual(cards.map((c) => c.kind), ['signin', 'stopped']);
  const s = cards.find((c) => c.kind === 'stopped');
  assert.equal(s.title, 'writer has stopped with work open: Write the release notes');
  assert.deepEqual(s.action, { label: 'Restart writer', href: '/agents/w%40team?restart=1', external: false });
  assert.deepEqual(asked, ['w@team', 'y@team'], 'open work is read only for agents that stopped unexpectedly, never for a signed-out one');
});

test('history: a condition keeps its first-seen time, clears itself when its cause clears, and shows in History as cleared for a day', () => {
  let t = Date.parse('2026-12-06T12:00:00Z');
  const h = createConditionHistory({ now: () => t });
  const card = { id: 'recovery:signin:here:claude', kind: 'signin', title: 'x', action: { label: 'Sign in', href: '/accounts' } };
  assert.equal(h.note([card]).current[0].at, '2026-12-06T12:00:00.000Z');
  t += 60_000; assert.equal(h.note([card]).current[0].at, '2026-12-06T12:00:00.000Z', 'still the first time it was seen');
  t += 60_000; const gone = h.note([]);
  assert.deepEqual(gone.current, []);
  assert.equal(gone.cleared[0].layer, 'decided'); assert.equal(gone.cleared[0].clearedAt, '2026-12-06T12:02:00.000Z'); assert.equal(gone.cleared[0].action, null);
  t += HISTORY_MS + 1; assert.deepEqual(h.note([]).cleared, [], 'gone after a day');
  t += 1; assert.equal(h.note([card]).current[0].at, new Date(t).toISOString(), 'back again: a new condition, from now');
});

// A cause that couldn't be read this time (a failed roster, an unreachable machine, a failed queue read) never files
// the card as "Cleared" to bring it back later with a new Since; only a read that shows the cause gone clears it.
test("history: a card whose cause couldn't be read stays current with its first Since; a read that shows it gone clears it", async () => {
  let t = Date.parse('2026-12-06T12:00:00Z');
  const h = createConditionHistory({ now: () => t });
  const far = { id: 'recovery:signin:mss2:claude', kind: 'signin', title: 'x' }, stop = { id: 'recovery:stopped:w@team', kind: 'stopped', title: 'y' };
  h.note([far, stop]);
  t += 60_000; let v = h.note([], ['recovery:signin:mss2:', 'recovery:stopped:w@team']);
  assert.deepEqual(v.current.map((c) => [c.id, c.at]), [[far.id, '2026-12-06T12:00:00.000Z'], [stop.id, '2026-12-06T12:00:00.000Z']]);
  assert.deepEqual(v.cleared, [], 'nothing Cleared from a failed read');
  t += 60_000; v = h.note([]);
  assert.deepEqual(v.current, []); assert.equal(v.cleared.length, 2, 'read again and gone: Cleared');
  // conditionsOf: an open-work read that fails is unknown, never "nothing open".
  const unknown = [];
  const cards = await conditionsOf({ here: here([lead({ id: 'w@team', name: 'w', state: 'detached' })]), openOf: async () => { throw new Error('queue down'); }, unknown });
  assert.deepEqual(cards, []); assert.deepEqual(unknown, ['recovery:stopped:w@team']);
});

// The Needs you server with an invented daemon (no asks waiting) and the host's conditions.
function daemon() {
  const d = async (p) => { const u = new URL(p, 'http://d');
    if (u.pathname === '/api/rigs') return { status: 200, body: [] };
    if (u.pathname === '/api/team-operations/capabilities') return { status: 200, body: { capabilities: { 'needs-me.read': 'supported' } } };
    if (u.pathname === '/api/attention') return { status: 200, body: { readAt: '2026-12-06T12:00:00Z', perspective: { basis: 'chosen-here' }, items: [], sources: [] } };
    if (u.pathname === '/api/queue/list') return { status: 200, body: [] };
    return { status: 404, body: null }; };
  d.post = async () => ({ status: 200, body: { ok: true } }); d.get = d; return d;
}
const cfgOf = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), 'needs-recovery-')); dirs.push(x); return { daemon: 'http://fake', dataDir: path.join(x, 'data'), daemonId: 'daemon-recovery-01', roots: { work: x }, lead: 'lead@team' }; };
async function call(p, { recovery, url } = {}) {
  const r = { code: 0, body: null };
  await needs({ method: 'GET', url: url ?? `http://x/api/places/needs/${p}` }, {}, { path: p, viewer: { owner: true, name: 'Maya', entityId: 'maya' }, daemon: daemon(), cfg: cfgOf(),
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => '{}', ...(recovery ? { recovery } : {}) });
  return r;
}

test('Needs you server: the conditions count in the badge and lead Current; cleared ones are History; without them, nothing changes', async () => {
  const cur = { id: 'recovery:signin:here:claude', recovery: true, layer: 'current', kind: 'signin', title: "lead on Bench can't work until Claude is signed in", action: { label: 'Sign in', href: '/accounts' } };
  const old = { id: 'recovery:stopped:w@team', recovery: true, layer: 'decided', kind: 'stopped', title: 'w has stopped with work open: x', clearedAt: '2026-12-06T11:00:00.000Z', action: null };
  const recovery = async () => ({ current: [cur], cleared: [old] });
  assert.equal((await call('badge', { recovery })).body.count, 1, 'the badge is how a returning person finds out');
  const items = await call('items', { recovery });
  assert.deepEqual(items.body.items.map((i) => i.id), [cur.id]); assert.equal(items.body.counts.current, 1);
  const hist = await call('items', { recovery, url: 'http://x/api/places/needs/items?layer=decided' });
  assert.ok(hist.body.items.some((i) => i.id === old.id), 'cleared: in History');
  assert.equal((await call('badge')).body.count, 0, 'no conditions given: as before');
  assert.equal((await call('badge', { recovery: async () => { throw new Error('down'); } })).body.count, 0, 'unreadable conditions never break Needs you');
  // The badge asks for kept conditions and to freshen them (the host's one shared read, behind it); Needs you's items read them.
  const asked = []; const spy = async (_c, o) => { asked.push([o?.keptOnly === true, o?.freshen === true]); return { current: [cur], cleared: [] }; };
  await call('badge', { recovery: spy }); await call('items', { recovery: spy });
  assert.deepEqual(asked, [[true, true], [false, false]]);
});

test("the badge (and Home, which reads it) counts what a fresh read finds before Needs you is opened; a read still running with nothing kept is n+, never a sure 0", async () => {
  const cur = { id: 'recovery:prompt:here:reviewer@team', recovery: true, layer: 'current', kind: 'prompt', title: 'reviewer is at a prompt', action: null };
  // The host with nothing kept yet: only a freshened read finds the agent at its prompt.
  const fresh = async (_c, o) => (o?.freshen || !o?.keptOnly ? { current: [cur], cleared: [] } : null);
  assert.equal((await call('badge', { recovery: fresh })).body.count, 1, 'a fresh Studio: the prompt counts before any Needs you read');
  // The read is slow and nothing is kept: the badge answers within the grace, unknown rather than nothing waiting.
  const slow = async (_c, o) => (o?.freshen ? new Promise((r) => setTimeout(() => r({ current: [cur], cleared: [] }), 3000)) : null);
  const t = Date.now();
  const b = (await call('badge', { recovery: slow })).body;
  assert.ok(Date.now() - t < 1500, `answered in ${Date.now() - t} ms`);
  assert.deepEqual([b.count, b.partial], [0, true], "unknown: Home shows no 'Nothing needs you', the badge no sure 0");
  // Kept conditions answer at once, as before.
  assert.equal((await call('badge', { recovery: async () => ({ current: [cur], cleared: [] }) })).body.count, 1);
});

test("the badge on a slow, quiet machine: a kept read with nothing in it is a sure 0 while the read refreshes; an unread or missing one stays n+", async () => {
  const cur = { id: 'recovery:prompt:here:reviewer@team', recovery: true, layer: 'current', kind: 'prompt', title: 'reviewer is at a prompt', action: null };
  // The freshened read runs past the grace; the kept read is what answers.
  const slowWith = (kept) => async (_c, o) => (o?.freshen ? new Promise((r) => setTimeout(() => r(kept), 3000)) : kept);
  const badge = async (kept) => { const t = Date.now(); const b = (await call('badge', { recovery: slowWith(kept) })).body; assert.ok(Date.now() - t < 1500, `answered in ${Date.now() - t} ms`); return [b.count, b.partial ?? false]; };
  assert.deepEqual(await badge({ current: [], cleared: [] }), [0, false], 'kept and empty: nothing is waiting, a sure 0 (Home says so)');
  assert.deepEqual(await badge({ current: [cur], cleared: [] }), [1, false], 'a kept count above 0: as before');
  assert.deepEqual(await badge({ current: [], cleared: [], unread: true }), [0, true], "this machine's roster unread: n+, never a sure 0");
  assert.deepEqual(await badge({ cleared: [] }), [0, true], 'a kept read with no conditions list: unknown, n+');
  assert.deepEqual(await badge(null), [0, true], 'nothing kept: n+, never a sure 0');
});

test('Needs you page: a condition names who can\'t work, with its one action and no Answer; a cleared one reads Cleared, with no action', async () => {
  const prev = globalThis.document; globalThis.document = { querySelector: () => ({}) };
  try {
    const cur = { id: 'recovery:signin:mss2:claude', recovery: true, layer: 'current', kind: 'signin', where: 'Research', at: '2026-12-06T12:00:00.000Z', title: "research-lead on Research can't work until Claude is signed in", action: { label: 'Sign in', href: 'https://research.example/accounts', external: true }, note: '' };
    const el = fakeEl({ innerHTML: '', addEventListener() {} });
    const data = { known: true, viewKey: 'rec-1', items: [cur], counts: { current: 1 }, workstreams: [], canWrite: true };
    await needsPlace.main(el, { stream: 'all', layer: 'current' }, { api: async () => data, store: { get: (_k, f) => f }, href: () => '/', badge() {} }, new AbortController().signal);
    assert.match(el.innerHTML, /research-lead on Research can't work until Claude is signed in/);
    assert.match(el.innerHTML, /data-recovery-go href="https:\/\/research\.example\/accounts" target="_blank"/);
    assert.doesNotMatch(el.innerHTML.split('data-recovery="signin"')[1] ?? '', /Answer|Later|Hide/);
  } finally { if (prev === undefined) delete globalThis.document; else globalThis.document = prev; }
});

test('a sign-in anywhere re-asks: the announce (channel or storage), focus and a return to the page each run it, until the page is left', async () => {
  const { onSigninAnywhere } = await import('../web/places/agents/agent-page.mjs');
  const { SIGNIN_KEY } = await import('../web/places/agents/signin-banner.mjs');
  const on = new Map(), doc = { visibilityState: 'visible', addEventListener: (t, f) => on.set('doc:' + t, f), removeEventListener: (t) => on.delete('doc:' + t) };
  let channel = null;
  const win = { document: doc, addEventListener: (t, f) => on.set(t, f), removeEventListener: (t) => on.delete(t),
    BroadcastChannel: class { constructor() { channel = this; } close() { channel = null; } } };
  const ac = new AbortController(); let n = 0;
  onSigninAnywhere(ac.signal, () => n++, { win });
  channel.onmessage(); on.get('storage')({ key: SIGNIN_KEY }); on.get('storage')({ key: 'something else' }); on.get('focus')(); on.get('doc:visibilitychange')();
  doc.visibilityState = 'hidden'; on.get('doc:visibilitychange')();
  assert.equal(n, 4, 'channel, storage (its own key only), focus, visible again');
  ac.abort();
  assert.equal(on.size, 0, 'every listener is gone when the page is left'); assert.equal(channel, null);
});

test('Sign-ins names the agents a provider holds: "stopped working" for a sign-in Core says was refused, even while the app reads it signed in', async () => {
  const { heldBy } = await import('../web/places/accounts/index.mjs');
  const roster = { agents: [
    { id: 'lead@team', name: 'lead', about: { signinNeeded: 'claude', signinLost: true, thisMachine: true } },
    { id: 'w@team', name: 'w', about: { signinNeeded: 'claude', thisMachine: true } },
    { id: 'x@team', name: 'x', about: { signinNeeded: 'codex', thisMachine: true } },
    { id: 'y@team', name: 'y', about: { thisMachine: true } }] };
  assert.deepEqual(heldBy(roster, 'claude'), { lost: ['lead'], waiting: ['w'] });
  assert.deepEqual(heldBy(roster, 'codex'), { lost: [], waiting: ['x'] });
  assert.deepEqual(heldBy({ ok: false }, 'claude'), { lost: [], waiting: [] });
  // Just signed in: Core still lists the lead as needing Claude until its next check-in. While the card reads signed in,
  // "can't work until Claude is signed in" never sits under "Signed in"; a sign-in that stopped working still shows.
  const justIn = { current: { claude: { signedIn: true, since: '2026-12-07T16:22:43Z' } } };
  const w = { id: 'w@team', name: 'w', about: { signinNeeded: 'claude', signinErrorAt: '2026-12-07T16:20:00Z', thisMachine: true } };
  assert.deepEqual(heldBy({ agents: [w] }, 'claude', justIn), { lost: [], waiting: [] });
  assert.deepEqual(heldBy({ agents: [w] }, 'claude', { current: { claude: { signedIn: false } } }), { lost: [], waiting: ['w'] });
  assert.deepEqual(heldBy(roster, 'codex', justIn), { lost: [], waiting: ['x'] }, "another provider's sign-in doesn't clear this one");
  assert.deepEqual(heldBy({ agents: [roster.agents[0], w] }, 'claude', justIn), { lost: ['lead'], waiting: [] });
  const page = fs.readFileSync(new URL('../web/places/accounts/index.mjs', import.meta.url), 'utf8');
  assert.match(page, /stoppedWorking: \(.*\) => `Your \$\{p\} sign-in stopped working on \$\{where\}\. \$\{who\} can't work until you sign in again\.`/, 'word for word');
  // Both cards: the line first, and the chip says it even while the Sign in app reads signed in.
  // One test decides it (stopped), computed once beside the card's other reads; the chip and the line take it.
  for (const p of ['claude', 'codex']) {
    assert.match(page, new RegExp(`const h = heldBy\\(d\\.roster, "${p}", d\\.signin\\), stopped = h\\.lost\\.length > 0 && !!cur\\.signedIn;`), p);
    // A sign-in the host is checking reads a grey "Checking" chip, after stopped and before the plain state.
    assert.match(page, new RegExp(`return card\\("${p}", P\\.name, stopped \\? status\\("bad", W\\.stoppedChip\\) : checking \\? status\\("off", W\\.state\\.checking\\) : signinState\\(cur, a, can, "${p}"\\), html\`\\$\\{heldTpl\\(h, P\\.name\\)\\}`), `${p}: the line first`);
  }
});

test('a stopped agent: its header offers About\'s own Restart where the person is, keeps the draft honestly, and Needs you can open the confirm', async () => {
  const { STOPPED_WORDS, lastUnanswered, ASK_AGAIN } = await import('../web/places/agents/index.mjs');
  const agents = (await import('../web/places/agents/index.mjs')).default;
  assert.equal(STOPPED_WORDS.line('writer'), 'writer has stopped.');
  assert.equal(STOPPED_WORDS.draft('writer'), 'Your draft is kept. Restart writer to send it.', 'never a promise to send by itself');
  assert.equal(agents.parse(['w@team'], { restart: '1' }).restart, '1'); assert.equal(agents.parse(['w@team'], { restart: 'yes' }).restart, '');
  const page = fs.readFileSync(new URL('../web/places/agents/index.mjs', import.meta.url), 'utf8');
  assert.match(page, /const stoppedNow = \(\/\*\* @type \{any\} \*\/ x\) => OFFLINE_STATES\.has\(x\?\.state\) \|\| x\?\.about\?\.shellBlocked === true \|\| x\?\.about\?\.agentGone === true;\n\s+const stopped = !need && canSend && !asleep && stoppedNow\(a\);/, 'signed out wins: Restart alone won\'t help it (an agent dropped to its shell where this machine offers none counts as stopped)');
  assert.match(page, /if \(stopped\) aboutWrites\(el\.querySelector\("\[data-restart-here\]"\), a, ctx, signal, \{ canSend, restartOnly: true, saidEl: el\.querySelector\("\[data-restart-said\]"\), open: route\.restart === "1"/);
  const ap = fs.readFileSync(new URL('../web/places/agents/agent-page.mjs', import.meta.url), 'utf8');
  assert.match(ap, /\$\{restartOnly \? nothing : folder\}\$\{\n\s*isLead \|\| restartOnly \? nothing :/, 'no Remove beside it in the header');
  // A restart Studio never heard back from holds its button until Core says the agent runs (or a minute), so it can't run twice.
  assert.match(ap, /if \(noAnswerTo\(r\)\) \{\n(?:\s*\/\/[^\n]*\n)+\s*for \(const until = Date\.now\(\) \+ settleMs; ;\) \{/);
  assert.match(ap, /readBack = readBackSaid\(a\.name, cur, before\);\n\s*if \(readBack \|\| Date\.now\(\) >= until\) break;/, 'looks first: evidence it restarted lets go at once');
  assert.match(ap, /entry\.running = false; entry\.said = readBack \|\| restartSaid\(a\.name, r\);/, 'running stays true through the hold');
  assert.match(ap, /else storeSaid\(a\.id, \{ said: entry\.said, page: entry\.page, at: Date\.now\(\)/, 'its result survives a reload of the same page');
  // Ask again: only the person's own unanswered last message, never sent by itself.
  assert.equal(lastUnanswered([{ from: 'agent', text: 'hi' }, { from: 'me', text: ' Write the notes ' }, { from: 'other', text: 'OpenRig notice' }]), 'Write the notes');
  assert.equal(lastUnanswered([{ from: 'me', text: 'Write the notes' }, { from: 'agent', text: 'Done.' }]), '');
  assert.equal(lastUnanswered(null), '');
  assert.equal(ASK_AGAIN.why('writer'), "writer started fresh and didn't answer your last message.");
  assert.equal(ASK_AGAIN.go('writer'), 'Ask writer again');
  assert.match(page, /const next = withAskAgain\(form\.text\.value, again\);\n\s*form\.text\.value = next; drafts\.set\(draftKey, next\);/, 'into the composer');
  // Never over the person's draft, and Claude's own "Not logged in" banner isn't an answer.
  const { withAskAgain } = await import('../web/places/agents/index.mjs');
  assert.equal(withAskAgain('', 'Write the notes'), 'Write the notes');
  assert.equal(withAskAgain('  \n', 'Write the notes'), 'Write the notes');
  assert.equal(withAskAgain('Also check the logs  \n', 'Write the notes'), 'Also check the logs\n\nWrite the notes', 'the draft stays, first');
  assert.equal(withAskAgain('Write the notes, please', 'Write the notes'), 'Write the notes, please', 'once');
  assert.equal(lastUnanswered([{ from: 'me', text: 'Write the notes' }, { from: 'agent', text: 'Not logged in · Please run /login' }]), 'Write the notes');
  assert.equal(lastUnanswered([{ from: 'me', text: 'Write the notes' }, { from: 'agent', text: 'Not logged in · Please run /login' }, { from: 'agent', text: 'Done.' }]), '');
  const at = page.indexOf('const askAgain = () =>');
  assert.doesNotMatch(page.slice(at, page.indexOf('\n    };', at)), /ctx\.api\(|requestSubmit|submit\(/, 'and nothing is sent');
});

test('Work: an open item whose agent stopped or can\'t sign in is held, never "In progress", with the one action; a working agent\'s isn\'t', async () => {
  const { agentsOf, rowOf, listModel, heldTpl, WKWORDS } = await import('../web/places/work/list.mjs');
  const roster = { agents: [
    { id: 'w@team', name: 'writer', state: 'detached', about: {} },
    { id: 'z@team', name: 'rests', state: 'stopped', about: {} },
    { id: 's@team', name: 'parked', state: 'stopped', standby: true, about: {} },
    { id: 'x@team', name: 'coder', state: 'running', about: { signinNeeded: 'codex', signinLost: true } },
    { id: 'y@team', name: 'busy', state: 'running', about: { activity: 'working' } }] };
  const agents = agentsOf(roster);
  const item = (who, state = 'in-progress', ref = '') => ({ id: `qitem-${who}`, open: true, state, title: 'Write the notes', assignee: { kind: 'agent', address: who, name: who.split('@')[0] }, reference: ref ? { ref } : null });
  const w = rowOf(item('w@team', 'in-progress', 'DOC-12'), agents);
  assert.deepEqual([w.held?.reason, w.progress.words, w.progress.tone], ['stopped', 'In progress · paused: its agent has stopped', 'warn']);
  const z = rowOf(item('z@team'), agents);
  assert.deepEqual([z.progress.words, z.progress.tone], ['In progress · paused: its agent has stopped', 'off'], 'stopped on purpose: said, but grey');
  assert.equal(rowOf(item('s@team'), agents).progress.tone, 'warn', 'on standby: nobody stopped it on purpose');
  assert.equal(rowOf(item('x@team', 'pending'), agents).progress.words.endsWith('paused: its agent needs a sign-in'), true);
  assert.equal(rowOf(item('y@team'), agents).held, null, 'working: no hold');
  assert.equal(rowOf({ ...item('w@team'), open: false, state: 'done' }, agents).held, null, 'an ended item is never held');
  const m = listModel([item('w@team', 'in-progress', 'DOC-12'), item('z@team'), item('x@team'), item('x@team', 'pending')], { agents });
  assert.deepEqual(m.helds.map((h) => [h.id, h.rows.length]), [['w@team', 1], ['x@team', 2]]);
  const { toHtml } = await import('./browser/tpl-string.mjs');
  const el = { innerHTML: toHtml(heldTpl(m.helds, { href: (r) => `/agents/${encodeURIComponent(r.agent)}${r.restart ? '?restart=1' : ''}` })) };
  assert.match(el.innerHTML, /<b>writer<\/b> has stopped, so DOC-12 is paused\./);
  assert.match(el.innerHTML, /href="\/agents\/w%40team\?restart=1">Restart writer →/);
  assert.match(el.innerHTML, /<b>coder<\/b> can't work until you sign in to Codex again, so 2 items are paused\./);
  assert.match(el.innerHTML, /href="\/accounts">Sign in from Sign-ins →/);
  assert.equal(WKWORDS.heldStopped('this item'), ' has stopped, so this item is paused.');
});

test('Work item: an open item reads itself again on screen, backing off while nothing moves, and redraws once it moves (never while typing)', async () => {
  const { followItem } = await import('../web/places/work/index.mjs');
  const win = { document: { visibilityState: 'visible' } };
  let reads = 0, state = 'in-progress', changed = 0, typing = true;
  const ctx = { api: async () => { reads++; return { item: { state, updatedAt: state === 'done' ? 't2' : 't1', open: state !== 'done' } }; } };
  const ac = new AbortController();
  // Each step waits for its condition rather than a fixed slice of real time: on a loaded machine a timer can fire late, so a fixed
  // 60 ms once saw 1 read. The back-off is the UPPER bound (every 5 ms with no back-off would be about 12 reads in 60 ms), which load
  // can only lower.
  const until = async (ok, what) => { const end = Date.now() + 5000; while (!ok()) { if (Date.now() > end) assert.fail(what); await new Promise((r) => setTimeout(r, 5)); } };
  const t0 = Date.now();
  followItem('qitem-x', { open: true, state: 'in-progress', updatedAt: 't1' }, ctx, ac.signal, () => changed++, { win, everyMs: 5, maxMs: 20, busy: () => typing });
  await new Promise((r) => setTimeout(r, 60));
  const inWindow = reads, elapsed = Date.now() - t0;
  assert.ok(inWindow <= Math.max(6, Math.ceil(elapsed / 10)), `backs off while nothing moves (${inWindow} reads in ${elapsed} ms)`);
  await until(() => reads >= 2, `it reads again (${reads} reads)`); assert.equal(changed, 0);
  // The fake read answers at once, so no read is in flight here: the next read sees the move (and, once moved, it stops reading).
  const r0 = reads; state = 'done'; await until(() => reads > r0, 'it reads the moved item'); await new Promise((r) => setTimeout(r, 30));
  assert.equal(changed, 0, 'moved, but the person is typing: it waits');
  typing = false; await until(() => changed >= 1, 'then redraws');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(changed, 1, 'then redraws once');
  const before = reads; ac.abort(); await new Promise((r) => setTimeout(r, 40)); assert.equal(reads, before, 'stops when the page is left');
  let none = 0; followItem('q', { open: false }, { api: async () => { none++; } }, new AbortController().signal, () => {}, { everyMs: 1 });
  win.document.visibilityState = 'hidden';
  await new Promise((r) => setTimeout(r, 10)); assert.equal(none, 0, 'an ended item never reads again');
});

test('a decided card links the work its answer was holding up (Core\'s about), never the ask itself', async () => {
  const { DECIDED_WORDS } = await import('../web/places/needs/index.mjs');
  assert.equal(DECIDED_WORDS.unblocked, 'See the work it was holding up →');
  const srv = fs.readFileSync(new URL('../server/places/needs.mjs', import.meta.url), 'utf8');
  assert.match(srv, /it\.holdsUpIds = Array\.isArray\(a\.about\) \? a\.about\.filter\(\(\/\*\* @type \{any\} \*\/ x\) => x !== qid && typeof x === "string" && ID\.test\(x\)\)\.slice\(0, 3\) : \[\];/);
  const page = fs.readFileSync(new URL('../web/places/needs/index.mjs', import.meta.url), 'utf8');
  assert.match(page, /\{ unblocks: i\.holdsUpIds\[0\] \}/);
  assert.match(page, /n\.unblocks && ctx\?\.href \? html`<a class="lnk" data-unblocked href=\$\{ctx\.href\(\{ item: n\.unblocks \}\)\}>/);
});

// A cold team-recovery read reads every paired machine's agents (eleven machines can take seconds): Needs you never waits for it.
// Past a short grace the kept conditions answer and the page asks again; with none kept, there are no recovery cards yet (never a
// "nothing to recover" that would clear real ones).
test("Needs you doesn't wait on a cold recovery read: the kept conditions answer at once, and the page is told to ask again", async () => {
  const cur = { id: 'recovery:signin:here:claude', recovery: true, layer: 'current', kind: 'signin', title: "lead can't work until Claude is signed in", action: null };
  const asked = [];
  const slow = async (_c, o) => { asked.push(o?.keptOnly === true); if (o?.keptOnly) return { current: [cur], cleared: [] }; await new Promise((r) => setTimeout(r, 3000)); return { current: [cur], cleared: [] }; };
  const t = Date.now();
  const r = await call('items', { recovery: slow });
  assert.ok(Date.now() - t < 1500, `answered in ${Date.now() - t} ms`);
  assert.deepEqual(r.body.items.map((i) => i.id), [cur.id], 'the kept card shows');
  assert.equal(r.body.conditionsRefreshing, true);
  assert.deepEqual(asked, [false, true], 'the live read started, then the kept one answered');
  const none = await call('items', { recovery: async (_c, o) => (o?.keptOnly ? null : new Promise(() => {})) });
  assert.deepEqual(none.body.items, [], 'nothing kept yet: no cards, not a cleared set');
  assert.equal(none.body.conditionsRefreshing, true);
  const quick = await call('items', { recovery: async () => ({ current: [cur], cleared: [] }) });
  assert.equal(quick.body.conditionsRefreshing, undefined, 'a warm read is simply the answer');
});

test("host recovery reads the paired machines' agents at most six at once, and takes them in the list's order", () => {
  const src = fs.readFileSync(new URL('../server/host.mjs', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('const recoveryRead = async'), src.indexOf('const cards = await conditionsOf(', src.indexOf('const recoveryRead = async')));
  assert.match(src, /const RECOVERY_AT_ONCE = 6;/);
  assert.match(fn, /await Promise\.all\(Array\.from\(\{ length: Math\.min\(RECOVERY_AT_ONCE, ms\.length\) \}/, 'a bounded pool, not one after another');
  assert.match(fn, /reads\[at\] = await Promise\.resolve\(machinesPlace\.agentsOf\?\.\(daemon, ms\[at\]\.id\)\)\.catch\(\(\) => null\);/, 'each by its index; a failure is null');
  // A machine proven gone from the registry is left out first (no cards, no unknown keys); every other one is read in the list's order.
  assert.match(fn, /ms\.forEach\(\(m, at\) => \{\n\s+if \(gone\(m\.id\)\) return;\n[^\n]*\n\s+const got = machineRead\(m, reads\[at\] \?\? null\);/, "in the list's order; a failed machine still gives its unknown keys");
  assert.doesNotMatch(fn, /for \(const m of \(list\?\.machines \?\? \[\]\)\.slice\(0, 20\)\) \{\n[^}]*await machinesPlace\.agentsOf/);
});

test("an agent's unknown entry keeps that agent's card only: lead@team never covers lead@team2 (CodeRabbit 5031458556); a prefix ending ':' still covers its kind", () => {
  let t = Date.parse("2026-12-06T12:00:00.000Z");
  const h = createConditionHistory({ now: () => t });
  const card = (id) => ({ id, kind: "prompt", where: "Bench", agents: ["x"], title: "x is waiting at a prompt", last: "2026-12-06T12:00:00.000Z" });
  h.note([card("recovery:prompt:here:lead@team"), card("recovery:prompt:here:lead@team2")]);
  t += 60_000;
  const after = h.note([], ["recovery:prompt:here:lead@team"]);
  assert.deepEqual(after.current.map((c) => c.id), ["recovery:prompt:here:lead@team"], "lead@team unread: kept; lead@team2 read: cleared");
  t += 60_000;
  assert.deepEqual(h.note([card("recovery:prompt:here:lead@team")], ["recovery:prompt:m1:"]).current.map((c) => c.id), ["recovery:prompt:here:lead@team"]);
  t += 60_000;
  h.note([card("recovery:prompt:m1:a@x")]); t += 60_000;
  assert.deepEqual(h.note([], ["recovery:prompt:m1:"]).current.map((c) => c.id), ["recovery:prompt:m1:a@x"], "a machine's prefix keeps its cards");
});

test("a machine read cut short of agents or rigs keeps its prompt and sign-in cards as they were, never Cleared on an absence", () => {
  const m = { id: "big", name: "Big box" }, agents = [{ id: "m:big:a@r", seat: "a@r" }];
  for (const cut of [{ truncated: { rigs: 0, agents: 6, services: 0 } }, { truncated: { rigs: 2, agents: 0, services: 0 } }, { unreadRigs: ["lab"] }]) {
    const got = machineRead(m, { status: 200, body: { agents, ...cut } });
    assert.ok(got.machine, "its agents still count where they're read");
    assert.deepEqual(got.unknown.sort(), ["recovery:prompt:big:", "recovery:signin:big:"], JSON.stringify(cut));
  }
  // A services-only cut is a whole agent list: nothing held.
  assert.deepEqual(machineRead(m, { status: 200, body: { agents, truncated: { rigs: 0, agents: 0, services: 3 } } }).unknown, []);
});
