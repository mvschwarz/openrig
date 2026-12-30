// Trust over time: per day, the decisions that reached the person
// (their answers, from Core's answer audit, paged and bounded) on a chart from zero; work shipped is said not counted until its source is
// settled. Home mounts it after its first draw and draws nothing where the route isn't there. Invented daemon and page context.
import test from 'node:test'; import assert from 'node:assert/strict';
import { handle as trust, answersPerDay, _resetTrust, perDayCached } from '../server/places/trust.mjs';
import { loadConfig, createHost } from '../server/host.mjs';
import http from 'node:http';
import { drawTrust } from '../web/places/work/trust.mjs';
import { _closeStores, _resetAgents } from '../server/places/lib/context.mjs';
import { fakeEl } from './browser/tpl-string.mjs';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const day = (offset) => new Date(Date.now() - offset * 86_400_000).toISOString();
function audit(rows, { page } = {}) {
  const asked = [];
  const d = async (p) => {
    const u = new URL(p, 'http://d');
    if (u.pathname !== '/api/mission-control/audit') return { status: 404, body: null };
    asked.push(u.searchParams);
    const before = u.searchParams.get('before_id'), lim = Number(u.searchParams.get('limit'));
    const start = before ? rows.findIndex((r) => r.actionId === before) + 1 : 0;
    const slice = rows.slice(start, start + (page ?? lim));
    const more = start + slice.length < rows.length;
    return { status: 200, body: { rows: slice, hasMore: more, nextBeforeId: more ? slice.at(-1).actionId : null } };
  };
  d.asked = asked; return d;
}
const ans = (i, offset, actor = 'maya@external') => ({ actionId: `a${i}`, actionVerb: 'answer', actorSession: actor, actedAt: day(offset) });

test('answers per day: only this person\'s answers, every page read, and a cut-short read is said (partial)', async () => {
  const rows = [ans(1, 0), ans(2, 0), ans(3, 2), ans(4, 2, 'sam@external'), ans(5, 5)];
  const d = audit(rows, { page: 2 });
  const r = await answersPerDay(d, 'maya@external', day(10), { page: 2, pages: 10 });
  assert.equal(r.known, true); assert.equal(r.partial, false);
  assert.deepEqual([...r.days.values()].reduce((a, b) => a + b, 0), 4, 'sam\'s answer is not maya\'s');
  assert.equal(d.asked[0].get('action_verb'), 'answer'); assert.equal(d.asked[0].get('actor_session'), 'maya@external');
  const cut = await answersPerDay(audit(rows, { page: 2 }), 'maya@external', day(10), { page: 2, pages: 1 });
  assert.equal(cut.partial, true);
  assert.equal((await answersPerDay(async () => ({ status: 500, body: null }), 'maya@external', day(10))).known, false);
});

test('the route: one row per day (zeros included) for the chosen person; shipped is honestly not counted yet', async () => {
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-'));
  try {
    const d = audit([ans(1, 0), ans(2, 0), ans(3, 3)]);
    let body; await trust({ method: 'GET', url: 'http://x/api/places/trust/days?days=7' }, {}, { path: 'days', viewer: { owner: true, entityId: 'maya' }, daemon: d,
      cfg: { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, 'data'), daemonId: 'd-trust', roots: { work: x } }, json: (_r, _s, b) => { body = b; return true; } });
    assert.equal(body.known, true);
    assert.equal(body.decisions.perDay.length, 7);
    assert.equal(body.decisions.perDay.at(-1).n, 2, 'today');
    assert.equal(body.decisions.perDay.reduce((a, p) => a + p.n, 0), 3);
    assert.equal(body.shipped.known, false);
  } finally { _closeStores(); _resetAgents(); fs.rmSync(x, { recursive: true, force: true }); }
});

