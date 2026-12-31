// What it was told (places/agents/told.mjs): Core's read of what reached an agent when it started, with sources, drawn as the agent
// page's tab; Core's check of that agent; and one of its repairs put in front of the person viewing, in Needs you. Through the host
// with a stand-in Core: the reads and the two writes it sends, exactly; then the tab as drawn.
import test from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http'; import path from 'node:path'; import os from 'node:os'; import fs from 'node:fs';
import { toldGroups, findingsOf, diffLines, toldView, TWORDS } from '../web/places/agents/told.mjs';
import { tabsFor } from '../web/places/agents/index.mjs';
import { fakeEl } from './browser/tpl-string.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'told-root-'));
const GUIDE = path.join(ROOT, 'seat', 'CLAUDE.md');
const told = {
  seat: { rigId: 'r1', rigName: 'acme', logicalId: 'dev1.impl', session: 'dev1-impl@acme', runtime: 'claude-code', cwd: path.join(ROOT, 'seat') },
  launchedAt: '2026-12-24T10:00:00Z', guidanceFile: GUIDE, notes: [], totals: { pieces: 3, bytes: 300 },
  pieces: [
    { order: 1, channel: 'guidance', kind: 'managed-block', title: 'OpenRig start', source: { layer: 'openrig', path: '/opt/openrig/guidance/start.md', describe: 'Built into OpenRig (guidance/start.md)' }, file: GUIDE, lines: { start: 1, end: 20 }, text: '# Start\nRun rig whoami.', bytes: 30, sha256: 'a', notes: [] },
    { order: 2, channel: 'guidance', kind: 'seat-text', title: 'dev1-impl', source: { layer: 'seat', path: GUIDE, describe: 'Written into this seat\'s CLAUDE.md' }, file: GUIDE, lines: { start: 21, end: 30 }, text: 'Read /x/playbook.md first.', bytes: 26, sha256: 'b', notes: ['Changed since it started.'] },
    { order: 3, channel: 'pulled', kind: 'pointer', title: 'rig context get help', source: { layer: 'rig', path: null, describe: 'The context library' }, file: null, text: null, bytes: 0, sha256: null, notes: [], pointer: { command: 'rig context get help', ref: 'help', toldBy: [1] } },
  ],
};
const repair = { id: '0123456789abcdef', file: GUIDE, baseSha256: 'c', line: 22, before: 'Read /x/playbook.md first.', after: 'Read /x/team/playbook.md first.',
  diff: '--- CLAUDE.md\n+++ CLAUDE.md\n@@ -22 +22 @@\n-Read /x/playbook.md first.\n+Read /x/team/playbook.md first.\n', summary: 'Point it at /x/team/playbook.md.' };
const checked = { rig: { id: 'r1', name: 'acme' }, counts: { gaps: 1, notes: 1 }, ms: 40, seats: [{ seat: { rigName: 'acme', logicalId: 'dev1.impl', session: 'dev1-impl@acme' }, checkedAt: 'now',
  routing: { file: null, cases: [] }, counts: { gaps: 1, notes: 1, repairs: 1 }, findings: [
    { id: 'n1', severity: 'note', kind: 'path', message: 'dev1-impl is told about /Users/pat/x, which looks like another machine\'s path.', piece: { order: 2, title: 'dev1-impl', source: 's' }, ref: '/Users/pat/x' },
    { id: 'g1', severity: 'gap', kind: 'path', message: 'dev1-impl is told to read /x/playbook.md, which isn\'t on this machine.', piece: { order: 2, title: 'dev1-impl', source: 's' }, ref: '/x/playbook.md', at: { file: GUIDE, line: 22 }, repair },
  ] }] };

