// An agent waiting at a permission prompt in its terminal shows on Agents ("Waiting at a prompt", its Needs you chip at 1), so
// Needs you can't say "Nothing is waiting on you". A terminal prompt is a Needs you card,
// "Answer in its terminal →" when it has no answer route of its own. Invented agents and rows in Core's and the host's shapes; nothing
// reaches a real Core.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { agentOf } from '../server/places/machines.mjs';
import { aboutOf } from '../server/host.mjs';
import { conditionsOf, createConditionHistory, askedAlready, signinAskFolded } from '../server/places/recovery.mjs';
import { buildModel, inFilter } from '../web/places/agents/locations.mjs';
import { handle as needs } from '../server/places/needs.mjs';
import needsPlace from '../web/places/needs/index.mjs';
import { _closeStores, _resetAgents } from '../server/places/lib/context.mjs';
import { fakeEl } from './browser/tpl-string.mjs';

const dirs = []; test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const STOPPED_AT = '2026-12-08T02:10:00.000Z';
// Core's node for an agent at a permission prompt (activityState.display needs-input), read the way the host's roster reads it (aboutOf).
const node = (seat, display, over = {}) => ({ canonicalSessionName: seat, runtime: 'claude-code', sessionStatus: 'running', lastActivityAt: STOPPED_AT,
  activityState: { display, ...(display === 'needs-input' ? { needsInput: { reason: 'permission' } } : {}) }, ...over });
const homeAgent = (seat, display, over = {}) => ({ id: seat, name: seat.split('@')[0], state: over.state ?? 'running', capabilities: { terminal: true }, about: aboutOf(node(seat, display, over)) });
const here = (agents) => ({ name: 'Bench', agents });

test('an agent at a prompt in its terminal makes one card: who, the words, and Answer in its terminal → its Terminal tab', async () => {
  const cards = await conditionsOf({ here: here([homeAgent('operator@kernel', 'needs-input')]) });
  assert.equal(cards.length, 1);
  const c = cards[0];
  assert.equal(c.kind, 'prompt'); assert.equal(c.where, 'Bench');
  assert.equal(c.title, 'operator is waiting at a prompt in its terminal');
  assert.deepEqual(c.action, { label: 'Answer in its terminal →', href: '/agents/operator%40kernel?tab=term', external: false });
  // Another machine's agent (agentOf's shape) links its own route's Terminal tab.
  const far = await conditionsOf({ here: here([]), machines: [{ id: 'mss2', name: 'Research', agents: [agentOf(node('reviewer@r', 'needs-input'), 'mss2')] }] });
  assert.equal(far[0].title, 'reviewer is waiting at a prompt in its terminal');
  assert.equal(far[0].action.href, '/agents/m%3Amss2%3Areviewer%40r?tab=term');
  // A machine read only as last seen (Agents: "Last seen", never waiting): no card.
  assert.deepEqual(await conditionsOf({ here: here([]), machines: [{ id: 'mss2', name: 'Research', stale: true, agents: [agentOf(node('reviewer@r', 'needs-input'), 'mss2')] }] }), []);
});

test('agents not at a prompt make no prompt card; a signed-out or stopped one keeps its own card', async () => {
  const cards = await conditionsOf({ here: here([homeAgent('a@t', 'working'), homeAgent('b@t', 'idle'), homeAgent('c@t', 'unknown'), homeAgent('d@t', null),
    homeAgent('e@t', 'needs-input', { state: 'stopped' }),
    // Core's sign-in hold also reads as needs-input on the roster: the sign-in card says more, so no prompt card beside it.
    homeAgent('f@t', 'idle', { startupStatus: 'attention_required', latestError: 'Startup requires attention: Claude cannot continue until the user logs in.' })]) });
  assert.equal(cards.some((c) => c.kind === 'prompt'), false);
  assert.deepEqual(cards.map((c) => c.kind), ['signin']);
});

