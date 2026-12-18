// A Work row in a workflow says where it is in THAT workflow, from Core's own record: the row's own tags checked against Core's frontier, k of N only where the graph is one simple chain, nothing on
// an ended or unlinked row. Bounded like closersFor. Invented daemon.
import test, { beforeEach } from 'node:test'; import assert from 'node:assert/strict';
import { stepsFor, graphOf, chainOf, readableStep, _resetWfStep } from '../server/places/lib/wfstep.mjs';
import { stepWords } from '../web/places/work/step.mjs';

beforeEach(() => _resetWfStep());
const chainSpec = { steps: [{ id: 'build' }, { id: 'qa-pass', depends_on: ['build'] }, { id: 'review', depends_on: ['qa-pass'] }, { id: 'ship', depends_on: ['review'] }] };
const forkSpec = { steps: [{ id: 'plan' }, { id: 'web-build', depends_on: ['plan'] }, { id: 'api-build', depends_on: ['plan'] }] };
const inst = (id, spec, x = {}) => ({ instanceId: id, workflowName: 'w', workflowVersion: '1', startedSpec: spec ? { spec } : null, currentFrontier: [], frontierPackets: [], ...x });
function core(instances, { reviews = {}, specs404 = false } = {}) {
  const reads = [];
  const d = async (p) => {
    reads.push(p);
    const m = p.match(/^\/api\/workflow\/([^/?]+)$/);
    if (p === '/api/workflow/specs') return specs404 ? { status: 404, body: null } : { status: 200, body: [] };
    if (m) { const i = instances[decodeURIComponent(m[1])]; return i ? { status: 200, body: i } : { status: 404, body: { error: 'not_found' } }; }
    const r = p.match(/^\/api\/specs\/library\/([^/]+)\/review$/);
    if (r) { const v = reviews[decodeURIComponent(r[1])]; return v ? { status: 200, body: v } : { status: 404, body: null }; }
    return { status: 404, body: null };
  };
  d.reads = reads; return d;
}
const row = (id, inst, x = {}) => ({ qitemId: id, state: 'in-progress', tsUpdated: '2026-11-23T05:00:00Z', tags: [`instance:${inst}`], ...x });

test('words: readable step ids; "Step k of N · <step>" on a chain, "In <step>" otherwise, nothing without a step', () => {
  assert.deepEqual(['qa-pass', 'web-build', 'review_plan', 'r1-review'].map(readableStep), ['QA pass', 'Web build', 'Review plan', 'R1 review']);
  assert.equal(stepWords({ label: 'QA pass', k: 2, n: 4 }), 'Step 2 of 4 · QA pass');
  assert.equal(stepWords({ label: 'QA pass' }), 'In QA pass');
  assert.equal(stepWords({ label: 'Web build' }), 'In web build');
  assert.equal(stepWords({ label: 'X', k: 5, n: 4 }), 'In x', 'an impossible position is never shown');
  assert.equal(stepWords(null), '');
});

test('the chain rule: one simple chain is numbered; a fork, a branch on an exit, a cycle or role-only routing is not', () => {
  assert.deepEqual(chainOf(graphOf(chainSpec)), ['build', 'qa-pass', 'review', 'ship']);
  assert.equal(chainOf(graphOf(forkSpec)), null);
  assert.equal(chainOf(graphOf({ steps: [{ id: 'a', next_hop: { on: { handoff: 'b', failed: 'c' } } }, { id: 'b' }, { id: 'c' }] })), null, 'branch on an exit');
  assert.equal(chainOf(graphOf({ steps: [{ id: 'a', depends_on: ['b'] }, { id: 'b', depends_on: ['a'] }] })), null, 'cycle');
  assert.equal(chainOf(graphOf({ steps: [{ id: 'a', next_hop: { suggested_roles: ['qa'] } }, { id: 'b', actor_role: 'qa' }] })), null, 'role-only routing: not numbered');
  assert.equal(chainOf(graphOf({ steps: [{ id: 'a' }, { id: 'b' }] })), null, 'declaration order is never execution order');
  const rv = { steps: [{ stepId: 'a' }, { stepId: 'b' }], edges: [{ fromStepId: 'a', toStepId: 'b', routingType: 'branch', branchOn: 'handoff' }] };
  assert.deepEqual(chainOf(graphOf(rv)), ['a', 'b'], 'the review\'s edges come from authored routing');
});