async function host(t, { people = [{ entityId: 'pat', displayName: 'Pat' }], propose = { ok: true, qitemId: 'qitem-card-1', existing: false }, cookie = '' } = {}) {
  const { createHost } = await import('../server/host.mjs');
  const { _resetAgents } = await import('../server/places/lib/context.mjs');
  _resetAgents();
  const agent = { key: 'k1', seat: 'dev1-impl@acme', runtime: 'claude-code', logicalId: 'dev1.impl', available: true, conversation: 'c1', state: 'idle' };
  const chat = { handle: async (_req, verb) => (verb === 'roster' ? [200, { groups: [{ agents: [agent] }] }] : [200, {}]) };
  const sent = [];
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(input);
    if (init.method === 'POST') sent.push({ path: u.pathname, body: JSON.parse(init.body), session: init.headers?.['x-openrig-session'] });
    if (u.pathname === '/api/context/seat') return new Response(JSON.stringify(u.searchParams.get('seat') === 'dev1-impl@acme' ? told : { error: 'seat_not_found' }), { status: u.searchParams.get('seat') === 'dev1-impl@acme' ? 200 : 404 });
    if (u.pathname === '/api/context/check') return new Response(JSON.stringify(checked));
    if (u.pathname === `/api/context/repairs/${repair.id}/propose`) return new Response(JSON.stringify(propose), { status: propose.existing ? 200 : 201 });
    if (u.pathname === '/api/gateway/connections') return new Response(JSON.stringify({ humans: people }));
    return new Response('[]');
  };
  const cfg = { port: 0, daemon: 'http://127.0.0.1:7433', bearer: 'b', workspace: 'W', lead: 'dev1-impl@acme', writes: true, appsRoot: null, roots: { work: ROOT }, origins: [], dataDir: null };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, '127.0.0.1', r)); t.after(() => s.close());
  cfg.port = s.address().port;
  const base = `http://127.0.0.1:${s.address().port}`;
  const at = (what) => `${base}/api/studio/agents/${encodeURIComponent('dev1-impl@acme')}/${what}`;
  // A write from this machine's own page: its origin, JSON.
  const post = (what, body) => fetch(at(what), { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', origin: base, ...(cookie ? { cookie } : {}) } }).then((r) => r.json());
  return { at, post, sent };
}

test('through the host: what it was told is Core\'s read, each piece with a Files link where a root holds its file', async (t) => {
  const { at } = await host(t);
  const r = await (await fetch(at('told'))).json();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.pieces.map((p) => p.filesRef), [{ root: 'work', path: 'seat/CLAUDE.md' }, { root: 'work', path: 'seat/CLAUDE.md' }, null]);
});

test('through the host: Check sends Core exactly { seat }, and a repair goes to Core\'s propose as exactly { person: the viewer }, never a file write', async (t) => {
  const { post, sent } = await host(t);
  const c = await post('check', {});
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.deepEqual(c.seats[0].findings.find((f) => f.id === 'g1').filesRef, { root: 'work', path: 'seat/CLAUDE.md' });
  assert.equal((await post('propose', { repair: '../../etc' })).ok, false, 'only a repair id reaches Core');
  const p = await post('propose', { repair: repair.id });
  assert.deepEqual(p, { ok: true, qitemId: 'qitem-card-1', existing: false });
  assert.deepEqual(sent.map((x) => [x.path, x.body, x.session]), [
    ['/api/context/check', { seat: 'dev1-impl@acme' }, undefined],
    [`/api/context/repairs/${repair.id}/propose`, { person: 'pat' }, undefined],
  ], 'no seat header: OpenRig asks, so the answer comes back to it, not to an agent');
  assert.equal(sent.some((x) => /apply/.test(x.path)), false, 'Studio never applies a repair: the person\'s Accept in Needs you does, in Core');
});

test('through the host: with no one to wait for, propose says how to choose who you are, and sends nothing', async (t) => {
  const { post, sent } = await host(t, { people: [{ entityId: 'pat' }, { entityId: 'sam' }] });
  const p = await post('propose', { repair: repair.id });
  assert.equal(p.ok, false); assert.match(p.why, /Choose who you are in People first/);
  assert.deepEqual(sent, []);
});