test('it clears itself when the agent leaves the prompt, and shows in History as Cleared', async () => {
  let t = Date.parse('2026-12-08T02:31:00Z');
  const h = createConditionHistory({ now: () => t });
  let v = h.note(await conditionsOf({ here: here([homeAgent('operator@kernel', 'needs-input')]) }));
  assert.equal(v.current.length, 1); assert.equal(v.current[0].recovery, true);
  t += 60_000; v = h.note(await conditionsOf({ here: here([homeAgent('operator@kernel', 'working')]) }));
  assert.deepEqual(v.current, []);
  assert.equal(v.cleared[0].kind, 'prompt'); assert.equal(v.cleared[0].layer, 'decided'); assert.equal(v.cleared[0].clearedAt, '2026-12-08T02:32:00.000Z');
  assert.equal(v.cleared[0].action, null, 'nothing to answer once it moved on');
  // A roster read that failed this time keeps it as it was (never "Cleared", then back with a new Since).
  t += 60_000; h.note(await conditionsOf({ here: here([homeAgent('operator@kernel', 'needs-input')]) }));
  t += 60_000; v = h.note([], ['recovery:prompt:here:']);
  assert.equal(v.current.length, 1, 'unread: still current');
});

test("Agents' Needs you chip and Needs you's conditions count the same agents for the same roster", async () => {
  const homeRoster = [homeAgent('operator@kernel', 'needs-input'), homeAgent('lead@team', 'needs-input'), homeAgent('w@team', 'working'), homeAgent('i@team', 'idle'),
    homeAgent('s@team', 'idle', { state: 'stopped' })];
  const farAgents = [agentOf(node('reviewer@r', 'needs-input'), 'mss2'), agentOf(node('builder@r', 'working'), 'mss2')];
  const model = buildModel({ hereName: 'Bench', agents: homeRoster, others: [{ machine: { id: 'mss2', name: 'Research' }, agents: farAgents }] });
  const chip = model.rows.filter((r) => inFilter(r, 'needs')).length;
  const cards = await conditionsOf({ here: here(homeRoster), machines: [{ id: 'mss2', name: 'Research', agents: farAgents }] });
  assert.equal(chip, 3); assert.equal(cards.length, chip);
});

test('a prompt whose agent already asked you in Needs you keeps that card as its route (no second card); an older ask is another question', () => {
  const card = { kind: 'prompt', askKey: 'operator@kernel', last: STOPPED_AT };
  const ask = (over) => ({ id: 'qitem-1', layer: 'current', from: { kind: 'agent', address: 'operator@kernel' }, updatedAt: '2026-12-08T02:10:05.000Z', ...over });
  assert.equal(askedAlready(card, [ask()]), true, 'asked at or after it stopped: the same question');
  assert.equal(askedAlready(card, [ask({ updatedAt: '2026-12-08T01:00:00.000Z', createdAt: null })]), false, 'an older ask');
  assert.equal(askedAlready(card, [ask({ layer: 'later' })]), false, 'set aside: not waiting');
  assert.equal(askedAlready(card, [ask({ from: { kind: 'agent', address: 'lead@team' } })]), false, 'another agent');
  assert.equal(askedAlready({ ...card, last: null }, [ask()]), false, 'a stop with no known time: another question (Agents\' rule)');
  assert.equal(askedAlready({ kind: 'prompt', askKey: 'mss2/reviewer@r', last: STOPPED_AT }, [ask({ machine: 'mss2', from: { address: 'reviewer@r' } })]), true, 'another machine');
  assert.equal(askedAlready({ kind: 'signin' }, [ask()]), false);
});

