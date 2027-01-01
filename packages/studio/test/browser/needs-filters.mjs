// Controlled source shapes, beside a check at full scale: live sessions, a remote machine and a network client, without models.
import needs from '/web/places/needs/index.mjs';
const now = new Date().toISOString(), question = { id: 'q', question: 'Use the plan?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] };
const item = (id, extra = {}) => ({ id, title: `QA plan ${id}`, body: 'QA fixture only', createdAt: now, updatedAt: now, open: true, layer: 'current', revision: 'r1',
  from: { kind: 'agent', name: 'builder', address: 'builder@harbor', rig: 'harbor' }, ask: { intent: 'decision', questions: [question] }, ...extra });
// 'a' carries the asker's priority: Most important first shows only when some card has one.
const rows = [item('a', { workstream: 'pay', urgency: 'urgent', reference: { ref: 'PAY-0001' }, ask: { intent: 'decision', questions: [question], detail: 'Ask the processor first.' } }),
  item('b', { workstream: 'web', machine: 'north', machineName: 'Northbrook', reference: { ref: 'WEB-0002' } }),
  item('c', { workstream: 'pay', ask: { intent: null, questions: [] } }),
  item('d', { network: { from: 'qa-chat' }, ask: { intent: 'update', questions: [] } }),
  // A fifth card: under FEW_CARDS (5) Needs you shows no filter rows at all (filters.mjs fewToFilter), so this harness needs five.
  item('e', { ask: { intent: 'update', questions: [] } })];
const streams = [{ id: 'pay', name: 'Payments', code: 'PAY', count: 2 }, { id: 'web', name: 'Website', code: 'WEB', count: 1 }];
const wait = () => new Promise(r => setTimeout(r, 30)), text = el => el?.textContent.replace(/\s+/g, ' ').trim() ?? '';
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
let ctrl;
window.harness = { run: async () => {
  const result = [], check = (name, ok, detail = '') => result.push({ name, ok: !!ok, detail: String(detail) });
  const old = location.href;
  const route = { layer: 'current', stream: 'all', open: '' }, went = [];
  const ctx = { workspace: 'QA filters', lead: null, has: () => false, href: t => '/needs' + needs.href(t.needs ?? {}), go: x => went.push(x), badge() {}, refreshSidebar: async () => {}, store: { get: () => null, set() {} },
    api: async path => path.includes('layer=decided') ? { known: true, items: [] } : path === '/api/studio/agents' ? { agents: [] } : {
      known: true, viewKey: 'qa', canWrite: true, canAnswer: true, layersKnown: true, items: structuredClone(rows), workstreams: streams, counts: { current: 5 }, none: 1 } };
  try {
    ctrl = new AbortController(); await Promise.all([needs.main($('#main'), route, ctx, ctrl.signal), needs.sidebar($('#side'), route, ctx, ctrl.signal)]); await wait();
    const chip = (field, value) => $(`[data-f="${field}"][data-v="${value}"]`);
    check('From has the local rig, remote location and network clients', !!chip('from', 'rig:harbor') && !!chip('from', 'loc:north') && !!chip('from', 'net'));
    chip('kind', 'decide').click(); await wait();
    check('Kind updates cards and the other rows counts; a chip left with no cards goes', $$('.ask-card').length === 2 && text(chip('stream', 'pay')).includes('1') && !chip('from', 'net'));
    chip('from', 'loc:north').click(); await wait();
    check('From intersects Kind instead of replacing it', $$('.ask-card').length === 1 && !!$('[data-open="north/b"]') && location.search.includes('from=loc%3Anorth'));
    $('[data-clear]').click(); await wait();
    const input = $('.nd-searchbar input'); input.focus(); input.value = 'processor'; input.dispatchEvent(new Event('input', { bubbles: true })); await wait();
    check('search finds the card text and retains the focused input', $$('.ask-card').length === 1 && !!$('[data-open="a"]') && document.activeElement === input && input.isConnected);
    $('[data-sort="important"]').click(); await wait();
    check('sort and search live in the address together', location.search.includes('q=processor') && location.search.includes('sort=important'));
    $('[data-clear]').click(); await wait();
    // One search: a ref typed into the list's search; the sidebar has no second box.
    const box = $('.nd-searchbar input'); box.value = 'WEB-0002'; box.dispatchEvent(new Event('input', { bubbles: true })); await wait();
    check('the search finds a remote card by its ref; no Go to a ref box', $$('.ask-card').length === 1 && !!$('[data-open="north/b"]') && !$('.nd-goref'));
    ctrl.abort(); ctrl = new AbortController();
    const partial = { ...ctx, api: async path => path === '/api/studio/agents' ? { agents: [] } : { known: true, partial: 'QA incomplete read', viewKey: 'qa', items: structuredClone(rows), workstreams: streams } };
    await needs.main($('#main'), { layer: 'current', stream: 'all', open: '' }, partial, ctrl.signal); await wait();
    const counts = $$('.nd-rows .or-chip-count').map(text);
    check('partial browser counts are lower bounds or unknown', counts.length > 0 && counts.every(x => /^\d+\+$|^\?$/.test(x)), counts.join(','));
    // Another machine's card, opened while that machine couldn't be reached: its evidence link is plain text then, and the card's next
    // drawing looks it up again (as its body does), so the link comes once the machine answers.
    ctrl.abort(); ctrl = new AbortController();
    let up = false; const resolves = [];
    const ev = rows.map(i => i.id === 'b' ? { ...i, evidence: '/home/team/work/report.md' } : i);
    const reach = { ...ctx, href: t => t.file ? `#/files/${t.file.root}/${t.file.path}` : '/needs' + needs.href(t.needs ?? {}), api: async path => {
      if (path.startsWith('/api/places/machinefiles/north/resolve?')) { resolves.push(path); return up ? { ok: true, file: { root: 'm:north:work', path: 'report.md' } } : { ok: false, status: 503, why: "Northbrook couldn't be reached just now." }; }
      return path === '/api/studio/agents' ? { agents: [] } : { known: true, viewKey: 'qa', canWrite: true, canAnswer: true, layersKnown: true, items: structuredClone(ev), workstreams: streams, counts: { current: 5 }, none: 1 }; } };
    await needs.main($('#main'), { layer: 'current', stream: 'all', open: 'north/b' }, reach, ctrl.signal); await wait();
    const evidence = () => $('.why.evidence');
    check('another machine unreachable: the evidence reads as its words, not a link', !!evidence() && /report\.md/.test(text(evidence())) && !evidence().querySelector('a') && resolves.length > 0, evidence()?.innerHTML ?? 'no evidence line');
    up = true; const askedBefore = resolves.length;
    const find = $('.nd-searchbar input'); find.value = 'WEB-0002'; find.dispatchEvent(new Event('input', { bubbles: true }));
    for (let n = 0; n < 50 && !evidence()?.querySelector('a'); n++) await wait();
    check("the card's next drawing looks the evidence up again, and links it once that machine answers", resolves.length > askedBefore && evidence()?.querySelector('a')?.getAttribute('href') === '#/files/m:north:work/report.md',
      `${askedBefore} -> ${resolves.length}: ${evidence()?.innerHTML ?? 'no evidence line'}`);
  } finally { ctrl?.abort(); history.replaceState(null, '', old); }
  return result;
} };