test('a piece\'s relative link resolves beside its own file; a piece with no file in Studio\'s roots leaves relative links as words', async () => {
  const draw = async (filesRef) => {
    const asked = [];
    const api = async (u) => { if (u.startsWith('/api/studio/files/resolve')) { asked.push(new URL(u, 'http://x').searchParams); return { ok: false }; } return { ok: true, ...told, pieces: [{ ...told.pieces[0], text: 'Read [the plan](plan.md).', filesRef }] }; };
    const e = fakeEl({ innerHTML: '', contains: () => true, querySelector: () => null, addEventListener() {} });
    await toldView(e, { id: 'dev1-impl@acme', name: 'dev1-impl' }, { api, href: () => '#', store: { get: (_k, d) => d, set() {} } }, new AbortController().signal);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    return asked;
  };
  const beside = await draw({ root: 'work', path: 'seat/CLAUDE.md' });
  assert.deepEqual(beside.map((q) => [q.get('target'), q.get('root'), q.get('path')]), [['plan.md', 'work', 'seat/CLAUDE.md']], 'looked up beside seat/CLAUDE.md, not at the root\'s top');
  assert.deepEqual(await draw(null), [], 'no file to resolve from: no lookup at a root\'s top');
});

test('a piece with no file in Studio\'s roots still opens its absolute links through Files; only its relative links stay words', async () => {
  const asked = [];
  const api = async (u) => { if (u.startsWith('/api/studio/files/resolve')) { asked.push(new URL(u, 'http://x').searchParams.get('target')); return { ok: false }; } return { ok: true, ...told, pieces: [{ ...told.pieces[0], text: 'Read [the plan](/work/PLAN.md) and [notes](notes.md).', filesRef: null }] }; };
  const e = fakeEl({ innerHTML: '', contains: () => true, querySelector: () => null, addEventListener() {} });
  await toldView(e, { id: 'dev1-impl@acme', name: 'dev1-impl' }, { api, href: () => '#', store: { get: (_k, d) => d, set() {} } }, new AbortController().signal);
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(asked, ['/work/PLAN.md'], 'the absolute link is looked up; the relative one is not');
});

test('through the host: an open card that asks someone else says whom it waits for, never "for you"', async (t) => {
  const { post } = await host(t, { people: [{ entityId: 'pat', displayName: 'Pat' }, { entityId: 'rosa', displayName: 'Rosa' }], propose: { ok: true, qitemId: 'qitem-card-1', existing: true, person: 'rosa@external' }, cookie: 'studio_person=pat' });
  assert.deepEqual(await post('propose', { repair: repair.id }), { ok: true, qitemId: 'qitem-card-1', existing: true, waitingFor: 'Rosa' });
  assert.equal(TWORDS.waitingFor('Rosa'), 'Already waiting for Rosa in Needs you →');
});

test('through the host: an open card that asks the viewer is "already waiting for you"', async (t) => {
  const { post } = await host(t, { propose: { ok: true, qitemId: 'qitem-card-1', existing: true, person: 'pat' } });
  assert.deepEqual(await post('propose', { repair: repair.id }), { ok: true, qitemId: 'qitem-card-1', existing: true });
});

test('the tab sits between What it knows and About, for every agent on this machine', () => {
  assert.deepEqual(tabsFor({ capabilities: { conversation: true, terminal: true, work: true } }).map(([id, label]) => [id, label]).slice(3, 6),
    [['knows', 'What it knows'], ['told', 'What it was told'], ['about', 'About']]);
});

test('pieces by how they reached it, in Core\'s order; a check\'s gaps apart from its notes', () => {
  assert.deepEqual(toldGroups(told).map((g) => [g.key, g.items.map((p) => p.order)]), [['guidance', [1, 2]], ['pulled', [3]]]);
  const f = findingsOf(checked);
  assert.deepEqual([f.gaps.map((x) => x.id), f.notes.map((x) => x.id)], [['g1'], ['n1']]);
  assert.deepEqual(toldGroups({}), []);
});