// The Needs you server with an invented daemon: optionally one ask from the operator to Maya.
const ASK = 'qitem-20261208021005-aaaaaaaa';
function daemon({ askAt = null, summary = 'Approve running the installer?', from = 'operator@kernel' } = {}) {
  const rows = askAt ? [{ qitemId: ASK, summary, state: 'pending', destinationSession: 'maya@external', sourceSession: from, tags: [], tsCreated: askAt, tsUpdated: askAt, decisionRevision: 'r1', humanIntent: 'decision' }] : [];
  const d = async (p) => { const u = new URL(p, 'http://d');
    if (u.pathname === '/api/rigs') return { status: 200, body: [] };
    if (u.pathname === '/api/team-operations/capabilities') return { status: 200, body: { capabilities: { 'needs-me.read': 'supported' } } };
    if (u.pathname === '/api/attention') return { status: 200, body: { readAt: '2026-12-08T02:31:00Z', perspective: { basis: 'chosen-here' }, items: rows.map((r) => ({ id: `queue:${r.qitemId}`, kind: 'action', asker: r.sourceSession, revision: r.decisionRevision })), sources: [{ source: 'queue', state: 'available' }] } };
    if (u.pathname === '/api/queue/list') { const dd = u.searchParams.get('destinationSession'); return { status: 200, body: rows.filter((r) => !dd || r.destinationSession === dd) }; }
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)(\/transitions)?$/); if (m) { const r = rows.find((x) => x.qitemId === decodeURIComponent(m[1])); return r ? (m[2] ? { status: 200, body: [] } : { status: 200, body: r }) : { status: 404, body: null }; }
    return { status: 404, body: null }; };
  d.post = async () => ({ status: 200, body: { ok: true } }); d.get = d; return d;
}
const cfgOf = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), 'needs-prompt-')); dirs.push(x); return { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, 'data'), daemonId: 'daemon-prompt-01', roots: { work: x } }; };
async function call(p, { recovery, url, d = daemon(), cfg = cfgOf() } = {}) {
  const r = { code: 0, body: null };
  await needs({ method: 'GET', url: url ?? `http://x/api/places/needs/${p}` }, {}, { path: p, viewer: { owner: true, name: 'Maya', entityId: 'maya' }, daemon: d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => '{}', ...(recovery ? { recovery } : {}) });
  return r;
}

test('Needs you server: an agent at a prompt is in the list, the count and the tab badge; with its own newer ask there, only the ask is', async () => {
  const h = createConditionHistory();
  const v = h.note(await conditionsOf({ here: here([homeAgent('operator@kernel', 'needs-input')]) }));
  const recovery = async () => v;
  assert.equal((await call('badge', { recovery })).body.count, 1, 'the tab badge');
  const items = await call('items', { recovery });
  assert.deepEqual(items.body.items.map((i) => i.kind), ['prompt']); assert.equal(items.body.counts.current, 1, '"1 waiting", never "Nothing is waiting on you"');
  // The operator's own ask, made at the prompt: that card is the answer route, never a second one.
  const cfg = cfgOf(), d = daemon({ askAt: '2026-12-08T02:10:05Z' });
  const both = await call('items', { recovery, d, cfg });
  assert.deepEqual(both.body.items.map((i) => i.recovery ? 'prompt' : 'ask'), ['ask']); assert.equal(both.body.counts.current, 1);
  assert.equal((await call('badge', { recovery, d, cfg })).body.count, 1);
  // An older ask is another question: both show.
  const old = await call('items', { recovery, d: daemon({ askAt: '2026-12-08T01:00:00Z' }), cfg: cfgOf() });
  assert.equal(old.body.counts.current, 2);
});

test('Needs you page: the prompt card reads "At a prompt", names the agent and links Answer in its terminal →; Cleared in History has no link', async () => {
  const prev = globalThis.document; globalThis.document = { querySelector: () => ({}) };
  try {
    const cur = { id: 'recovery:prompt:here:operator@kernel', recovery: true, layer: 'current', kind: 'prompt', where: 'Bench', at: '2026-12-08T02:10:00.000Z',
      title: 'operator is waiting at a prompt in its terminal', action: { label: 'Answer in its terminal →', href: '/agents/operator%40kernel?tab=term', external: false }, note: '' };
    const draw = async (items, layer) => { const el = fakeEl({ innerHTML: '', addEventListener() {} });
      await needsPlace.main(el, { stream: 'all', layer }, { api: async () => ({ known: true, viewKey: 'p-1', items, counts: { current: layer === 'current' ? items.length : 0 }, workstreams: [], canWrite: true }), store: { get: (_k, f) => f }, href: () => '/', badge() {} }, new AbortController().signal);
      return el.innerHTML; };
    const page = await draw([cur], 'current');
    assert.match(page, /data-recovery="prompt"/); assert.match(page, />At a prompt</);
    assert.match(page, /operator is waiting at a prompt in its terminal/);
    assert.match(page, /data-recovery-go href="\/agents\/operator%40kernel\?tab=term">Answer in its terminal →</);
    const hist = await draw([{ ...cur, layer: 'decided', action: null, clearedAt: '2026-12-08T02:32:00.000Z' }], 'decided');
    assert.match(hist, /Cleared · /); assert.doesNotMatch(hist, /data-recovery-go/);
  } finally { if (prev === undefined) delete globalThis.document; else globalThis.document = prev; }
});

