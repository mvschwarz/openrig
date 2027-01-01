// An agent page's Knows tab shows what its seat knows (RECAP.md and
// LEARNED.md, the seat's own level only), read through one adapter where Core runs on this machine, and says so plainly anywhere else.
import test, { beforeEach } from 'node:test'; import assert from 'node:assert/strict';
import { seatKnowledge, seatOf, localDaemon, _resetSeatKnow, seatFile, filesRefOf } from '../server/places/lib/seatknow.mjs';
import { knowsTab } from '../web/places/agents/index.mjs';
import fs from 'node:fs';
const FX = JSON.parse(fs.readFileSync(new URL('./fixtures/decisions-api.json', import.meta.url), 'utf8'));   // the decisions fixture
import { fakeEl } from './browser/tpl-string.mjs';

beforeEach(() => _resetSeatKnow());
const level = (altitude, content) => ({ altitude, path: `/t/${altitude}`, source: content === null ? 'absent' : 'topology.root', content });
const trace = (by) => { const calls = []; const f = async (q) => { calls.push(q); const x = by[q.name]; if (x instanceof Error) throw x; return { name: q.name, levels: [level('instance', 'everyone'), level('rig', 'the rig'), level('seat', x ?? null)] }; }; f.calls = calls; return f; };
const agent = { seat: 'builder3-impl@team-rig', logicalId: 'builder3.impl' };

test('the seat folder is <pod>-<member> in the session\'s rig; nothing nameable, no read', () => {
  assert.deepEqual(seatOf(agent), { rig: 'team-rig', seat: 'builder3-impl' });
  assert.equal(seatOf({ seat: 'x@r' }), null);
  assert.equal(seatOf({ seat: 'x@r;rm', logicalId: 'a.b' }), null, 'only safe names reach the CLI');
  assert.equal(localDaemon('http://127.0.0.1:7433'), true); assert.equal(localDaemon('http://localhost:7433'), true);
  assert.equal(localDaemon('http://10.1.2.3:7433'), false); assert.equal(localDaemon('nonsense'), false);
});

test('the seat\'s own RECAP and LEARNED, never the rig\'s or the instance\'s; an absent file is left out; kept briefly', async () => {
  const t = trace({ 'RECAP.md': '# Recap\nNow: the launch.', 'LEARNED.md': null });
  const r = await seatKnowledge(agent, { daemon: 'http://127.0.0.1:7433', trace: t });
  assert.equal(r.ok, true);
  assert.deepEqual(r.files.map((f) => [f.name, f.text]), [['RECAP.md', '# Recap\nNow: the launch.']]);
  assert.deepEqual(t.calls.map((c) => [c.rig, c.seat, c.name]), [['team-rig', 'builder3-impl', 'RECAP.md'], ['team-rig', 'builder3-impl', 'LEARNED.md']]);
  await seatKnowledge(agent, { daemon: 'http://127.0.0.1:7433', trace: t });
  assert.equal(t.calls.length, 2, 'a second look within the minute is served from the last read');
});

