// Work's 'Sent to network agents' view (the network read is the network module's sent()).
// Source checks of the host route and the view's words; the module's own reads are tested in network-module.test.mjs.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import workPlace from '../web/places/work/index.mjs';import { fakeEl } from './browser/tpl-string.mjs';
const host = fs.readFileSync(new URL('../server/host.mjs', import.meta.url), 'utf8');
const work = fs.readFileSync(new URL('../web/places/work/index.mjs', import.meta.url), 'utf8');

test('the host route is read-only, for anyone admitted like its siblings, and answers 404 without a sent() read', () => {
  const i = host.indexOf('if (p === "/api/studio/network/sent" && req.method === "GET")');
  assert.ok(i > 0); assert.equal(host.indexOf('viewer.owner'), -1, 'no owner check anywhere on the host');
  assert.ok(i < host.indexOf('const nm = p.match(/^\\/api\\/studio\\/network'), 'beside the network routes');
  const block = host.slice(i, host.indexOf('const nm = p.match(', i));
  assert.match(block, /typeof net\.sent !== "function"\) return json\(res, 404/);
  assert.match(block, /await refreshOwnSeats\(viewer\);/);
  assert.doesNotMatch(block, /net\.send\(|readBody\(/, 'no write and no body read');
  for (const f of ['agentId', 'agentName', 'agentApp', 'summary', 'state', 'at', 'claimedAt', 'textUnavailable', 'textNotLoaded', 'answered', 'bounded']) assert.ok(block.includes(f), f);
  assert.doesNotMatch(block, /answer: |text: /, 'never a message body or answer text');
});

test("the view uses the designed words and the agent tab's own state words", () => {
  for (const w of ['["sent-network", "Sent to network agents"]', "You haven't sent anything to a network agent yet.",
    "Messages to network agents can't be loaded right now.", 'Check again', "Each row opens the message in that agent's conversation.",
    'Showing your most recent messages; older ones may not be listed.', 'No recent messages to network agents; older ones may not be listed.',
    '`Message to ${name}']) assert.ok(work.includes(w), w);
  // The count is what loaded, never '100+'; 'there are more' was never proven.
  assert.ok(!work.includes('"100+"')); assert.ok(!work.includes('there are more.'));
  assert.match(work, /import \{ workState, netName \} from "\.\.\/agents\/index\.mjs";/);
  assert.match(work, /ctx\.href\(\{ agent: "net:" \+ q\.agentId, tab: "conv", ref: q\.id \}\)/, "each row opens the agent's conversation");
  assert.match(work, /sent\.status === 404/, 'a Studio without network agents lists no such view');
});

// Exercise the actual page and sidebar with the module's served failure shape, then its retry callback.
function surface() {
  const listeners = new Map();
  return fakeEl({ innerHTML: '', listeners, querySelector(selector) {
    return selector === '#sent-again' && this.innerHTML.includes('id="sent-again"')
      ? { addEventListener: (event, handler) => listeners.set(event, handler) } : null;
  } });
}
test.beforeEach(() => { globalThis.document = { querySelector: () => ({}), createElement: () => ({}), head: { appendChild() {} } }; });
test.afterEach(() => { delete globalThis.document; });
test('a refused sent read stays unknown in page and count, then one retry refreshes both', async () => {
  let response = { sent: [], why: 'The network read failed.' }, reads = 0;
  const main = surface(), side = surface(), signal = new AbortController().signal;
  const ctx = { api: async (p) => p.endsWith('/tree')
    ? { ok: true, tree: { views: {}, projects: [], workstreams: [], agents: [] } }
    : p.endsWith('/projects') ? { ok: true, projects: [] }
    : p.startsWith('/api/places/decisions/') ? { ok: true, active: 0 }   // The Decisions count's own (light) read, not the sent read
    : p === '/api/studio/agents' ? { agents: [] }   // the sidebar's By agent marks (the roster), not the sent read
    : p === '/api/places/machines/' ? { machines: [] }   // every Work view asks whether other machines are paired (none here), not the sent read
    : p === '/api/places/needs/badge' ? { count: 0 }   // the Needs you row's own count, not the sent read
    : (reads++, response), href: () => '/fixture' };
  ctx.refreshSidebar = () => workPlace.sidebar(side, { view: 'sent-network' }, ctx, signal);
  await workPlace.main(main, { view: 'sent-network' }, ctx, signal);
  await ctx.refreshSidebar();
  assert.match(main.innerHTML, /Messages to network agents can&#39;t be loaded right now\.|Messages to network agents can't be loaded right now\./);
  assert.doesNotMatch(main.innerHTML, /haven&#39;t sent|haven't sent/);
  assert.match(side.innerHTML, /Sent to network agents<\/span><\/span><span class="or-tree-count"><\/span>/);
  assert.equal(reads, 1, 'the page and sidebar share the failed read');
  response = { sent: [{ id: 'opaque', agentId: null, agentName: 'Former colleague', state: 'done' }], bounded: true };
  await main.listeners.get('click')();
  assert.equal(reads, 2, 'one fresh read updates both consumers');
  assert.match(main.innerHTML, /Message to Former colleague/);
  assert.match(side.innerHTML, /Sent to network agents<\/span><\/span><span class="or-tree-count">1<\/span>/, 'the loaded count, not 100+');
  assert.match(main.innerHTML, /older ones may not be listed\./);
});
test('a full page with one sent message counts 1, and a full page with none never claims an empty history', async () => {
  for (const [sent, count, line] of [[[{ id: 'o1', agentId: 'a1', agentName: 'Sam', state: 'pending', summary: 'Hello' }], '1', /Showing your most recent messages; older ones may not be listed\./],
    [[], '0', /No recent messages to network agents; older ones may not be listed\./]]) {
    const main = surface(), side = surface(), signal = new AbortController().signal;
    const ctx = { api: async (p) => p.endsWith('/tree') ? { ok: true, tree: { views: {}, projects: [], workstreams: [], agents: [] } } : { sent, bounded: true }, href: () => '/fixture' };
    await workPlace.main(main, { view: 'sent-network' }, ctx, signal); await workPlace.sidebar(side, { view: 'sent-network' }, ctx, signal);
    assert.match(side.innerHTML, new RegExp(`Sent to network agents</span></span><span class="or-tree-count">${count}</span>`));
    assert.match(main.innerHTML, line); assert.doesNotMatch(main.innerHTML, /haven't sent|haven&#39;t sent/);
  }
});
test('the host keeps answered when the shared answer budget left its text empty (answerLength > 0)', () => {
  const i = host.indexOf('if (p === "/api/studio/network/sent" && req.method === "GET")'), block = host.slice(i, host.indexOf('const nm = p.match(', i));
  const m = /\.\.\.\((\(typeof x\.answer[^?]+)\? \{ answered: true \} : \{\}\)/.exec(block); assert.ok(m, 'the answered condition');
  const answered = new Function('x', `return !!(${m[1]});`);
  assert.equal(answered({ answer: '', answerLength: 65536, answerTruncated: true }), true, 'budget spent: still answered');
  assert.equal(answered({ answer: 'Yes' , answerLength: 3 }), true);
  assert.equal(answered({}), false); assert.equal(answered({ answer: '' }), false); assert.equal(answered({ answerLength: 0 }), false);
});
test('only a successful empty sent read shows the empty history and zero count', async () => {
  const main = surface(), side = surface(), signal = new AbortController().signal;
  const ctx = { api: async (p) => p.endsWith('/tree')
    ? { ok: true, tree: { views: {}, projects: [], workstreams: [], agents: [] } }
    : { sent: [] }, href: () => '/fixture' };
  await workPlace.main(main, { view: 'sent-network' }, ctx, signal);
  await workPlace.sidebar(side, { view: 'sent-network' }, ctx, signal);
  assert.match(main.innerHTML, /You haven't sent anything to a network agent yet\./);
  assert.doesNotMatch(main.innerHTML, /Check again/);
  assert.match(side.innerHTML, /Sent to network agents<\/span><\/span><span class="or-tree-count">0<\/span>/);
});
// A summary the module really cut ends at a word with '…'; an uncut one is shown as is.
test('a really cut summary is clipped at a word with an ellipsis, and only then', async () => {
  const { clipAtWord } = await import('../web/places/work/index.mjs');
  assert.equal(clipAtWord('Check whether the photos on one printe'), 'Check whether the photos on one…');
  assert.equal(clipAtWord('Averyveryverylongwordwithoutspaces'), 'Averyveryverylongwordwithoutspaces…', 'no word break: cut as is, still marked');
  assert.equal(clipAtWord('Ready to print, '), 'Ready to print…');
  assert.match(host, /\.\.\.\(x\.summaryTruncated === true \? \{ summaryTruncated: true \} : \{\}\)/, 'the host passes the flag through, strictly');
  for (const [summaryTruncated, want] of [[true, /Check whether the photos on one…/], [undefined, /Check whether the photos on one printe</]]) {
    const main = surface(), signal = new AbortController().signal;
    const ctx = { api: async (p) => p.endsWith('/tree') ? { ok: true, tree: { views: {}, projects: [], workstreams: [], agents: [] } }
      : { sent: [{ id: 'o1', agentId: 'a1', agentName: 'Sam', state: 'done', summary: 'Check whether the photos on one printe', ...(summaryTruncated ? { summaryTruncated } : {}) }] }, href: () => '/fixture' };
    await workPlace.main(main, { view: 'sent-network' }, ctx, signal);
    assert.match(main.innerHTML, want);
  }
});

// The line under the table says each row opens the message, so the whole row does.
test("a sent row opens its message from anywhere on the row (its link stays the keyboard path); one with no agent opens nothing", async () => {
  const main = surface(), signal = new AbortController().signal, went = [];
  main.addEventListener = (ev, h) => main.listeners.set(ev, h);   // the page's own listener on its element (fakeEl keeps none)
  const ctx = { api: async (p) => p === '/api/studio/agents' ? { agents: [] }
    : { sent: [{ id: 'qitem-20261206095133-0123456789abcdef', agentId: 'agentA', agentName: 'bench-answer', summary: 'Which database?', state: 'done', at: '2026-12-06T09:51:33Z' },
      { id: 'qitem-20261206095200-0000000000000014', agentId: null, agentName: 'Former colleague', summary: 'Old one', state: 'done' }] },
    href: (o) => `/a/${o.agent}/${o.tab}/${o.ref}`, go: (h) => went.push(h) };
  await workPlace.main(main, { view: 'sent-network' }, ctx, signal);
  assert.equal((main.innerHTML.match(/data-href="/g) ?? []).length, 1, 'only the row that has somewhere to go');
  assert.match(main.innerHTML, /<tr data-href="\/a\/net:agentA\/conv\/qitem-20261206095133-0123456789abcdef">/);
  const onClick = main.listeners.get('click');
  assert.equal(typeof onClick, 'function');
  const tr = { dataset: { href: '/a/net:agentA/conv/qitem-20261206095133-0123456789abcdef' } };
  onClick({ target: { closest: (sel) => (sel === 'tr[data-href]' ? tr : null) } });
  assert.deepEqual(went, ['/a/net:agentA/conv/qitem-20261206095133-0123456789abcdef'], 'a click on the row opens the message');
  onClick({ target: { closest: (sel) => (sel === 'a,button,summary' ? {} : null) } });
  assert.equal(went.length, 1, 'a click on the link itself is the link (no second open)');
});

test("a sent row to a network agent reads by its network name in the Agent column", async () => {
  const main = surface(), signal = new AbortController().signal;
  main.addEventListener = (ev, h) => main.listeners.set(ev, h);
  const ctx = { api: async (p) => p === '/api/studio/agents' ? { agents: [{ id: "workshop-lead@hosted", name: "workshop-lead" }] }
      : { sent: [{ id: 'qitem-20261206130000-0123456789abcdef', agentId: 'agentA', agentName: 'workshop-lead', summary: 'Which database?', state: 'done' },
        { id: 'qitem-20261206130100-0000000000000014', agentId: 'agentB', agentName: 'bench-answer', summary: 'Hi', state: 'done' }] },
    href: () => '/x', go: () => {} };
  await workPlace.main(main, { view: 'sent-network' }, ctx, signal);
  assert.match(main.innerHTML, /workshop-lead/); assert.match(main.innerHTML, /bench-answer/);
  assert.doesNotMatch(main.innerHTML, /workshop-lead · |bench-answer · /, "names as the network has them");
});

// The hub out of reach after a good read: this machine's own sent rows still
// show, under "Can't reach the network right now. Showing it as of <time>." at the top; never "can't be loaded" over a history that's here.
test('outage: a stale Sent shows its rows under the outage line at the top, and no why at the bottom', async () => {
  const main = surface(), side = surface(), signal = new AbortController().signal;
  const stale = { sent: [{ id: 'o1', agentId: 'a1', agentName: 'Sam', state: 'pending', summary: 'Summarize the invoices' }], stale: true, why: "The network isn't reachable right now.", asOf: '2026-12-06T07:30:00.000Z' };
  const ctx = { api: async (p) => p.endsWith('/tree') ? { ok: true, tree: { views: {}, projects: [], workstreams: [], agents: [] } } : p === '/api/studio/agents' ? { agents: [] } : stale, href: () => '/fixture' };
  await workPlace.main(main, { view: 'sent-network' }, ctx, signal);
  const h = main.innerHTML.replace(/&#39;/g, "'");
  assert.match(h, /Summarize the invoices/);
  assert.match(h, /data-net-outage>Can't reach the network right now\. Showing it as of [^<]+\.<\/p>/);
  assert.ok(h.indexOf('data-net-outage') < h.indexOf('Summarize the invoices'), 'at the top of the section');
  assert.doesNotMatch(h, /can't be loaded right now|isn't reachable right now/, 'nothing that says it is not here');
  // An empty stale read is a real empty local history.
  stale.sent = []; const empty = surface();
  await workPlace.main(empty, { view: 'sent-network' }, ctx, signal);
  assert.match(empty.innerHTML.replace(/&#39;/g, "'"), /You haven't sent anything to a network agent yet\./);
});

test('the open Sent view reads once on the shell network event and stops listening on leave', async () => {
  const doc = Object.assign(new EventTarget(), globalThis.document); globalThis.document = doc;
  const ac = new AbortController(), main = surface();
  let down = true, reads = 0, freshRead = false;
  // Every Work view asks whether other machines are paired (none here): that read isn't the sent read.
  const ctx = { api: async (p, o) => p === '/api/studio/agents' ? { agents: [] } : p === '/api/places/machines/' ? { machines: [] } : (reads++, freshRead ||= o?.fresh === true,
    { sent: [{ id: 'q1', agentId: 'a1', agentName: 'Sam', summary: 'Keep my request', state: 'pending' }],
      ...(down ? { stale: true, why: "The network isn't reachable right now.", asOf: '2026-12-06T07:30:00Z' } : {}) }), href: () => '/fixture' };
  try {
    await workPlace.main(main, { view: 'sent-network' }, ctx, ac.signal);
    await workPlace.main(main, { view: 'sent-network' }, ctx, ac.signal);
    down = false; doc.dispatchEvent(new Event('studio-network'));
    for (let i = 0; i < 20 && main.innerHTML.includes('data-net-outage'); i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(reads, 2, 'one initial read, one event read despite the redraw');
    assert.equal(freshRead, true, 'the event bypasses the prior cached answer');
    assert.doesNotMatch(main.innerHTML, /data-net-outage/);
    assert.match(main.innerHTML, /Keep my request/);
    ac.abort(); doc.dispatchEvent(new Event('studio-network'));
    await new Promise(r => setTimeout(r, 10));
    assert.equal(reads, 2, 'no read after leaving');
  } finally { ac.abort(); }
});