test('drawn: the lede, each piece with its source, its notes flagged, and Check it; a failed read says why, never an empty page', async () => {
  const draw = async (answer) => {
    const e = fakeEl({ innerHTML: '', contains: () => true, querySelector: () => null, addEventListener() {} });
    await toldView(e, { id: 'dev1-impl@acme', name: 'dev1-impl' }, { api: async () => answer, href: (r) => (r?.file ? `/files?f=${r.file.root}:${r.file.path}` : '#'), store: { get: (_k, d) => d, set() {} } }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 0));
    return e.innerHTML;
  };
  const out = await draw({ ok: true, ...told, pieces: told.pieces.map((p) => ({ ...p, filesRef: p.file ? { root: 'work', path: 'seat/CLAUDE.md' } : null })) });
  assert.match(out, /What reached dev1-impl when it started [^,]+, [^,]+, in that order, and where each piece came from\./);
  assert.match(out, /data-ttab="guidance"[^>]*>Instructions <span class="or-chip-count">2<\/span>/);
  assert.match(out, /data-ttab="pulled"[^>]*>Told to read <span class="or-chip-count">1<\/span>/);
  assert.match(out, /#1 OpenRig start<\/span><span class="or-split-meta">Built into OpenRig \(guidance\/start\.md\)<\/span>/);
  assert.match(out, /#2 dev1-impl<\/span><span class="or-split-meta">Written into this seat&#39;s CLAUDE\.md · ⚑|#2 dev1-impl<\/span><span class="or-split-meta">Written into this seat's CLAUDE\.md · ⚑/);
  assert.match(out, /data-check[^>]*>Check it</);
  assert.match(out, /data-open-file href="\/files\?f=work:seat\/CLAUDE\.md"/);
  assert.match(out, /lines 1–20/);
  const why = await draw({ ok: false, why: 'This version of OpenRig doesn\'t say what an agent was told.' });
  assert.match(why, /doesn.t say what an agent was told/);
  assert.equal(TWORDS.takesEffect('dev1-impl'), 'Accepting it changes the file. dev1-impl keeps what it started with until its rig is brought back up (rig up --existing), which writes the change in; an in-place restart keeps the old text.');
  assert.equal(TWORDS.takesEffect('dev1-impl', true), 'Accepting it changes the file. dev1-impl reads it for certain at its next start; until then its running session may still have the old line.');
});

test('a check\'s answer in words: a gap with a fix ready first, and the fix as the line now and the line after', () => {
  const chk = { seats: [{ findings: [{ id: 'a', severity: 'gap' }, { id: 'b', severity: 'gap', repair }, { id: 'n', severity: 'note' }] }] };
  assert.deepEqual(findingsOf(chk).gaps.map((f) => f.id), ['b', 'a']);
  assert.deepEqual(diffLines(repair.diff), ['-Read /x/playbook.md first.', '+Read /x/team/playbook.md first.']);
  const gap = (kind) => ({ severity: 'gap', kind });
  assert.equal(TWORDS.found('dev1-impl', [gap('path')]), "1 thing dev1-impl is told to read isn't there");
  assert.equal(TWORDS.found('dev1-impl', ['path', 'skill', 'context-ref', 'guidance', 'path'].map(gap)), "5 things dev1-impl is told to read aren't there");
  // A routing gap's skill is there: a sample task wouldn't reach it. Never said as something that isn't there.
  assert.equal(TWORDS.found('dev1-impl', [gap('routing')]), '1 routing check fails for dev1-impl');
  assert.equal(TWORDS.found('dev1-impl', [gap('routing'), gap('routing')]), '2 routing checks fail for dev1-impl');
  assert.equal(TWORDS.found('dev1-impl', [gap('skill'), gap('routing')]), "1 thing dev1-impl is told to read isn't there, and 1 routing check fails");
  // A reference two packs share a name with needs qualifying: it's said as that, never as something that isn't there.
  const ambiguous = { severity: 'gap', kind: 'context-ref', ambiguous: true };
  assert.equal(TWORDS.found('dev1-impl', [ambiguous]), '1 thing dev1-impl is told to read names more than one pack');
  assert.equal(TWORDS.found('dev1-impl', [gap('path'), ambiguous, gap('routing')]),
    "1 thing dev1-impl is told to read isn't there, 1 thing dev1-impl is told to read names more than one pack, and 1 routing check fails");
});

test('opened from a repair receipt (check=1), the tab runs the check at once, so the person sees the gap count as it is now', async () => {
  const calls = [];
  const api = async (u, o) => { calls.push([u, o?.method ?? 'GET']); return u.endsWith('/check') ? { ok: true, seats: [{ findings: [] }] } : { ok: true, ...told }; };
  const e = fakeEl({ innerHTML: '', contains: () => true, querySelector: () => null, addEventListener() {} });
  await toldView(e, { id: 'dev1-impl@acme', name: 'dev1-impl' }, { api, href: () => '#', store: { get: (_k, d) => d, set() {} } }, new AbortController().signal, { check: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.some(([u, m]) => u.endsWith('/check') && m === 'POST'), 'the check ran on arrival');
  assert.match(e.innerHTML.replace(/&#39;/g, "'"), /Everything dev1-impl is told to read is there\./);
  const plain = []; const e2 = fakeEl({ innerHTML: '', contains: () => true, querySelector: () => null, addEventListener() {} });
  await toldView(e2, { id: 'dev1-impl@acme', name: 'dev1-impl' }, { api: async (u, o) => { plain.push(o?.method ?? 'GET'); return { ok: true, ...told }; }, href: () => '#', store: { get: (_k, d) => d, set() {} } }, new AbortController().signal);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!plain.includes('POST'), 'opened plainly, it waits for Check it');
});

test('Check again reads what the agent is told again too, so the list and the text under it agree after a fix', async () => {
  const reads = [];
  // The selected piece (the first) gets new text: the text under the list must be the new one, not the old.
  const fixed = { ...told, pieces: told.pieces.map((p) => (p.order === 2 ? { ...p, title: 'dev1-impl, repaired', text: 'Read /x/team/playbook.md first.' }
    : p.order === 1 ? { ...p, text: 'Freshly repaired start text.' } : p)) };
  const api = async (u, o) => {
    if (u.endsWith('/check')) return { ok: true, seats: [{ findings: [] }] };
    reads.push(u); return { ok: true, ...(reads.length === 1 ? told : fixed) };
  };
  const e = fakeEl({ innerHTML: '', contains: () => true, querySelector: () => null, addEventListener() {} });
  await toldView(e, { id: 'dev1-impl@acme', name: 'dev1-impl' }, { api, href: () => '#', store: { get: (_k, d) => d, set() {} } }, new AbortController().signal, { check: true });
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  assert.equal(reads.length, 2, 'read once on arrival, and again after the check');
  assert.match(e.innerHTML, /dev1-impl, repaired/);
  assert.match(e.innerHTML, /OpenRig start/, 'the piece shown still draws');
  assert.match(e.innerHTML, /Freshly repaired start text\./, 'the text under the list is the new read');
  assert.doesNotMatch(e.innerHTML, new RegExp(told.pieces[0].text.split('\n').find((l) => l.trim().length > 8).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'and not the old');
});

test('the shell router keeps check=1 on a link to What it was told, so a receipt opens the tab with the check run', async () => {
  const { PLACES } = await import('../web/shell/registry.mjs');
  const { makeRouter } = await import('../web/shell/router.mjs');
  const r = makeRouter(PLACES, 'http://studio.test');
  const link = r.href({ agent: 'dev1-impl@acme', tab: 'told', check: '1' });
  assert.match(link, /[?&]tab=told\b/);
  assert.match(link, /[?&]check=1\b/);
  assert.doesNotMatch(r.href({ agent: 'dev1-impl@acme', tab: 'told' }), /check=/);
});