// An unreachable paired machine (machines.mjs agents(): 200, agents [], a why, no readAt) is a read that says nothing
// about its agents now, so its cards keep their state; never "Cleared" from a failed read. Sign-in had the same gap.
test("one machine's read: read now, kept from before, unreachable, failed; which cards keep their state", async () => {
  const { machineRead, conditionsOf, createConditionHistory } = await import("../server/places/recovery.mjs");
  const m = { id: "m-2", name: "Kiln", page: null };
  const now = machineRead(m, { status: 200, body: { agents: [{ id: "dev@team" }], machine: { name: "Kiln" } } });
  assert.deepEqual([now.machine?.stale, now.unknown], [false, []]);
  const kept = machineRead(m, { status: 200, body: { agents: [{ id: "dev@team" }], readAt: "2026-12-08T02:00:00Z", why: "Kiln can't be reached" } });
  assert.deepEqual([kept.machine?.stale, kept.unknown], [true, ["recovery:prompt:m-2:"]], "last seen: sign-in reads from it, prompts keep their state");
  const gone = machineRead(m, { status: 200, body: { agents: [], why: "Kiln can't be reached" } });
  assert.deepEqual([gone.machine, gone.unknown], [null, ["recovery:signin:m-2:", "recovery:prompt:m-2:"]]);
  const failed = machineRead(m, { status: 502, body: null });
  assert.deepEqual([failed.machine, failed.unknown], [null, ["recovery:signin:m-2:", "recovery:prompt:m-2:"]]);
  assert.deepEqual(machineRead(m, null).unknown, ["recovery:signin:m-2:", "recovery:prompt:m-2:"]);
  // The probe's sequence: a prompt card while Kiln is reachable stays current when Kiln becomes unreachable.
  const at = agentOf(node("dev@team", "needs-input"), "m-2");   // the same fixture the far-machine case above uses
  const hist = createConditionHistory({ now: () => Date.parse("2026-12-08T02:55:00Z") });
  const read = async (r) => { const g = machineRead(m, r); return hist.note(await conditionsOf({ here: { name: "Here", agents: [] }, machines: g.machine ? [g.machine] : [], unknown: [...g.unknown] }), g.unknown); };
  const first = await read({ status: 200, body: { agents: [at] } });
  assert.equal(first.current.length, 1, "reachable: dev's prompt card");
  const second = await read({ status: 200, body: { agents: [], why: "Kiln can't be reached" } });
  assert.equal(second.current.length, first.current.length, "still waiting, not Cleared");
  assert.equal(second.cleared.length, 0);
});

test("a prompt card's Since is when the wait began (the agent's last activity), not when Studio first read it", () => {
  const h = createConditionHistory({ now: () => Date.parse("2026-12-08T12:56:24Z") });
  const prompt = { id: "recovery:prompt:here:operator-agent@kernel", kind: "prompt", last: "2026-12-08T12:43:56Z" };
  const first = h.note([prompt]).current[0];
  assert.equal(first.at, "2026-12-08T12:43:56.000Z", "a 12-minute wait reads Since 12:43, as Agents counts it");
  assert.equal(h.note([{ ...prompt, last: "2026-12-08T12:50:00Z" }]).current[0].at, "2026-12-08T12:43:56.000Z", "still the same wait: its Since holds");
  const later = createConditionHistory({ now: () => Date.parse("2026-12-08T12:56:24Z") });
  assert.equal(later.note([{ ...prompt, last: "2026-12-08T13:30:00Z" }]).current[0].at, "2026-12-08T12:56:24.000Z", "a time after now: now");
  assert.equal(later.note([{ id: "recovery:prompt:here:b", kind: "prompt", last: null }]).current.find((c) => c.id.endsWith(":b")).at, "2026-12-08T12:56:24.000Z", "no time known: when it was read");
  const signin = createConditionHistory({ now: () => Date.parse("2026-12-08T12:56:24Z") });
  assert.equal(signin.note([{ id: "recovery:signin:here:claude", kind: "signin", last: "2026-12-08T10:00:00Z" }]).current[0].at, "2026-12-08T12:56:24.000Z", "other cards: when first read");
});