test('another machine\'s agent, or a failed read: said plainly, never an empty "knows nothing"', async () => {
  const far = await seatKnowledge(agent, { daemon: 'http://10.0.0.5:7433', trace: trace({}) });
  assert.deepEqual(far, { ok: false, why: 'What this agent knows is kept on 10.0.0.5, and can be read only from that machine.' });
  const bad = await seatKnowledge(agent, { daemon: 'http://127.0.0.1:7433', trace: trace({ 'RECAP.md': new Error('rig: not found') }) });
  assert.equal(bad.ok, false); assert.match(bad.why, /couldn't be read just now/);
});

import { learnedOf } from '../web/places/agents/knows.mjs';
// One layout at any age: a strip of sections with counts, search, then the list. The section shown is the one
// remembered in the tab (ctx.store 'knows-tab'), so each section is drawn here by choosing it.
const draw = async (answer, decisions = { ok: false, status: 404 }, tab = 'now') => {
  const e = fakeEl({ innerHTML: '', contains: () => true, querySelector: () => null, addEventListener() {} });
  const ac = new AbortController();
  await knowsTab(e, { id: 'builder3-impl@team-rig', name: 'builder3-impl' }, { api: async (p) => (p.startsWith('/api/places/decisions/') ? decisions : answer),
    href: (r) => (r?.work?.decision ? `/work?decision=${r.work.decision}` : r?.file ? `/files?f=${r.file.root}:${r.file.path}` : '#'), store: { get: (k, d) => (k === 'knows-tab' ? tab : d), set() {} } }, ac.signal);
  return e.innerHTML;
};
const LEARNED = '# LEARNED\n\n## Working here\n- **Commit and push separately.** The guard read old bodies.\n- Run the e2e gate before handing on.\n\n## Older\nA paragraph lesson.\n';
const known = { ok: true, seat: 'builder3-impl', files: [{ name: 'RECAP.md', text: 'Now: **the launch**.' }, { name: 'LEARNED.md', text: LEARNED }],
  notes: [{ name: 'CARDS.md', at: '2026-11-22T10:00:00Z', bytes: 2048 }], handovers: [{ name: 'RESTORE-MAP-20261121-2203.md', at: '2026-11-21T22:03:00Z', bytes: 14346 }, { name: 'recap-superseded/RECAP-1.md', at: '2026-11-20T10:00:00Z', bytes: 900 }], filesRef: null };

test('LEARNED.md as entries in its own groups: bullets with a bold lead or first sentence, paragraphs where a group has none', () => {
  const g = learnedOf(LEARNED);
  assert.deepEqual(g.map((x) => [x.section, x.items.map((i) => i.t)]), [['Working here', ['Commit and push separately.', 'Run the e2e gate before handing on.']], ['Older', ['A paragraph lesson.']]]);
  assert.match(g[0].items[0].text, /The guard read old bodies\./);
});

// The kit's segmented Learned | Notes | Handovers | Decisions it uses with counts, only the groups that have
// something; search and order; the kit's list and detail (.or-split) with the item's source file and "Open in Files".
test('what an agent knows: the groups with counts (only those with something), Learned first, the list and the first item open beside it', async () => {
  const h = await draw(known, undefined, 'learned');
  assert.match(h, /This stays when the agent is replaced, so the next one starts from here\./);
  assert.match(h, /class="or-tabs segmented"[^>]*>[\s\S]*data-ktab="learned" aria-pressed="true">Learned <span class="or-chip-count">3<\/span>[\s\S]*Notes <span class="or-chip-count">1<\/span>[\s\S]*Handovers <span class="or-chip-count">3<\/span>/,
    'Handovers count the recap (Where it is now) with the restore maps');
  assert.doesNotMatch(h, /Decisions it uses/, 'a Studio without the decisions route has no such group');
  assert.match(h, /<div class="or-split v2a-ksplit"><nav class="or-split-list"/);
  assert.match(h, /A paragraph lesson[\s\S]*Run the e2e gate[\s\S]*Commit and push separately/, 'newest first: the file in reverse');
  assert.match(h, /aria-current="true"[^>]*><span class="or-split-title">A paragraph lesson\.</, 'the first item is open');
  assert.match(h, /data-knows-detail="l:Older:0"[\s\S]*<span class="v2a-kicker">LEARNED\.md · Older<\/span>/, 'the detail names its file and group');
  assert.match(h, /Showing 3 of 3, grouped as the file groups them/); assert.match(h, /Search what builder3-impl knows/);
  assert.doesNotMatch(h, /used \d+ times|Used in|have held this (role|seat)|Written by/, 'nothing that nothing tracks');
  const ho = await draw(known, undefined, 'handovers');
  assert.match(ho, /Where it is now[\s\S]*RESTORE-MAP-20261121-2203\.md[\s\S]*14 KB[\s\S]*recap-superseded\/RECAP-1\.md/, 'the recap first, then the restore maps, newest first');
  // An empty group isn't drawn; a seat that wrote nothing says so.
  const bare = await draw({ ok: true, seat: 'x', files: [{ name: 'LEARNED.md', text: LEARNED }], notes: [], handovers: [] }, undefined, 'notes');
  assert.doesNotMatch(bare, /data-ktab="notes"|data-ktab="handovers"/); assert.match(bare, /data-ktab="learned" aria-pressed="true"/, 'an absent group falls back to the first');
  assert.match(await draw({ ok: true, seat: 'x', files: [], notes: [], handovers: [] }, undefined, 'learned'), /hasn't written anything down yet/);
  assert.match(await draw({ ok: false, why: 'What this agent knows is kept on station-b, and can be read only from that machine.' }), /kept on station-b, and can be read only from that machine\./);
});

test('what an agent knows: "Open in Files" only where Files can open the file; Decisions it uses N, each opening Decisions; unreadable says why', async () => {
  const withFiles = { ...known, filesRef: { root: 'work', path: 'seats/builder3-impl' } };
  const h = await draw(withFiles, undefined, 'learned');
  assert.match(h, /data-open-file href="\/files\?f=work:seats\/builder3-impl\/LEARNED\.md">Open in Files</);
  assert.match(h, /data-open-folder href="\/files\?f=work:seats\/builder3-impl">Open the folder in Files →/);
  assert.doesNotMatch(await draw(known, undefined, 'learned'), /Open in Files|Open the folder/, 'no Files root holds it: no link');
  const d = await draw(known, FX.agent, 'decisions');
  assert.match(d, /data-ktab="decisions" aria-pressed="true">Decisions it uses <span class="or-chip-count">1</);
  assert.match(d, /<span class="or-split-title">Importer database: SQLite<\/span><span class="or-split-meta">Decided by Maya · [^<]*· cited 2 times</);
  assert.match(d, /href="\/work\?decision=decision-20261123-0441-importer-database">Open in Decisions →/);
  assert.match(await draw(known, { ...FX.agentUnreadable, status: 503 }, 'decisions'), /Decisions couldn't be read from OpenRig just now\./);
});

// The tab as a person uses it: the last drawn template is kept so a test can click an item or type a search (no DOM to click in).
const open = async (answer, tab) => {
  const e = fakeEl({ innerHTML: '', contains: () => true, querySelector: () => null, addEventListener() {} });
  let last; const make = e.ownerDocument.createElement;
  e.ownerDocument.createElement = () => { const n = make(); const ai = n._$litPart$._$AI; n._$litPart$._$AI = (v) => { last = v; ai(v); }; return n; };
  const ac = new AbortController();
  await knowsTab(e, { id: 'builder3-impl@team-rig', name: 'builder3-impl' }, { api: async (p) => (p.startsWith('/api/places/decisions/') ? { ok: false, status: 404 }
    : p.includes('?name=') ? { ok: true, text: `the text of ${decodeURIComponent(p.split('?name=')[1])}` } : answer),
  href: () => '#', store: { get: (k, d) => (k === 'knows-tab' ? tab : d), set() {} } }, ac.signal);
  // The handler bound by `binding` in the template that binds `data-kitem=` to `item` (each list item is its own template).
  const handler = (binding, item) => {
    const walk = (v) => {
      if (!v || typeof v !== 'object') return null;
      if (Array.isArray(v)) { for (const x of v) { const f = walk(x); if (f) return f; } return null; }
      if (!Array.isArray(v.strings)) return null;
      const at = v.strings.findIndex((s, i) => s.endsWith(binding) && typeof v.values[i] === 'function');
      const isItem = item === undefined || v.strings.some((s, i) => s.endsWith('data-kitem=') && v.values[i] === item);
      if (at >= 0 && isItem) return v.values[at];
      for (const x of v.values) { const f = walk(x); if (f) return f; }
      return null;
    };
    return walk(last);
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    html: () => e.innerHTML,
    click: async (key) => { handler('@click=', key)(); await settle(); },
    search: async (q) => { handler('@input=')({ target: { value: q } }); await settle(); },
  };
};
const notesOnly = { ok: true, seat: 'builder3-impl', files: [], handovers: [], filesRef: null,
  notes: [{ name: 'PLAN.md', at: '2026-11-23T10:00:00Z', bytes: 900 }, { name: 'CARDS.md', at: '2026-11-22T10:00:00Z', bytes: 2048 }] };

test('what an agent knows: an item clicked in the group shown in place of the remembered one opens', async () => {
  const tab = await open(notesOnly, 'learned');
  assert.match(tab.html(), /data-ktab="notes" aria-pressed="true"/, 'no Learned group, so Notes is shown');
  await tab.click('f:CARDS.md');
  assert.match(tab.html(), /aria-current="true"[^>]*><span class="or-split-title">CARDS\.md</);
  assert.match(tab.html(), /data-knows-detail="f:CARDS\.md"[\s\S]*the text of CARDS\.md/);
});

test('what an agent knows: a search that hides the open item opens the first one it shows, and reads it', async () => {
  const tab = await open(notesOnly, 'notes');
  await tab.click('f:PLAN.md');
  assert.match(tab.html(), /data-knows-detail="f:PLAN\.md"[\s\S]*the text of PLAN\.md/);
  await tab.search('cards');
  assert.match(tab.html(), /data-knows-detail="f:CARDS\.md"[\s\S]*the text of CARDS\.md/);
  assert.doesNotMatch(tab.html(), /Reading…/);
});

// Keep Studio light (two CLI spawns per open cost ~500 ms of host CPU each time). Core names the folder once per seat;
// then the files are read straight from it, and an edit shows at once (the answer is kept by the files' modified times, not a timer).
test('light: one trace per seat names the folder; then no spawns; an edited LEARNED shows at once', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-')), seatPath = (n) => path.join(dir, n);
  fs.writeFileSync(seatPath('RECAP.md'), '# Recap\nNow: perf.'); fs.writeFileSync(seatPath('LEARNED.md'), '## Group\n- **First**: one.');
  const calls = [];
  const t = async (q) => { calls.push(q.name); return { name: q.name, levels: [{ altitude: 'seat', path: seatPath(q.name), source: 'topology.root', content: 'from the trace' }] }; };
  const r = await seatKnowledge(agent, { daemon: 'http://127.0.0.1:7433', trace: t });
  assert.deepEqual(r.files.map((f) => [f.name, f.text]), [['RECAP.md', '# Recap\nNow: perf.'], ['LEARNED.md', '## Group\n- **First**: one.']], 'both read from the folder');
  assert.deepEqual(calls, ['RECAP.md'], 'one trace names the folder; the second file is read from disk');
  for (let k = 0; k < 5; k++) await seatKnowledge(agent, { daemon: 'http://127.0.0.1:7433', trace: t, now: () => Date.now() + 3_600_000 });
  assert.deepEqual(calls, ['RECAP.md'], 'later opens spawn nothing, however long after');
  fs.writeFileSync(seatPath('LEARNED.md'), '## Group\n- **First**: one.\n- **Second**: two, a longer line.');
  const again = await seatKnowledge(agent, { daemon: 'http://127.0.0.1:7433', trace: t });
  assert.match(again.files.find((f) => f.name === 'LEARNED.md').text, /Second/, 'an edit shows at once');
  assert.deepEqual(calls, ['RECAP.md']);
});

// The lists were kept by RECAP's, LEARNED's and the top folder's modified times only, so a
// handover added in recap-superseded/ never showed (Handovers stayed 7 two minutes later), and an edited note kept its old date and size.
test('light: a new handover in a subfolder and an edited note show at the next open, still with no spawn', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-')), seatPath = (n) => path.join(dir, n);
  fs.writeFileSync(seatPath('RECAP.md'), '# Recap'); fs.mkdirSync(seatPath('recap-superseded')); fs.mkdirSync(seatPath('notes'));
  fs.writeFileSync(seatPath('recap-superseded/RECAP-20261031.md'), 'October'); fs.writeFileSync(seatPath('notes/plan.md'), 'short');
  const calls = [];
  const t = async (q) => { calls.push(q.name); return { name: q.name, levels: [{ altitude: 'seat', path: seatPath(q.name), source: 'topology.root', content: 'from the trace' }] }; };
  const seat = { seat: 'qa-light@rig', logicalId: 'qa.light' };   // its own seat, so the first test's folder isn't reused
  const r = await seatKnowledge(seat, { daemon: 'http://127.0.0.1:7433', trace: t });
  assert.deepEqual(r.handovers.map((f) => f.name), ['recap-superseded/RECAP-20261031.md']);
  const before = r.notes.find((f) => f.name === 'notes/plan.md').bytes;
  fs.writeFileSync(seatPath('recap-superseded/RECAP-20261123.md'), 'November');
  fs.writeFileSync(seatPath('notes/plan.md'), 'a much longer plan than before');
  const again = await seatKnowledge(seat, { daemon: 'http://127.0.0.1:7433', trace: t });
  assert.deepEqual(again.handovers.map((f) => f.name).sort(), ['recap-superseded/RECAP-20261031.md', 'recap-superseded/RECAP-20261123.md'], 'the new handover shows');
  assert.notEqual(again.notes.find((f) => f.name === 'notes/plan.md').bytes, before, 'the edited note shows its new size');
  assert.deepEqual(calls, ['RECAP.md'], 'still one trace for the seat');
});

// A seat folder's credential-like files never show to an admitted viewer.
test('Notes are .md and .txt only, and nothing named like a credential lists or opens; reads are bounded', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-')), seatPath = (n) => path.join(dir, n);
  fs.writeFileSync(seatPath('RECAP.md'), '# Recap');
  for (const n of ['credentials.json', 'token.txt', 'secrets.yaml', 'api-key.md', 'cards.json', 'plan.md', 'log.txt']) fs.writeFileSync(seatPath(n), 'x');
  fs.mkdirSync(seatPath('secrets')); fs.writeFileSync(seatPath('secrets/notes.md'), 'x');
  fs.writeFileSync(seatPath('big.md'), 'y'.repeat(1024 * 1024 + 10));
  const t = async (q) => ({ name: q.name, levels: [{ altitude: 'seat', path: seatPath(q.name), source: 'topology.root', content: '' }] });
  const seat = { seat: 'qa-secret@rig', logicalId: 'qa.secret' };
  const r = await seatKnowledge(seat, { daemon: 'http://127.0.0.1:7433', trace: t });
  assert.deepEqual(r.notes.map((f) => f.name).sort(), ['big.md', 'log.txt', 'plan.md']);
  for (const n of ['credentials.json', 'token.txt', 'secrets.yaml', 'api-key.md', 'secrets/notes.md']) assert.equal(seatFile(seat, n).ok, false, n);
  const big = seatFile(seat, 'big.md');
  assert.equal(big.ok, true); assert.equal(big.truncated, true); assert.equal(big.text.length, 1024 * 1024);
});

