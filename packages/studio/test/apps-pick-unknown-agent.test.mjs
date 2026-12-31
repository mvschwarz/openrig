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
});
