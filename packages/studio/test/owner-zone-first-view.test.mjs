import test from 'node:test';
import assert from 'node:assert/strict';
import { reportOwnerZone, OWNER_ZONE_KEY } from '../web/shell/owner-zone.mjs';
const memory = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('a successful first report supplies the zone in force, including one another browser kept first', async () => {
  const seen = [], storage = memory();
  assert.equal(await reportOwnerZone({ ownerZoneKnown: false }, { storage, zone: () => 'Pacific/Pago_Pago', post: async () => ({ ok: true, recorded: false, timeZone: 'Europe/Paris' }), onZone: z => seen.push(z) }), true);
  assert.deepEqual(seen, ['Europe/Paris']);
  assert.equal(storage.getItem(OWNER_ZONE_KEY), '1');
});

test('a slow first report releases the page within its wait and supplies a later confirmed zone', async t => {
  let release, settled = false; const seen = [], storage = memory(), held = new Promise(r => { release = r; });
  t.after(() => release({ ok: true, timeZone: 'Pacific/Pago_Pago' }));
  const work = reportOwnerZone({ ownerZoneKnown: false }, { storage, zone: () => 'Pacific/Pago_Pago', post: () => held, onZone: z => seen.push(z), waitMs: 5 }).then(() => { settled = true; });
  await sleep(40);
  assert.equal(settled, true, 'the first view can open while a slow write finishes');
  assert.deepEqual(seen, []);
  assert.equal(storage.getItem(OWNER_ZONE_KEY), null, 'an unconfirmed write is not remembered as success');
  release({ ok: true, timeZone: 'Pacific/Pago_Pago' }); await work; await sleep(0);
  assert.deepEqual(seen, ['Pacific/Pago_Pago']);
  assert.equal(storage.getItem(OWNER_ZONE_KEY), '1');
});

for (const failure of ['throw', 'answer']) test(`a failed ${failure} report can be retried on a later page visit`, async () => {
  const storage = memory(); let calls = 0;
  const post = async () => { if (++calls === 1) { if (failure === 'throw') throw Error('offline'); return { ok: false }; } return { ok: true, timeZone: 'Pacific/Pago_Pago' }; };
  const io = { storage, zone: () => 'Pacific/Pago_Pago', post };
  await reportOwnerZone({ ownerZoneKnown: false }, io);
  assert.equal(storage.getItem(OWNER_ZONE_KEY), null);
  assert.equal(await reportOwnerZone({ ownerZoneKnown: false }, io), true);
  assert.equal(calls, 2);
  assert.equal(storage.getItem(OWNER_ZONE_KEY), '1');
});