test('row rules: own step tag; Core\'s frontier packet; the single current frontier only; a disagreeing tag or an unlinked row stays unmarked; an ended row shows nothing', async () => {
  const I = 'wf1', J = 'wf2';
  const d = core({
    [I]: inst(I, chainSpec, { frontierPackets: [{ packetId: 'q-packet', stepId: 'review' }, { packetId: 'q-conflict', stepId: 'review' }], currentFrontier: ['q-packet', 'q-conflict'], currentStepId: 'review' }),
    [J]: inst(J, forkSpec, { currentFrontier: ['q-serial'], currentStepId: 'web-build' }),
  });
  const rows = [row('q-tag', I, { tags: [`instance:${I}`, 'step:qa-pass'] }), row('q-packet', I), row('q-conflict', I, { tags: [`instance:${I}`, 'step:build'] }),
    row('q-serial', J), row('q-other', J), row('q-ended', I, { state: 'done', tags: [`instance:${I}`, 'step:ship'] }), { qitemId: 'q-none', state: 'pending', tags: [] }];
  const items = rows.map((r) => ({ id: r.qitemId }));
  await stepsFor(d, items, rows, { daemonId: 'c1' });
  const by = Object.fromEntries(items.map((i) => [i.id, i.step ? stepWords(i.step) : null]));
  assert.deepEqual(by, { 'q-tag': 'Step 2 of 4 · QA pass', 'q-packet': 'Step 3 of 4 · Review', 'q-conflict': null, 'q-serial': 'In web build', 'q-other': null, 'q-ended': null, 'q-none': null });
});

test('bounded like closersFor: a read per instance (shared), a cap, rows already known cost nothing past it; a Core without workflow routes is remembered', async () => {
  const many = Object.fromEntries(Array.from({ length: 5 }, (_, n) => [`w${n}`, inst(`w${n}`, chainSpec, { currentFrontier: [`r${n}`], currentStepId: 'build' })]));
  const d = core(many);
  const rows = Object.keys(many).map((k, n) => row(`r${n}`, k)), items = rows.map((r) => ({ id: r.qitemId }));
  await stepsFor(d, items, rows, { daemonId: 'c2' }, { max: 2 });
  assert.equal(items.filter((i) => i.step).length, 2, 'the cap');
  assert.equal(d.reads.filter((p) => p.startsWith('/api/workflow/w')).length, 2);
  const again = rows.map((r) => ({ id: r.qitemId }));
  await stepsFor(d, again, rows, { daemonId: 'c2' }, { max: 0 });
  assert.equal(again.filter((i) => i.step).length, 2, 'known rows past a zero cap, at no cost');
  // An older Core: the instance read 404s and so does the specs route; no further reads for a while.
  const old = core({}, { specs404: true });
  await stepsFor(old, [{ id: 'x' }], [row('x', 'gone')], { daemonId: 'old' });
  const n = old.reads.length;
  await stepsFor(old, [{ id: 'y' }], [row('y', 'gone2')], { daemonId: 'old' });
  assert.equal(old.reads.length, n, 'remembered: not asked again');
  // A Core WITH workflow routes whose instance is gone: not remembered as old.
  const gone = core({});
  await stepsFor(gone, [{ id: 'x' }], [row('x', 'gone')], { daemonId: 'new' });
  const m = gone.reads.length;
  await stepsFor(gone, [{ id: 'y' }], [row('y', 'gone2')], { daemonId: 'new' });
  assert.ok(gone.reads.length > m);
});

test('the list never waits past the budget', async () => {
  const slow = async (p) => { await new Promise((r) => setTimeout(r, 300)); return p.startsWith('/api/workflow/') ? { status: 200, body: inst('s', chainSpec, { currentFrontier: ['r'], currentStepId: 'build' }) } : { status: 404 }; };
  const t0 = Date.now();
  await stepsFor(slow, [{ id: 'r' }], [row('r', 's')], { daemonId: 'slow' }, { budgetMs: 50 });
  assert.ok(Date.now() - t0 < 250, `took ${Date.now() - t0} ms`);
});