test('Home\'s section: drawn from the route; a 404 (a Studio without it) draws nothing; an unknown series says why', async () => {
  const drawWith = async (answer) => { const e = fakeEl({ innerHTML: '' }); await drawTrust(e, { api: async () => answer }, new AbortController().signal); return e.innerHTML; };
  const ok = await drawWith({ known: true, decisions: { known: true, partial: false, perDay: [{ day: '2026-11-21', n: 2 }, { day: '2026-11-22', n: 0 }] }, shipped: { known: false, why: "Work shipped per day isn't counted yet." } });
  assert.match(ok, /How much reaches you/); assert.match(ok, /As your agents learn, this should fall\./); assert.match(ok, /Decisions that reached you/); assert.match(ok, /2 in the last 2 days/);
  assert.match(ok, /Nov 21: 2 decisions/); assert.doesNotMatch(ok, /Work shipped/, 'only what exists is shown');
  assert.match(ok, /class="ttick"[^>]*>0</, 'the axis starts at zero'); assert.match(ok, /class="ttick"[^>]*>2</, 'and names the most in a day');
  assert.match(ok, /As a table/); assert.doesNotMatch(ok, /legend/i, 'one series per chart: its title names it, no legend');
  const eight = Array.from({ length: 56 }, (_, i) => ({ day: new Date(Date.UTC(2026, 8, 29) + i * 86_400_000).toISOString().slice(0, 10), n: 5 }));
  assert.match(await drawWith({ known: true, decisions: { known: true, partial: false, perDay: eight }, shipped: { known: false } }), /280 in the last 8 weeks/, 'weeks once past 28 days');
  assert.equal((await drawWith({ ok: false, status: 404 })).replace(/<!--[^>]*-->/g, '').trim(), '');
  assert.match(await drawWith({ known: true, decisions: { known: false, why: "The decisions that reached you couldn't be read." }, shipped: { known: false } }), /couldn't be read/);
});

test('light on the daemon: past days are counted once; a second open within minutes reads nothing', async () => {
  _resetTrust();
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-c-'));
  try {
    const d = audit([ans(1, 0), ans(2, 3)]);
    const get = async () => { let body; await trust({ method: 'GET', url: 'http://x/api/places/trust/days?days=7' }, {}, { path: 'days', viewer: { owner: true, entityId: 'maya' }, daemon: d,
      cfg: { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, 'data'), daemonId: 'd-trust-cache', roots: { work: x } }, json: (_r, _s, b) => { body = b; return true; } }); return body; };
    const first = await get(), n1 = d.asked.length;
    const again = await get();
    assert.equal(d.asked.length, n1, 'served from what was counted, no audit read');
    assert.deepEqual(again.decisions.perDay, first.decisions.perDay);
    assert.equal(again.decisions.perDay.reduce((a, p) => a + p.n, 0), 2);
  } finally { _closeStores(); _resetAgents(); _resetTrust(); fs.rmSync(x, { recursive: true, force: true }); }
});

// When the day turns, the day that was "today" is counted again in full (from its start), so answers made after the
// last Home open that day still count; a day with no Home open at all is read too. Before: yesterday stayed at its last-read count, for good.
test('light on the daemon: a day change counts the whole of the last day and any skipped day', async () => {
  _resetTrust();
  const rows = [];
  const at = (iso) => rows.unshift({ actionId: `a${rows.length + 1}`, actionVerb: 'answer', actorSession: 'maya@external', actedAt: iso });   // newest first, as Core pages
  const d = async (p) => { const u = new URL(p, 'http://d'); const since = u.searchParams.get('since');
    return { status: 200, body: { rows: rows.filter((r) => !since || r.actedAt >= since), hasMore: false, nextBeforeId: null } }; };
  const get = (today, t) => perDayCached(d, 'k', 'maya@external', '2026-11-01T00:00:00.000Z', today, { now: () => t });
  at('2026-11-21T10:00:00.000Z'); at('2026-11-22T09:00:00.000Z');
  let r = await get('2026-11-22', 0);
  assert.equal(r.days.get('2026-11-22'), 1);
  at('2026-11-22T20:00:00.000Z'); at('2026-11-22T21:00:00.000Z'); at('2026-11-22T22:00:00.000Z');   // after the last open that day
  at('2026-11-23T08:00:00.000Z');
  r = await get('2026-11-23', 86_400_000);
  assert.deepEqual([r.days.get('2026-11-21'), r.days.get('2026-11-22'), r.days.get('2026-11-23')], [1, 4, 1], 'yesterday counted whole');
  at('2026-11-24T12:00:00.000Z'); at('2026-11-24T13:00:00.000Z'); at('2026-11-25T07:00:00.000Z');   // no Home open on the 24th
  r = await get('2026-11-25', 3 * 86_400_000);
  assert.deepEqual([r.days.get('2026-11-22'), r.days.get('2026-11-23'), r.days.get('2026-11-24'), r.days.get('2026-11-25')], [4, 1, 2, 1], 'a skipped day is read');
  _resetTrust();
});

