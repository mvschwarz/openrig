import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { markdown } from '../web/shell/markdown.mjs';
import needs from '../web/places/needs/index.mjs';
import { filesBridge } from '../server/host.mjs';
import { resolveFileReference } from '../server/file-reference.mjs';
import { HISTORY_MAX } from '../server/places/needs.mjs';
import { fakeEl } from './browser/tpl-string.mjs';   // The places draw with lit-html; this keeps their HTML as text

const signal = new AbortController().signal;
const href = ({ file }) => `/files/${file.root}/${file.path}`;
test('only resolved local raster images load inline; missing, external and SVG references stay links or text', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acme-images-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['header.png', 'drawing.svg']) fs.writeFileSync(path.join(dir, name), 'synthetic');
  const ctx = { href, api: async (u) => { const q = new URL(u, 'http://fixture').searchParams; const file = resolveFileReference({ media: dir }, q.get('target')); return file ? { file } : { ok: false }; } };
  const html = await markdown(`![Header](<${dir}/header.png>) ![Missing](missing.png) ![Remote](https://elsewhere.invalid/x.png) ![Drawing](drawing.svg)\n<img src=x onerror="globalThis.PWN=1">`, { ctx });
  assert.match(html, /<img src="\/api\/studio\/files\/raw\?root=media&amp;path=header.png" alt="Header"/);
  assert.match(html, /href="\/files\/media\/header.png"/);
  assert.equal((html.match(/<img\b/g) ?? []).length, 1);
  assert.match(html, /Missing <span class="gone">\(not available\)/);
  assert.match(html, /href="https:\/\/elsewhere.invalid\/x.png" target="_blank"/);
  assert.match(html, /href="\/files\/media\/drawing.svg"/);
  assert.doesNotMatch(html, /<[^>]+\sonerror=|<svg\b/);
});

test('the image route and alternative text are escaped; a conversation image opens the quick view', async () => {
  const ctx = { href, api: async () => ({ file: { root: 'media', path: 'my image&x.png' } }) };
  const html = await markdown('![a " quote](image.png)', { ctx, toFile: () => '/agents/lead?peek=file%3Amedia%3Amy-image.png' });
  assert.match(html, /alt="a &quot; quote"/);
  assert.match(html, /path=my\+image%26x.png/);
  assert.match(html, /href="\/agents\/lead\?peek=/);
  const hostile = await markdown('![<img onerror=x>](image.png)', { ctx });
  assert.match(hostile, /alt="&lt;img onerror=x&gt;"/);
  assert.doesNotMatch(hostile, /alt="<img|alt="&amp;lt;/);
});

async function globals(fn) {
  const before = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  Object.assign(globalThis, { document: { querySelector: () => ({}) }, location: { pathname: '/needs', search: '' }, CSS: { escape: (s) => s } });
  try { return await fn(); } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; } }
}
test('an evidence image remains outside the clipped explanation and never becomes an editable control', () => globals(async () => {
  const item = { id: 'qitem-acme-picture', title: 'Header font', body: 'Long explanation. '.repeat(80), evidence: '/home/acme/media/header.png', state: 'pending', open: true, assignee: { kind: 'you' }, from: { kind: 'agent', name: 'lead' }, ask: { questions: [], intent: 'decision' }, revision: 'dr-1' };
  const ctx = { href, api: async (u) => u.startsWith('/api/studio/files/resolve') ? { file: { root: 'media', path: 'header.png' } } : { known: true, viewKey: 'sam', items: [item], counts: {}, canWrite: true, canAnswer: true }, store: { get() {}, set() {} }, badge() {}, go() {} };
  const el = fakeEl({ innerHTML: '', addEventListener() {}, querySelector: () => null });
  await needs.main(el, { layer: 'current', stream: 'all', open: item.id }, ctx, signal);
  const clip = el.innerHTML.indexOf('class="why clip"');
  const fullButton = el.innerHTML.indexOf('data-full=');
  const image = el.innerHTML.indexOf('<img ');
  assert(clip > -1 && fullButton > clip && image > fullButton, 'picture follows the clipped body and Show all control');
  assert.match(el.innerHTML, /Evidence: <a class="lnkin"/);
  assert.match(el.innerHTML, /alt="header.png"/);
  assert.doesNotMatch(el.innerHTML, /contenteditable/);
}));

// Files draws through the template layer, so this check runs in a browser: test/browser/files.html (harness.run()).