// No rig on the host's PATH made every trace fail with ENOENT; the page now says so plainly.
test('a trace whose rig command is missing says so plainly (and logs the reason)', async () => {
  const seat = { seat: 'qa-norig@rig', logicalId: 'qa.norig' };
  const trace = async () => { throw Object.assign(new Error('spawn rig ENOENT'), { code: 'ENOENT' }); };
  const logged = []; const err = console.error; console.error = (...a) => logged.push(a.join(' '));
  try {
    const r = await seatKnowledge(seat, { daemon: 'http://127.0.0.1:7433', trace });
    assert.equal(r.ok, false); assert.match(r.why, /can't find OpenRig's rig command/);
    assert.match(logged.join('\n'), /"code":"ENOENT"/);
    // A rig on the PATH that can't be run (e.g. /usr/bin/rig pointing into another user's folder) is EACCES.
    const denied = await seatKnowledge({ seat: 'qa-denied@rig', logicalId: 'qa.denied' }, { daemon: 'http://127.0.0.1:7433', trace: async () => { throw Object.assign(new Error('spawn rig EACCES'), { code: 'EACCES' }); } });
    assert.match(denied.why, /can't run OpenRig's rig command/, "present but failing is 'can't run'");
    assert.match(denied.why, /OPENRIG_RIG_BIN/, "both keep the setup line");
    const other = await seatKnowledge({ seat: 'qa-slow@rig', logicalId: 'qa.slow' }, { daemon: 'http://127.0.0.1:7433', trace: async () => { throw new Error('timeout'); } });
    assert.match(other.why, /couldn't be read just now/);
  } finally { console.error = err; }
});

// Managed compaction writes a seat's restore maps into its LAUNCH folder; they're Handovers too.
test('the launch folder\'s restore maps are Handovers (and open); only those names, no symlinks, nothing outside', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-')), cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-'));
  try {
    fs.writeFileSync(path.join(dir, 'RECAP.md'), '# Recap');
    const seat = { seat: 'qa-launch@rig', id: 'qa-launch@rig', logicalId: 'qa.launch' };
    const base = path.join(cwd, '.openrig', 'compaction', 'preparation', 'qa-launch@rig');
    fs.mkdirSync(path.join(base, 'a1'), { recursive: true }); fs.mkdirSync(path.join(base, 'a2'));
    fs.writeFileSync(path.join(base, 'a1', 'RESTORE-MAP.md'), 'map one'); fs.writeFileSync(path.join(base, 'a1', 'RESTORED-20261123-1259.md'), 'restored');
    fs.writeFileSync(path.join(base, 'a2', 'RESTORE-MAP.md.tmp'), 'half written'); fs.writeFileSync(path.join(base, 'a2', 'secrets.md'), 'no');
    fs.symlinkSync('/etc/hosts', path.join(base, 'a2', 'RESTORE-MAP.md'));
    const t = async (q) => ({ name: q.name, levels: [{ altitude: 'seat', path: path.join(dir, q.name), source: 'topology.root', content: '' }] });
    const r = await seatKnowledge(seat, { daemon: 'http://127.0.0.1:7433', trace: t, cwd });
    assert.deepEqual(r.handovers.map((f) => f.name).sort(), ['launch/a1/RESTORE-MAP.md', 'launch/a1/RESTORED-20261123-1259.md']);
    assert.equal(seatFile(seat, 'launch/a1/RESTORE-MAP.md').text, 'map one');
    for (const bad of ['launch/a2/RESTORE-MAP.md', 'launch/a2/secrets.md', 'launch/../../etc/hosts', 'launch/a1/../a2/secrets.md']) assert.equal(seatFile(seat, bad).ok, false, bad);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('seatCwdOf: a seat\'s launch folder from the shared agents read (Core\'s node cwd), no read of its own', async () => {
  const { seatCwdOf, _resetAgents } = await import('../server/places/lib/context.mjs');
  _resetAgents(); const seen = [];
  const daemon = async (p) => { seen.push(p); return p === '/api/rigs' ? { status: 200, body: [{ id: 'r1' }] } : { status: 200, body: [{ canonicalSessionName: 'a-b@rig', cwd: '/home/w/work' }, { canonicalSessionName: 'c-d@rig', cwd: 'relative' }] }; };
  const cfg = { daemon: 'http://127.0.0.1:9' };
  assert.equal(await seatCwdOf(daemon, cfg, 'a-b@rig'), '/home/w/work');
  assert.equal(await seatCwdOf(daemon, cfg, 'c-d@rig'), null, 'a relative cwd is not kept');
  assert.equal(await seatCwdOf(daemon, cfg, 'x@rig'), null);
  assert.equal(seen.length, 2, 'one /api/rigs and one /nodes, shared by every call');
  _resetAgents();
});

// Through the HOST, the route's agent is a roster entry ({ seat, key, logicalId }, no id), so
// seatCwdOf(…, a.id) asked for undefined and no launch file ever listed on a real Studio. The test above passes the cwd in by hand.
test('through the host: a roster agent (seat, no id) gets its launch folder\'s restore maps under Handovers', async (t) => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), http = await import('node:http');
  const { createHost } = await import('../server/host.mjs');
  const { _resetAgents } = await import('../server/places/lib/context.mjs');
  _resetAgents();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-')), cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-')), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'rigbin-'));
  const oldBin = process.env.OPENRIG_RIG_BIN;
  t.after(() => { process.env.OPENRIG_RIG_BIN = oldBin ?? ''; if (oldBin === undefined) delete process.env.OPENRIG_RIG_BIN; for (const d of [dir, cwd, bin]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(dir, 'RECAP.md'), '# Recap');
  const base = path.join(cwd, '.openrig', 'compaction', 'preparation', 'qa-launch@rig', 'a1');
  fs.mkdirSync(base, { recursive: true }); fs.writeFileSync(path.join(base, 'RESTORE-MAP.md'), 'map one');
  // A stand-in for `rig context trace … --json`: the seat level names the seat folder.
  const rig = path.join(bin, 'rig');
  fs.writeFileSync(rig, `#!/usr/bin/env node\nconst a=process.argv; const name=a[a.indexOf('--name')+1];\nprocess.stdout.write(JSON.stringify({ name, levels: [{ altitude: 'seat', path: ${JSON.stringify(dir)} + '/' + name, source: 'topology.root', content: '' }] }));\n`);
  fs.chmodSync(rig, 0o755); process.env.OPENRIG_RIG_BIN = rig;
  const agent = { key: 'k1', seat: 'qa-launch@rig', runtime: 'claude-code', logicalId: 'qa.launch', available: true, conversation: 'c1', state: 'idle' };
  const chat = { handle: async (_req, verb) => (verb === 'roster' ? [200, { groups: [{ agents: [agent] }] }] : [200, {}]) };
  const fetchImpl = async (input) => {
    const u = new URL(input);
    if (u.pathname === '/api/rigs') return new Response(JSON.stringify([{ id: 'r1' }]));
    if (u.pathname === '/api/rigs/r1/nodes') return new Response(JSON.stringify([{ canonicalSessionName: 'qa-launch@rig', cwd }]));
    return new Response('[]');
  };
  const cfg = { port: 0, daemon: 'http://127.0.0.1:7433', bearer: 'b', workspace: 'W', lead: 'qa-launch@rig', writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, '127.0.0.1', r)); t.after(() => s.close());
  cfg.port = s.address().port;
  const r = await (await fetch(`http://127.0.0.1:${s.address().port}/api/studio/agents/${encodeURIComponent('qa-launch@rig')}/knows`)).json();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.handovers.map((f) => f.name), ['launch/a1/RESTORE-MAP.md']);
  const f = await (await fetch(`http://127.0.0.1:${s.address().port}/api/studio/agents/${encodeURIComponent('qa-launch@rig')}/knows?name=${encodeURIComponent('launch/a1/RESTORE-MAP.md')}`)).json();
  assert.equal(f.text, 'map one');
});