// Shipped is counted for the last SHIPPED_DAYS days only. The route asks it for those days only, so its
// series is that week and its partial means only a busy daemon's unread rows, never "outside the counted week" (which printed "At least …"
// and 49 empty bars on every Studio).
test('the route: shipped is the counted week only, and not partial just for being bounded', async () => {
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-'));
  try {
    const a = audit([ans(1, 0)]);
    const d = async (p) => (p.startsWith('/api/queue/list') ? { status: 200, body: [] } : p === '/api/rigs' ? { status: 200, body: [] } : a(p));   // Work shipped reads the agent seats
    let body; await trust({ method: 'GET', url: 'http://x/api/places/trust/days?days=56' }, {}, { path: 'days', viewer: { owner: true, entityId: 'maya' }, daemon: d,
      cfg: { daemon: `http://f-${path.basename(x)}-sh`, dataDir: path.join(x, 'data'), daemonId: 'd-trust-sh', roots: { work: x }, shipped: true }, json: (_r, _s, b) => { body = b; return true; } });
    assert.equal(body.decisions.perDay.length, 56);
    assert.equal(body.shipped.known, true, JSON.stringify(body.shipped));
    assert.equal(body.shipped.perDay.length, 7, 'the counted week');
    assert.equal(body.shipped.perDay.at(-1).day, body.to);
    assert.equal(body.shipped.partial, false);
  } finally { _closeStores(); _resetAgents(); fs.rmSync(x, { recursive: true, force: true }); }
});

