// Turn on an app this Studio ships (Core's rig ui enable-app): the host lists what Core says the release ships, and passes one plain id
// to Core's enable route with the owner's token. Nothing else goes through, and only from this Studio's own page.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHost} from '../server/host.mjs';

/** A stand-in Core that records each request and answers from `answers` by path. */
async function core(t, answers) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
      const a = answers[req.url] ?? { status: 404, body: { error: 'not_found' } };
      res.writeHead(a.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(a.body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  return { url: 'http://127.0.0.1:' + server.address().port, seen };
}
async function world(t, daemon, extra = {}) {
  const cfg = { port: 0, daemon, bearer: 'synthetic-owner', owner: { name: 'QA person' }, lead: 'lead@qa', customer: 'owner@qa', writes: true, origins: [], roots: {}, apps: [], ...extra };
  const h = await createHost(cfg); const server = http.createServer(h); await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  cfg.port = server.address().port; const origin = 'http://127.0.0.1:' + cfg.port;   // the host answers only at its own address
  return { get: (p) => fetch(origin + p), post: (p, body, headers = { Origin: origin }) => fetch(origin + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }) };
}
const SHIPPED = [{ id: 'files', name: 'Files', on: true }, { id: 'observatory', name: 'Observatory', on: false }];

test('the apps this Studio ships carry each app\'s own one line from Core (its manifest\'s summary), as text, bounded', async (t) => {
  // Core's answer, as studio-enable-app.ts shippedStudioApps writes it: a summary only where the manifest has one.
  const apps = [{ id: 'herdr', name: 'Herdr', on: false, summary: "Every agent's terminal on one screen." }, { id: 'notes', name: 'Notes', on: false },
    { id: 'observatory', name: 'Observatory', on: false, summary: 'x'.repeat(400) }, { id: 'odd', name: 'Odd', on: false, summary: 7 }];
  const c = await core(t, { '/api/studio/apps/shipped': { status: 200, body: { apps } } });
  const w = await world(t, c.url);
  const got = (await (await w.get('/api/studio/apps/shipped')).json()).apps;
  // 'herdr' is never offered (main's rule); the others carry their summary.
  assert.deepEqual(got.map((a) => [a.id, a.summary ?? null]), [['notes', null], ['observatory', 'x'.repeat(200)], ['odd', null]]);
});

test('the apps this Studio ships: Core\'s list, read with the owner\'s token', async (t) => {
  const c = await core(t, { '/api/studio/apps/shipped': { status: 200, body: { apps: SHIPPED } } });
  const w = await world(t, c.url);
  const r = await w.get('/api/studio/apps/shipped');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { apps: SHIPPED });
  assert.deepEqual(c.seen, [{ method: 'GET', path: '/api/studio/apps/shipped', authorization: 'Bearer synthetic-owner', body: null }]);
});

test('the bundled multi-pane view shipped as \'herdr\' is never offered to turn on: it isn\'t Herdr, and a later Apps release folds it into Terminal', async (t) => {
  const c = await core(t, { '/api/studio/apps/shipped': { status: 200, body: { apps: [...SHIPPED, { id: 'herdr', name: 'Herdr', on: false }] } } });
  const w = await world(t, c.url);
  assert.deepEqual(await (await w.get('/api/studio/apps/shipped')).json(), { apps: SHIPPED });
});

test('a Studio with no installed release, or a Core that can\'t be read: no list, and why', async (t) => {
  const c = await core(t, { '/api/studio/apps/shipped': { status: 409, body: { error: 'no_studio_release', message: 'This Studio has no installed release, so it ships no apps to turn on.' } } });
  const w = await world(t, c.url);
  const r = await w.get('/api/studio/apps/shipped');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { apps: [], why: 'This Studio has no installed release, so it ships no apps to turn on.' });
  const down = await world(t, 'http://127.0.0.1:1');
  const d = await (await down.get('/api/studio/apps/shipped')).json();
  assert.deepEqual(d.apps, []); assert.ok(d.why);
});

test('Turn on: exactly { id, wait: false } to Core\'s enable route with the owner\'s token (this host restarts with the Studio), and Core\'s answer back', async (t) => {
  const report = { id: 'observatory', name: 'Observatory', state: 'restarting' };
  const c = await core(t, { '/api/studio/apps/enable': { status: 202, body: report } });
  const w = await world(t, c.url);
  const r = await w.post('/api/studio/apps/turn-on', { id: 'observatory' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), report);
  assert.deepEqual(c.seen, [{ method: 'POST', path: '/api/studio/apps/enable', authorization: 'Bearer synthetic-owner', body: { id: 'observatory', wait: false } }]);
});

test('Turn on refuses anything but one plain id, and a write from another page; Core is never asked', async (t) => {
  const c = await core(t, { '/api/studio/apps/enable': { status: 200, body: { id: 'x', name: 'X', state: 'active' } } });
  const w = await world(t, c.url);
  for (const body of [{}, { id: '' }, { id: '../observatory' }, { id: 'observatory/x' }, { id: 7 }, { id: 'observatory', extra: true }]) {
    const r = await w.post('/api/studio/apps/turn-on', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal((await r.json()).ok, false);
  }
  assert.equal((await w.post('/api/studio/apps/turn-on', { id: 'observatory' }, { Origin: 'https://elsewhere.example' })).status, 403);
  assert.deepEqual(c.seen, []);
});

test('Turn on: Core\'s refusal or failure in its own words; Core unreachable says so', async (t) => {
  const words = "This Studio doesn't ship an app called board. It ships: files, observatory.";
  const c = await core(t, { '/api/studio/apps/enable': { status: 404, body: { error: 'app_not_shipped', message: words } } });
  const w = await world(t, c.url);
  const r = await w.post('/api/studio/apps/turn-on', { id: 'board' });
  assert.equal(r.status, 404);
  assert.deepEqual(await r.json(), { ok: false, why: words });
  // No answer from Core: it may have taken the ask before the answer was lost, so the outcome is unknown (the page then checks Apps), not "nothing".
  const down = await world(t, 'http://127.0.0.1:1');
  const d = await down.post('/api/studio/apps/turn-on', { id: 'observatory' });
  assert.equal(d.status, 200);
  assert.deepEqual(await d.json(), { id: 'observatory', state: 'unknown' });
});

test('a Studio that doesn\'t make changes refuses Turn on with its own words, and Core is never asked; the list stays readable', async (t) => {
  const c = await core(t, { '/api/studio/apps/enable': { status: 202, body: { id: 'observatory', name: 'Observatory', state: 'restarting' } },
    '/api/studio/apps/shipped': { status: 200, body: { apps: SHIPPED } } });
  const w = await world(t, c.url, { writes: false });
  const r = await w.post('/api/studio/apps/turn-on', { id: 'observatory' });
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), { ok: false, why: "This Studio doesn't make changes." });
  assert.deepEqual(c.seen, []);
  assert.deepEqual(await (await w.get('/api/studio/apps/shipped')).json(), { apps: SHIPPED });
});
