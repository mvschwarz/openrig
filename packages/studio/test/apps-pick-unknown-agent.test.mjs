// The pick step through the real lit-html (vendored) in a DOM, for an app whose agent record couldn't be read. Its own file, because lit-html
// takes the document when it first loads. Skipped where no DOM library is installed.
import test from 'node:test';
import assert from 'node:assert/strict';
let JSDOM = null;
try { ({ JSDOM } = await import('jsdom')); } catch { /* no DOM library here */ }

test("an app whose agent isn't known just now can still have it cleared, with no one named, from an empty or a full roster", { skip: !JSDOM && 'no DOM library installed' }, async (t) => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/apps/sketch' });
  const keep = {}; for (const k of ['window', 'document', 'Node', 'HTMLElement', 'Element', 'DocumentFragment', 'Text', 'Comment']) keep[k] = globalThis[k];
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Node: dom.window.Node, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
    DocumentFragment: dom.window.DocumentFragment, Text: dom.window.Text, Comment: dom.window.Comment });
  t.after(() => { for (const [k, v] of Object.entries(keep)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });
  const { openPick } = await import('../web/places/apps/agent-pick.mjs');
  const settle = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };
  for (const agents of [[], [{ id: 'rosa@team', name: 'rosa', about: { runtime: 'claude-code' } }]]) {
    const posts = [], done = [];
    const ctx = { href: () => '/agents', api: async (u, o) => (o?.method === 'POST' ? (posts.push([u, o.body]), { ok: true, removedFrom: null }) : { agents }) };
    const slot = dom.window.document.createElement('div'); dom.window.document.body.append(slot);
    await openPick(slot, { id: 'sketch', name: 'Sketch', by: null, agentUnread: true, skills: true }, ctx, new dom.window.AbortController().signal, { done: (s, l) => done.push([s, l]) });
    await settle();
    const none = slot.querySelector('button[data-app-pick-none]');
    assert.ok(none, `No agent is offered (${agents.length} agents listed)`);
    assert.equal(none.querySelector('.ap-pick-kind'), null, 'its hint names no previous agent');
    assert.equal(slot.querySelector('[aria-current="true"]'), null, 'no listed agent is marked current');
    none.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await settle();
    assert.deepEqual(posts, [['/api/studio/apps/sketch/agent', { seat: null }]], 'it clears straight away');
    assert.deepEqual(done.map(([s]) => s), [null]);
    slot.remove();
  }

  // A roster that can't be read says so, and No agent is still there: clearing needs no roster.
  await t.test("a roster that can't be read still offers No agent", async () => {
    for (const roster of [async () => null, async () => { throw new Error('offline'); }]) {
      const posts = [], done = [];
      const ctx = { href: () => '/agents', api: async (u, o) => (o?.method === 'POST' ? (posts.push([u, o.body]), { ok: true, removedFrom: null }) : roster()) };
      const slot = dom.window.document.createElement('div'); dom.window.document.body.append(slot);
      await openPick(slot, { id: 'sketch', name: 'Sketch', by: null, agentUnread: true, skills: true }, ctx, new dom.window.AbortController().signal, { done: (s, l) => done.push([s, l]) });
      await settle();
      assert.match(slot.querySelector('[role="alert"]')?.textContent ?? '', /couldn't be read/);
      const none = slot.querySelector('button[data-app-pick-none]');
      assert.ok(none, 'No agent is offered');
      assert.equal(none.querySelector('.ap-pick-kind'), null, 'naming no one');
      none.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await settle();
      assert.deepEqual(posts, [['/api/studio/apps/sketch/agent', { seat: null }]]);
      assert.deepEqual(done.map(([s]) => s), [null]);
      slot.remove();
    }
    // An app with no agent and a roster that can't be read has nothing to clear.
    const slot = dom.window.document.createElement('div'); dom.window.document.body.append(slot);
    await openPick(slot, { id: 'sketch', name: 'Sketch', by: null, skills: true }, { href: () => '/agents', api: async () => null }, new dom.window.AbortController().signal, { done: () => {} });
    await settle();
    assert.equal(slot.querySelector('button[data-app-pick-none]'), null);
    slot.remove();
  });

  // A pick still on its way when the step closes, or when another step opens in its slot, draws nothing if it fails; one that succeeds
  // still says so.
  await t.test("a failed pick draws nothing into a closed step or a newer one", async () => {
    const agents = [{ id: 'rosa@team', name: 'rosa', about: { runtime: 'claude-code' } }, { id: 'kim@team', name: 'kim', about: { runtime: 'codex' } }];
    const step = async (slot, answers, done) => {
      const ctx = { href: () => '/agents', api: async (u, o) => (o?.method === 'POST' ? new Promise((r) => answers.push(r)) : { agents }) };
      await openPick(slot, { id: 'sketch', name: 'Sketch', by: 'rosa@team', skills: true }, ctx, new dom.window.AbortController().signal, { done: (s, l) => done.push([s, l]) });
      await settle();
    };
    const choose = async (slot, seat) => { slot.querySelector(`button[data-app-pick-seat="${seat}"]`).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); await settle(); };
    for (const ok of [false, true]) {
      const slot = dom.window.document.createElement('div'); dom.window.document.body.append(slot);
      const answers = [], done = [];
      await step(slot, answers, done);
      await choose(slot, 'kim@team');
      slot.querySelector('[data-app-pick-close]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      assert.equal(slot.querySelector('[data-app-pick]'), null, 'closed');
      answers[0](ok ? { ok: true, removedFrom: 'rosa@team' } : { ok: false, why: 'Core said no.' });
      await settle();
      assert.equal(slot.querySelector('[data-app-pick]'), null, ok ? 'a success closes it anyway' : 'a failure leaves it closed');
      assert.deepEqual(done.map(([s]) => s), ok ? ['kim@team'] : [], ok ? 'a success still reaches the page' : 'a failure changed nothing');
      slot.remove();
    }
    // A newer step in the same slot keeps its own content when the older one's pick fails.
    const slot = dom.window.document.createElement('div'); dom.window.document.body.append(slot);
    const first = [], later = [];
    await step(slot, first, []);
    await choose(slot, 'kim@team');
    await step(slot, later, []);
    first[0]({ ok: false, why: 'Core said no.' });
    await settle();
    assert.equal(slot.querySelector('[data-app-pick-failed]'), null, "the older step's failure isn't drawn over the newer one");
    assert.ok(slot.querySelector('button[data-app-pick-seat="kim@team"]'), 'the newer step is as it was');
    slot.remove();
  });
});