test('Home\'s chart: a partial shipped count says so', async () => {
  const drawWith = async (answer) => { const e = fakeEl({ innerHTML: '' }); await drawTrust(e, { api: async () => answer }, new AbortController().signal); return e.innerHTML; };
  const days = [{ day: '2026-11-22', n: 1 }, { day: '2026-11-23', n: 2 }];
  const whole = await drawWith({ known: true, decisions: { known: true, partial: false, perDay: days }, shipped: { known: true, partial: false, perDay: days } });
  assert.match(whole, /Work shipped/); assert.doesNotMatch(whole, /couldn't be counted/);
  const part = await drawWith({ known: true, decisions: { known: true, partial: false, perDay: days }, shipped: { known: true, partial: true, perDay: days } });
  assert.match(part, /Some couldn't be counted\./);
});

// Shipped is held until a Studio's config says shipped: true; by default no done row is read.
test('the route: shipped is off by default, and then reads nothing', async () => {
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-'));
  try {
    const a = audit([ans(1, 0)]); const seen = [];
    const d = async (p) => { seen.push(p); return p.startsWith('/api/queue') ? { status: 200, body: [] } : a(p); };
    let body; await trust({ method: 'GET', url: 'http://x/api/places/trust/days?days=7' }, {}, { path: 'days', viewer: { owner: true, entityId: 'maya' }, daemon: d,
      cfg: { daemon: `http://f-${path.basename(x)}-off`, dataDir: path.join(x, 'data'), daemonId: 'd-trust-off', roots: { work: x } }, json: (_r, _s, b) => { body = b; return true; } });
    assert.equal(body.shipped.known, false);
    assert.equal(seen.filter((p) => p.startsWith('/api/queue')).length, 0, 'no done rows read');
  } finally { _closeStores(); _resetAgents(); fs.rmSync(x, { recursive: true, force: true }); }
});

// With nothing in the window, no empty axis: the heading, its line, and "Nothing has reached you in …".
test('Home\'s chart: nothing reached you, so no chart, one line', async () => {
  const drawWith = async (answer) => { const e = fakeEl({ innerHTML: '' }); await drawTrust(e, { api: async () => answer }, new AbortController().signal); return e.innerHTML; };
  const zeros = Array.from({ length: 56 }, (_, i) => ({ day: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`, n: 0 }));
  const out = await drawWith({ known: true, decisions: { known: true, partial: false, perDay: zeros }, shipped: { known: false } });
  assert.match(out, /How much reaches you/); assert.match(out, /Nothing has reached you in the last 8 weeks\./); assert.doesNotMatch(out, /<svg/);
});

// Some Studios set "shipped": true in studio-ui.json and still read "isn't counted", because loadConfig
// didn't carry the field. So this goes through loadConfig from a real config file, as a Studio starts, not a hand-built cfg.
test('a studio-ui.json with "shipped": true reaches the count through loadConfig; without it, nothing is read', async () => {
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-cfg-'));
  try {
    const run = async (extra, tag) => {
      const file = path.join(x, `studio-ui-${tag}.json`);
      fs.writeFileSync(file, JSON.stringify({ daemon: `http://f-${path.basename(x)}-${tag}`, dataDir: path.join(x, `data-${tag}`), daemonId: `d-trust-cfg-${tag}`, roots: { work: x }, ...extra }));
      const cfg = loadConfig(file, { HOME: x }, { log: () => {} });
      const a = audit([ans(1, 0)]); const seen = [];
      const d = async (p) => { seen.push(p); return p.startsWith('/api/queue') ? { status: 200, body: [] } : p === '/api/rigs' ? { status: 200, body: [] } : a(p); };
      let body; await trust({ method: 'GET', url: 'http://x/api/places/trust/days?days=7' }, {}, { path: 'days', viewer: { owner: true, entityId: 'maya' }, daemon: d, cfg,
        json: (_r, _s, b) => { body = b; return true; } });
      return { cfg, body, queueReads: seen.filter((p) => p.startsWith('/api/queue')).length };
    };
    const on = await run({ shipped: true }, 'on');
    assert.equal(on.cfg.shipped, true);
    assert.equal(on.body.shipped.known, true, JSON.stringify(on.body.shipped));
    assert.ok(on.queueReads > 0, 'the done rows are read');
    for (const [extra, tag] of [[{}, 'absent'], [{ shipped: 'true' }, 'string'], [{ shipped: 1 }, 'one']]) {
      const off = await run(extra, tag);
      assert.equal(off.cfg.shipped, false, tag);
      assert.equal(off.body.shipped.known, false, tag); assert.equal(off.queueReads, 0, `${tag}: no done rows read`);
    }
  } finally { _closeStores(); _resetAgents(); _resetTrust(); fs.rmSync(x, { recursive: true, force: true }); }
});

// loadConfig carries shipped, but the host's place router hands each place a hand-picked cfg without it, so
// Home still said "isn't counted". The test above fed the loaded cfg straight to the handler. This one goes the whole way a Studio does:
// a real studio-ui.json, loadConfig, createHost, an HTTP server, and GET /api/places/trust/days.
test('through the host: a studio-ui.json with "shipped": true counts Work shipped on the trust route; without it, nothing is read', async (t) => {
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-host-'));
  t.after(() => { _closeStores(); _resetAgents(); _resetTrust(); fs.rmSync(x, { recursive: true, force: true }); });
  const run = async (extra, tag) => {
    const file = path.join(x, `studio-ui-${tag}.json`);
    fs.writeFileSync(file, JSON.stringify({ port: 0, daemon: 'http://daemon.invalid', owner: { name: 'Maya' }, person: 'maya', dataDir: path.join(x, `data-${tag}`),
      daemonId: `d-trust-host-${tag}`, roots: { work: x }, ...extra }));
    const cfg = loadConfig(file, { HOME: x }, { log: () => {} });
    const a = audit([ans(1, 0, 'maya')]); const queueReads = [];
    const handler = await createHost(cfg, {
      fetchImpl: async (u) => {
        const url = new URL(String(u));
        if (url.pathname === '/api/humans' || url.pathname.startsWith('/api/gateway/humans')) return new Response(JSON.stringify({ humans: [{ entityId: 'maya', displayName: 'Maya' }] }));
        if (url.pathname.startsWith('/api/queue')) { queueReads.push(url.pathname); return new Response('[]'); }
        if (url.pathname === '/api/rigs') return new Response('[]');   // Work shipped reads the agent seats
        const r = await a(url.pathname + url.search); return new Response(JSON.stringify(r.body), { status: r.status });
      },
      accessGate: null, places: { trust },
    });
    const server = http.createServer(handler); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    cfg.port = server.address().port;   // the host's own address, as a Studio listening on its configured port
    try {
      const res = await fetch(`http://127.0.0.1:${cfg.port}/api/places/trust/days?days=7`);
      return { status: res.status, body: await res.json(), queueReads: queueReads.length };
    } finally { server.close(); _resetTrust(); }
  };
  const on = await run({ shipped: true }, 'on');
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.shipped.known, true, JSON.stringify(on.body.shipped));
  assert.ok(on.queueReads > 0, 'the done rows are read');
  const off = await run({}, 'off');
  assert.equal(off.body.shipped.known, false); assert.equal(off.queueReads, 0, 'no done rows read');
});