// Launch-folder restore maps read as 'Restore map · Nov 23, 16:06' and 'Restored · Nov 23, 16:10'.
test('launchLabel: restore maps and restore notes get plain words; anything else keeps its name', async () => {
  const { launchLabel } = await import('../web/places/agents/knows.mjs');
  assert.match(launchLabel({ name: 'launch/0e10/RESTORE-MAP.md', at: '2026-11-23T16:06:00Z' }), /^Restore map · 23 Nov, \d{1,2}:\d\d/, 'day first');
  assert.match(launchLabel({ name: 'launch/0e10/RESTORED-20261123-1610.md', at: '2026-11-24T00:00:00Z' }), /^Restored · 23 Nov, \d{1,2}:\d\d/, 'the time in the name wins');
  assert.equal(launchLabel({ name: 'RESTORE-MAP-20261121-2203.md', at: '2026-11-21T22:03:00Z' }), null, 'a seat-folder file keeps its own name');
});

test('filesRefOf accepts ..-prefixed folders inside a Files root while rejecting parent and sibling escapes', async () => {
  const path = await import('node:path');
  const base = path.resolve('/srv/studio-root');
  const roots = { work: base };
  assert.deepEqual(filesRefOf(base, roots), { root: 'work', path: '' });
  assert.deepEqual(filesRefOf(path.join(base, '..seat'), roots), { root: 'work', path: '..seat' });
  assert.deepEqual(filesRefOf(path.join(base, '..team', 'seats', 'builder'), roots), { root: 'work', path: path.join('..team', 'seats', 'builder') });
  assert.equal(filesRefOf(path.dirname(base), roots), null, 'parent directory is outside root');
  assert.equal(filesRefOf(path.join(path.dirname(base), '..outside'), roots), null, '..-prefixed parent sibling is outside root');
  assert.equal(filesRefOf(`${base}-other`, roots), null, 'same-prefix sibling directory is outside root');
});