// Its own view: a view whose team check a read has finished doesn't show "Still checking" again for a while (the line held steady).
test('a first read that didn\'t wait for the team check says it is still checking, and an empty list isn\'t "Nothing is waiting on you"', async () => {
  const prev = globalThis.document; globalThis.document = { querySelector: () => ({}) };
  try {
    const draw = async (over) => { const el = fakeEl({ innerHTML: '', addEventListener() {} }); const ac = new AbortController();
      await needsPlace.main(el, { stream: 'all', layer: 'current' }, { api: async () => ({ known: true, viewKey: 'p-first-check', items: [], counts: { current: 0 }, workstreams: [], canWrite: true, ...over }), store: { get: (_k, f) => f }, href: () => '/', badge() {} }, ac.signal);
      ac.abort(); return el.innerHTML; };
    const checking = await draw({ conditionsRefreshing: true });
    assert.match(checking, /Still checking whether any of your agents is stuck\. Anything that needs you will show here in a moment\./);
    assert.match(checking, /Nothing is waiting on you so far\./); assert.doesNotMatch(checking, /Nothing is waiting on you\./);
    const done = await draw({});
    assert.doesNotMatch(done, /Still checking whether/); assert.match(done, /Nothing is waiting on you\./);
  } finally { if (prev === undefined) delete globalThis.document; else globalThis.document = prev; }
});

// A Hosted box raises its own "sign in" ask ("<machine>: sign in to Claude", a row from its lead to the owner) while
// Studio's Sign-in card says the same thing with its Sign in button: one card, one count.
test("a Hosted box's sign-in ask is its machine's current Sign-in card: one card, one count, one badge", async () => {
  const lead = homeAgent('workshop-lead@team', 'idle', { latestError: 'Not logged in · Please run /login' });
  lead.signinNeeded = 'claude';
  const h = createConditionHistory();
  const v = h.note(await conditionsOf({ here: here([lead]) }));
  assert.deepEqual(v.current.map((c) => c.id), ['recovery:signin:here:claude']);
  const recovery = async () => v;
  const d = () => daemon({ askAt: '2026-12-08T02:10:05Z', summary: 'General team: sign in to Claude', from: 'workshop-lead@team' });
  const items = await call('items', { recovery, d: d(), cfg: cfgOf() });
  assert.deepEqual(items.body.items.map((i) => i.recovery ? i.kind : 'ask'), ['signin']); assert.equal(items.body.counts.current, 1);
  assert.equal(items.body.none, 0, 'not counted in a workstream either');
  assert.equal((await call('badge', { recovery, d: d(), cfg: cfgOf() })).body.count, 1);
  // Once signed in, Studio's card clears; the box closes its ask on its next pass, and until then the ask shows on its own.
  const after = await call('items', { recovery: async () => ({ current: [], cleared: [] }), d: d(), cfg: cfgOf() });
  assert.deepEqual(after.body.items.map((i) => i.title), ['General team: sign in to Claude']);
});

test('the sign-in fold: same machine and coding agent only, and only a current card', () => {
  const card = { id: 'recovery:signin:here:claude', kind: 'signin' };
  const ask = (over = {}) => ({ title: 'General team: sign in to Claude', layer: 'current', ...over });
  assert.equal(signinAskFolded(ask(), [card]), true);
  assert.equal(signinAskFolded(ask({ title: 'General team: sign in to Codex' }), [card]), false, 'another coding agent');
  assert.equal(signinAskFolded(ask({ machine: 'm-2' }), [card]), false, 'another machine');
  assert.equal(signinAskFolded(ask({ machine: 'm-2' }), [{ id: 'recovery:signin:m-2:claude', kind: 'signin' }]), true, "that machine's own card");
  assert.equal(signinAskFolded(ask({ layer: 'later' }), [card]), false, 'set aside: left where the person put it');
  assert.equal(signinAskFolded(ask({ title: 'Please sign in to Claude' }), [card]), false, "any other ask is the agent's own question");
  assert.equal(signinAskFolded(ask(), []), false, 'no current card: the ask is the only word of it');
});