test('PDF byte serving uses application/pdf and preserves range responses from older providers', async (t) => {
  const cfg = { roots: { media: '/synthetic' } }; let gotRange = '';
  const bridge = filesBridge(cfg, 1, async (_u, opts) => { gotRange = opts.headers.range; return new Response('%PDF-', { status: 206, headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-4/40', 'accept-ranges': 'bytes' } }); });
  const s = http.createServer((req, res) => bridge(req, res, new URL(req.url, 'http://fixture'))); await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => s.close());
  const r = await fetch(`http://127.0.0.1:${s.address().port}/api/studio/files/raw?root=media&path=report.pdf`, { headers: { range: 'bytes=0-4' } });
  assert.equal(r.status, 206); assert.equal(r.headers.get('content-type'), 'application/pdf'); assert.equal(r.headers.get('content-range'), 'bytes 0-4/40'); assert.equal(gotRange, 'bytes=0-4'); assert.equal(await r.text(), '%PDF-');
});

// A sound or film this machine's file server sends untyped (an .ogg there is octet-stream) is named from its file, as a PDF is, so the
// player takes it; a page or picture's type and sandbox are untouched.
test('a sound sent untyped by the file server is typed by its name, so it plays; its range is kept', async (t) => {
  const cfg = { roots: { media: '/synthetic' } };
  const bridge = filesBridge(cfg, 1, async () => new Response('OggS', { status: 206, headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-3/40', 'accept-ranges': 'bytes' } }));
  const s = http.createServer((req, res) => bridge(req, res, new URL(req.url, 'http://fixture'))); await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => s.close());
  const r = await fetch(`http://127.0.0.1:${s.address().port}/api/studio/files/raw?root=media&path=take.ogg`, { headers: { range: 'bytes=0-3' } });
  assert.equal(r.status, 206); assert.equal(r.headers.get('content-type'), 'audio/ogg'); assert.equal(r.headers.get('content-range'), 'bytes 0-3/40');
});

async function decidedFixture(t, rows, details, failList = false, transitions = () => []) {
  const { handle } = await import('../server/places/needs.mjs');
  const { _closeStores, _resetAgents } = await import('../server/places/lib/context.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acme-decided-'));
  t.after(() => { _closeStores(); _resetAgents(); fs.rmSync(dir, { recursive: true, force: true }); });
  let active = 0, peak = 0; const calls = [], transitionCalls = [];
  const daemon = async (target) => {
    const u = new URL(target, 'http://fixture');
    if (u.pathname === '/api/rigs') return { status: 200, body: [] };
    if (u.pathname === '/api/team-operations/capabilities') return { status: 200, body: { capabilities: { 'needs-me.read': 'supported' } } };
    if (u.pathname === '/api/attention') return { status: 200, body: { perspective: { basis: 'chosen-here' }, items: [] } };
    if (u.pathname === '/api/queue/attention-aggregate') return { status: 404, body: null };   // The multi-machine read: no other machines here, never a row read
    if (u.pathname === '/api/queue/list') return { status: failList && u.searchParams.get('state') === 'done' ? 503 : 200, body: u.searchParams.get('state') === 'done' ? rows : [] };
    if (u.pathname.endsWith('/transitions')) {
      const id = decodeURIComponent(u.pathname.slice('/api/queue/'.length, -'/transitions'.length)); transitionCalls.push(id); active++; peak = Math.max(peak, active);
      try { await new Promise(r => setTimeout(r, 3)); return { status: 200, body: transitions(id) }; } finally { active--; }
    }
    if (u.pathname.startsWith('/api/queue/')) {
      const id = decodeURIComponent(u.pathname.slice('/api/queue/'.length)); calls.push(id); active++; peak = Math.max(peak, active);
      try { await new Promise(r => setTimeout(r, 3)); return details(id); } finally { active--; }
    }
    return { status: 404, body: null };
  };
  let data;
  await handle({ method: 'GET', url: 'http://fixture/api/places/needs/items?layer=decided' }, {}, { path: 'items', viewer: { owner: true, entityId: 'maya', name: 'Maya' }, daemon,
    cfg: { daemon: `http://fixture-${path.basename(dir)}`, dataDir: dir, roots: {} }, json: (_res, _status, body) => { data = body; return true; } });
  return { data, calls, transitionCalls, peak };
}
const summaryRow = (n) => ({ qitemId: `qitem-fixture-hydration-${n}`, summary: 'Check the real result', body: 'Read the recorded answer.', state: 'done', destinationSession: 'maya@external', sourceSession: 'lead@team', humanQuestions: null, humanAnswers: null, tags: [] });
const detailRow = (row) => ({ ...row, answers: [{ by: 'maya@external', at: '2026-11-15T12:54:42Z', text: 'Actual saved free-text result', recordedIdentity: null }] });
test('Decided hydrates the real Core list projection before filtering free-text answers', async (t) => {
  const summary = summaryRow(1); const f = await decidedFixture(t, [summary], () => ({ status: 200, body: detailRow(summary) }));
  assert.deepEqual(f.calls, [summary.qitemId]); assert.equal(f.data.items.length, 1);
  assert.deepEqual(f.transitionCalls, [], 'an answer without a reply reference needs no Slack lookup');
  assert.equal(f.data.items[0].ask.answers, null); assert.equal(f.data.items[0].ask.recorded.text, 'Actual saved free-text result'); assert.equal(f.data.recordedUnread, 0);
});
test('the Decided join is capped at HISTORY_MAX and eight concurrent reads; moved rows are not shown from a stale list', async (t) => {
  const rows = Array.from({ length: HISTORY_MAX + 3 }, (_, i) => summaryRow(i));
  const f = await decidedFixture(t, rows, (id) => { const row = rows.find(r => r.qitemId === id); return { status: 200, body: { ...detailRow(row), ...(id === rows[0].qitemId ? { destinationSession: 'sam@external' } : {}) } }; });
  assert.equal(f.calls.length, HISTORY_MAX); assert(f.peak <= 8 && f.peak > 1); assert.equal(f.data.bounded, true);
  assert.equal(f.data.items.length, HISTORY_MAX - 1); assert.equal(f.data.items.some(i => i.id === rows[0].qitemId), false);
  assert.deepEqual(f.transitionCalls, [], 'these answers have no reply references to check');
});
test('Decided bounds reply evidence reads to the selected answers and eight concurrent requests', async (t) => {
  const rows = Array.from({ length: HISTORY_MAX + 3 }, (_, i) => summaryRow(i));
  const f = await decidedFixture(t, rows, (id) => {
    const row = rows.find(r => r.qitemId === id);
    if (!row) { const parent = id.replace('qitem-fixture-reply-', 'qitem-fixture-hydration-'); return { status: 200, body: { qitemId: id, sourceSession: 'maya@external', replyTo: parent, tags: ['human-answer', 'inbound', 'slack-body:abcdef0123456789'] } }; }
    const item = detailRow(row); item.answers[0].qitemId = row.qitemId.replace('qitem-fixture-hydration-', 'qitem-fixture-reply-');
    return { status: 200, body: { ...item, ...(id === rows[0].qitemId ? { destinationSession: 'sam@external' } : {}) } };
  }, false, () => [{ actorSession: 'daemon@kernel', transitionNote: 'slack-posted human=maya@external', ts: '2026-11-15T12:00:00Z' }]);
  assert.equal(f.calls.filter(id => id.startsWith('qitem-fixture-hydration-')).length, HISTORY_MAX);
  assert.equal(f.calls.filter(id => id.startsWith('qitem-fixture-reply-')).length, HISTORY_MAX - 1);
  assert.equal(f.transitionCalls.length, HISTORY_MAX - 1); assert(f.peak <= 8 && f.peak > 1);
  assert.equal(f.transitionCalls.includes(rows[0].qitemId), false, 'a moved answer has no follow-up reads');
  assert.equal(f.data.items.length, HISTORY_MAX - 1); assert.ok(f.data.items.every(i => i.ask.recorded.via === 'slack'));
});
test('partial and failed Decided reads keep known records and never claim Nothing decided yet', async (t) => {
  const rows = [summaryRow(1), summaryRow(2), summaryRow(3)];
  const f = await decidedFixture(t, rows, (id) => id === rows[0].qitemId ? { status: 200, body: detailRow(rows[0]) } : { status: 503 });
  assert.equal(f.data.items.length, 1); assert.equal(f.data.recordedUnread, 2);
  await globals(async () => {
    const el = fakeEl({ innerHTML: '', addEventListener() {}, querySelector: () => null });
    const ctx = { api: async () => f.data, href, store: { get() {}, set() {} }, badge() {}, go() {} };
    await needs.main(el, { layer: 'decided', stream: 'all', open: '' }, ctx, signal);
    assert.match(el.innerHTML, /2 recorded answers couldn’t be read/); assert.match(el.innerHTML, /Check again/); assert.doesNotMatch(el.innerHTML, /Nothing decided yet/);
    const nextCtx = { ...ctx, api: async () => ({ ...f.data, items: [] }) };
    await needs.main(el, { layer: 'decided', stream: 'all', open: '' }, nextCtx, signal);
    assert.match(el.innerHTML, /What you decided couldn’t be read/); assert.doesNotMatch(el.innerHTML, /Nothing decided yet/);
  });
  const failed = await decidedFixture(t, [], () => ({ status: 404 }), true); assert.equal(failed.data.known, false); assert.match(failed.data.why, /couldn’t be read/);
});


test('explicit folder references open Files; default file references and escaped folders remain unavailable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acme-folder-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const media = path.join(dir, 'media'), outside = path.join(dir, 'outside');fs.mkdirSync(media);fs.mkdirSync(outside);fs.mkdirSync(path.join(media, 'pages'));fs.symlinkSync(outside, path.join(media, 'escape'));
  const roots = { media };
  assert.equal(resolveFileReference(roots, path.join(media, 'pages')), null, 'Home file mentions remain strictly files');
  assert.deepEqual(resolveFileReference(roots, path.join(media, 'pages')+'/', { entry: true }), { root: 'media', path: 'pages' });
  assert.equal(resolveFileReference(roots, path.join(media, 'escape')+'/', { entry: true }), null);
  assert.equal(resolveFileReference(roots, outside+'/', { entry: true }), null);
  const ctx = { href, api: async (u) => { const q=new URL(u,'http://fixture').searchParams;const file=resolveFileReference(roots,q.get('target'),{ entry:q.get('entry')==='1' });return file?{file}:{ok:false}; } };
  const html=await markdown(`[Pages](<${media}/pages/>) [Missing](<${media}/missing/>)`,{ctx,toFile:()=>'/wrong-file-peek'});
  assert.match(html,/href="\/files\/media\/pages"/);assert.doesNotMatch(html,/wrong-file-peek/);assert.match(html,/Missing <span class="gone">\(not available\)/);
});
