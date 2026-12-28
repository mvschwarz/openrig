// A press that didn't go through can be pressed again, in the browser: "Fewer like this" and an update's "Undo it" fail once, say why,
// and their button works again (lit keeps the same element, so a button left disabled stayed dead). Invented cards.
import needs from '/web/places/needs/index.mjs';
const now = new Date().toISOString();
const card = (id, extra = {}) => ({ id, title: `QA ${id}`, body: 'QA fixture only', createdAt: now, updatedAt: now, open: true, layer: 'current', revision: 'r1',
  assignee: { kind: 'you' }, from: { kind: 'agent', name: 'builder', address: 'builder@harbor', rig: 'harbor' }, ask: { intent: 'decision', questions: [] }, ...extra });
const ASK = 'qitem-20261227000000-aaaaaaaaaaaaaaaa', UPDATE = 'qitem-20261227000001-bbbbbbbbbbbbbbbb';
const rows = [card(ASK), card(UPDATE, { notesChange: { person: 'qa', revision: 'def456' }, ask: { intent: 'update', questions: [] } })];
const wait = (ms = 40) => new Promise(r => setTimeout(r, ms)), $ = s => document.querySelector(s), text = el => el?.textContent.replace(/\s+/g, ' ').trim() ?? '';
window.harness = { run: async () => {
  const result = [], check = (name, ok, detail = '') => result.push({ name, ok: !!ok, detail: String(detail) });
  const old = location.href, posts = [];
  let fail = true;
  const ctx = { workspace: 'QA teach', lead: null, has: () => false, href: t => '/needs' + needs.href(t.needs ?? {}), go() {}, badge() {}, refreshSidebar: async () => {}, store: { get: () => null, set() {} },
    api: async (path, init) => {
      if (init?.method === 'POST' && /\/feedback$|\/notes\/undo$/.test(path)) { posts.push(path); await wait(20); return fail ? { ok: false, why: 'QA: not recorded just now.' } : { ok: true }; }
      return path.includes('layer=decided') ? { known: true, items: [] } : path === '/api/studio/agents' ? { agents: [] }
        : { known: true, viewKey: 'qa', canWrite: true, canAnswer: true, layersKnown: true, items: structuredClone(rows), workstreams: [], counts: { current: 2 }, none: 0 };
    } };
  let ctrl;
  try {
    for (const [id, sel, done, what] of [[ASK, '[data-signal="fewer"]', /Noted/, 'Fewer like this'], [UPDATE, '[data-notes-undo]', /Undone|undone/, 'Undo it']]) {
      fail = true; posts.length = 0;
      ctrl?.abort(); ctrl = new AbortController();
      $('#main').replaceWith(Object.assign(document.createElement('div'), { id: 'main' }));   // each case its own page, as a navigation gives
      await needs.main($('#main'), { layer: 'current', stream: 'all', open: id }, ctx, ctrl.signal); await wait(80);
      const b = $(sel);
      check(`${what}: shown on the open card`, !!b, text($('#main')).slice(0, 200));
      if (!b) continue;
      b.click(); await wait(120);
      const again = $(sel), row = again?.closest('p');
      check(`${what}: a failure says why`, /QA: not recorded just now\./.test(text(row)), text(row));
      check(`${what}: and its button works again`, !!again && !again.disabled, again ? `disabled=${again.disabled}` : 'no button');
      check(`${what}: the same button, kept by lit`, again === b, 'a new element: this case no longer proves the re-enable');
      fail = false; again?.click(); await wait(120);
      check(`${what}: pressed again, it goes`, posts.length === 2 && done.test(text($('#main'))) && !$(sel), `posts=${posts.join(',')} ${text($(sel)?.closest('p'))}`);
    }
  } finally { ctrl?.abort(); history.replaceState(null, '', old); }
  return result;
} };