// A prompt card for an agent idle at its normal prompt (Core still said
// attention_required) offered only Answer in its terminal. Dismiss hides it for everyone while its cause stays the same; History says
// "Dismissed"; a changed cause (new activity) or the card gone ends it; a restart keeps it.
test("Dismiss: a recovery card is hidden for everyone until its cause changes; History says so; a restart keeps it", () => {
  let t = Date.parse("2026-12-16T01:00:00Z"); const now = () => t;
  const card = (last) => ({ id: "recovery:prompt:here:test-lead@team-x", kind: "prompt", where: "Station B", agents: ["test-lead"], agent: "test-lead@team-x", last, title: "test-lead is waiting at a prompt in its terminal" });
  let kept = null; const store = { load: () => kept, save: (o) => { kept = JSON.parse(JSON.stringify(o)); } };
  const h = createConditionHistory({ now, store });
  assert.equal(h.note([card("2026-12-15T23:58:00Z")]).current.length, 1);
  assert.deepEqual(h.dismiss("recovery:prompt:here:nobody"), { ok: false, why: "That card isn't waiting any more." });
  assert.deepEqual(h.dismiss("recovery:prompt:here:test-lead@team-x", "Nadia"), { ok: true });
  t += 60_000;
  let v = h.note([card("2026-12-15T23:58:00Z")]);
  assert.equal(v.current.length, 0, "hidden while its cause is the same");
  assert.equal(v.cleared[0].dismissed, true); assert.equal(v.cleared[0].clearedAt, new Date(t - 60_000).toISOString(), "Dismissed · when");
  // A Studio restart (a new history on the same store) keeps it.
  const h2 = createConditionHistory({ now, store });
  assert.equal(h2.note([card("2026-12-15T23:58:00Z")]).current.length, 0, "kept across a restart");
  // New activity: the cause changed, so a new prompt is a card again, and the dismissal is gone.
  t += 60_000;
  v = h2.note([card("2026-12-16T01:01:30Z")]);
  assert.equal(v.current.length, 1, "a changed cause brings it back");
  assert.deepEqual(kept, {}, "the dismissal ended");
  // A card that goes away ends its dismissal too.
  h2.dismiss("recovery:prompt:here:test-lead@team-x"); t += 1000;
  h2.note([]); assert.deepEqual(kept, {});
});

test("Dismiss on the page and the route: one button on a current recovery card; the route takes only recovery ids, never on a read-only Studio", () => {
  const web = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.ok(web.includes('<button class="or-btn small" type="button" data-dismiss-recovery=${i.id}>${RECOVERY_WORDS.dismiss}</button>'));
  assert.ok(web.includes('${i.dismissed ? RECOVERY_WORDS.dismissed : RECOVERY_WORDS.cleared} · ${sinceClock(i.clearedAt)}'));
  assert.ok(web.includes('if (ds.dismissRecovery) { t.disabled = true; await writeApi("/api/places/needs/recovery-dismiss", { method: "POST", body: { id: ds.dismissRecovery } });'));
  const srv = fs.readFileSync(new URL("../server/places/needs.mjs", import.meta.url), "utf8");
  assert.ok(srv.includes('if (c.canWrite === false) return json(res, 403, { ok: false, why: "This Studio is read-only, so nothing was dismissed." });'));
  assert.ok(srv.includes('!body.id.startsWith("recovery:")'));
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.ok(host.includes('const r = conditionHistory.dismiss(id, by); if (r.ok) recoveryKept = null; return r;'), "a dismiss shows at the next read");
  assert.ok(host.includes('path.join(cfg.dataDir, "needs-dismissed.json")'));
});

// After a restart, a first read that couldn't reach the card's machine deleted the saved dismissal, so the card
// came back. An unknown read never ends a dismissal, before or after the card is seen again.
test("Dismiss survives a restart whose first read of that machine is unknown", () => {
  let t = Date.parse("2026-12-16T02:00:00Z"); const now = () => t;
  const card = { id: "recovery:prompt:m-2:dev-build@starter", kind: "prompt", where: "Lab", agents: ["dev-build"], agent: "dev-build@starter", last: "2026-12-16T01:50:00Z", title: "dev-build is waiting at a prompt in its terminal" };
  let kept = null; const store = { load: () => kept, save: (o) => { kept = JSON.parse(JSON.stringify(o)); } };
  const h = createConditionHistory({ now, store }); h.note([card]); h.dismiss(card.id); t += 1000;
  const h2 = createConditionHistory({ now, store });   // a restart
  const v = h2.note([], ["recovery:prompt:m-2:"]);    // that machine couldn't be read
  assert.equal(v.current.length, 0); assert.ok(kept?.[card.id], "the saved dismissal stays");
  t += 1000;
  assert.equal(h2.note([card]).current.length, 0, "read again, unchanged: still dismissed");
});
