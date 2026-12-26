// Loaded history stays near HISTORY_CAP: paging back past it lets go of the pages farthest from the reader (just above the newest
// messages), "Show later messages" reads each of those again exactly, and paging the other way lets go of the top ones, which "Show
// earlier messages" reads again exactly. The reader's place holds through all of it, and the newest messages keep arriving at the bottom.
// A record of one line per message, 100 bytes each; a page back is at most PER messages.
import { conversation, _forgetConversations, HISTORY_CAP } from '/web/places/agents/index.mjs';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, max = 15000) => { const t = performance.now(); while (!f()) { if (performance.now() - t > max) throw Error('browser condition timed out'); await wait(10); } };
const PER = 200, TOP = 40 * PER;
// A day changes every 300 messages (one change falls on a page edge, at 6000), and the agent speaks twice in a row where i % 3 is 1 or 2,
// so a run of its messages crosses the edge at 7400.
const DAY0 = Date.parse('2026-11-01T00:00:00Z');
const m = (i) => ({ id: 'cap-' + i, from: i % 3 ? 'agent' : 'me', text: `Cap message ${i}: ${'words '.repeat(12)}`, at: new Date(DAY0 + Math.floor(i / 300) * 86400000 + (i % 300) * 60000).toISOString() });
let start = TOP - PER, end = TOP, reads = 0, failNext = false, ctrl;
const calls = [];
const ctx = { workspace: 'qa-history-cap', lead: null, href: () => '#', store: { get: (_k, d) => d, set: () => {} }, api: async () => ({ ok: false }) };
const api = {
  latest: null, plainMs: 100, firstPage: 0,   // the first page as read: these cases count rows from the newest window
  read: async () => { reads++; return { ok: true, canSend: true, messages: Array.from({ length: end - start }, (_, i) => m(start + i)), olderFrom: start * 100, generation: '0123456789abcdef' }; },
  sessions: async () => ({ ok: true, supported: false }),
  older: async (p) => {
    calls.push({ before: p.before, after: p.after });
    if (failNext) { failNext = false; return { ok: false }; }
    const floor = (p.after ?? 0) / 100, hi = p.before / 100, lo = Math.max(floor, hi - PER);
    return { ok: true, messages: Array.from({ length: hi - lo }, (_, i) => m(lo + i)), ...(lo > floor ? { olderFrom: lo * 100 } : {}), generation: '0123456789abcdef' };
  },
};
const cv = () => document.querySelector('#cv');
// The box that scrolls: the page's viewport when the agent page sits in one (history-cap-page.html), else the thread itself.
const viewport = () => document.querySelector('.vmain') ?? cv();
const rows = () => [...document.querySelectorAll('#cv .msg:not([data-working])')];
const num = (el) => Number(/Cap message (\d+):/.exec(el.textContent)?.[1]);
const numbers = () => rows().map(num).filter(Number.isFinite);
const rowOf = (i) => rows().find((x) => num(x) === i);
const earlier = () => document.querySelector('[data-older-show]'), later = () => document.querySelector('[data-later-show]');
/** The loaded run and the newest window as runs of consecutive numbers: [[first, last], ...]. */
const runs = () => numbers().reduce((out, n) => { const r = out.at(-1); if (r && n === r[1] + 1) r[1] = n; else out.push([n, n]); return out; }, []);
const runsWords = () => runs().map(([a, b]) => `${a}-${b}`).join(', ');
const settled = () => !document.querySelector('[data-older-show][disabled], [data-later-show][disabled]');
/** A row near the middle of the view, and where it is, to check the reader's place. */
const place = () => { const box = viewport().getBoundingClientRect(), el = rows().find((x) => x.getBoundingClientRect().bottom > box.top + 2 && x.getBoundingClientRect().top < box.bottom); return { el, n: num(el), top: el.getBoundingClientRect().top - box.top }; };
// Where a row sits in the scroller (not on the page): a page scrolled by a scrollIntoView outside the scroller isn't the reader moving.
const inBox = (el) => el.getBoundingClientRect().top - viewport().getBoundingClientRect().top;
const held = (p) => p.el.isConnected && Math.abs(inBox(p.el) - p.top) <= 2;
const heldWords = (p) => `message ${p.n}: ${Math.round(p.top)} -> ${p.el.isConnected ? Math.round(inBox(p.el)) : 'gone'}`;
async function press(btn, done) { btn.click(); await until(() => settled() && done()); }
/** A new message at the bottom: the newest window moves on by one. */
async function newMessage() { end++; start++; await until(() => numbers().at(-1) === end - 1); await until(() => settled()); await wait(150); }
const days = () => new Set(numbers().map((i) => new Date(m(i).at).toDateString())).size;

window.harness = { run: async () => {
  const out = [], check = (name, ok, detail = '') => out.push({ name, ok: !!ok, detail: String(detail) });
  _forgetConversations(); ctrl = new AbortController();
  await conversation(document.querySelector('#host'), { id: 'qa-cap', name: 'QA agent', capabilities: { terminal: true } }, {}, ctx, ctrl.signal, { canSend: true, api });
  await until(() => numbers().length === PER);
  check('the cap is about 2,000 messages', HISTORY_CAP === 2000, HISTORY_CAP);
  check('the newest window opens at the end of the scrolling viewport', viewport().scrollTop + viewport().clientHeight >= viewport().scrollHeight - 2, `${viewport().scrollTop}/${viewport().scrollHeight}`);
  if (viewport() !== cv()) check('the page owns scrolling while the thread grows with its messages', cv().scrollHeight === cv().clientHeight && viewport().scrollHeight > viewport().clientHeight, `${cv().clientHeight}/${viewport().clientHeight}`);

  // Up to the cap nothing is let go.
  for (let n = 1; n <= HISTORY_CAP / PER; n++) { const first = numbers()[0]; await press(earlier(), () => numbers()[0] === first - PER); }
  check('up to the cap every page stays, with no Show later', numbers().length === HISTORY_CAP + PER && !later() && runs().length === 1, runsWords());

  // One more press, with the reader in the middle: the page just above the newest window goes, and the reader doesn't move.
  viewport().scrollTop = 30000; await wait(50);
  let p = place();
  await press(earlier(), () => numbers()[0] === TOP - 12 * PER);
  check('past the cap, the page farthest from the reader goes: the one just above the newest window', runsWords() === `${TOP - 12 * PER}-${TOP - 2 * PER - 1}, ${TOP - PER}-${TOP - 1}`, runsWords());
  check('past the cap, the loaded history stays at the cap', numbers().length - PER === HISTORY_CAP, numbers().length - PER);
  check('a page let go leaves Show later messages between the loaded pages and the newest window',
    !!later() && later().textContent === 'Show later messages' && later().closest('[data-later-bar]')?.nextElementSibling?.hasAttribute('data-newest'), later()?.textContent);
  check('the reader stays where they were when pages come and go', held(p), heldWords(p));
  check('one day line per day, across the pages', document.querySelectorAll('#cv .v2a-day').length === days(), `${document.querySelectorAll('#cv .v2a-day').length} lines, ${days()} days`);
  check('a run of the agent\'s messages continues across a page edge', rowOf(7400)?.classList.contains('v2a-cont') && !rowOf(7399)?.classList.contains('v2a-cont'), rowOf(7400)?.className);

  // Two more presses: two more pages let go below.
  for (let n = 0; n < 2; n++) { const first = numbers()[0]; await press(earlier(), () => numbers()[0] === first - PER); }
  check('each press past the cap lets go of the next page down', runsWords() === `${TOP - 14 * PER}-${TOP - 4 * PER - 1}, ${TOP - PER}-${TOP - 1}`, runsWords());

  // A new message while the reader is far back: it shows at the bottom, and the reader doesn't move.
  viewport().scrollTop = 4000; await wait(50);
  p = place();
  await newMessage();
  check('a new message far back shows at the bottom', numbers().at(-1) === end - 1 && numbers().filter((n) => n === end - 1).length === 1, runsWords());
  check('a new message far back doesn\'t move the reader', held(p), heldWords(p));
  check('what the newest window left behind is let go too, so Show later reads it later', runsWords() === `${TOP - 14 * PER}-${TOP - 4 * PER - 1}, ${start}-${end - 1}`, runsWords());

  // Show later messages: the page nearest below the loaded run, read again with its own window; the top page goes; the reader stays.
  later().scrollIntoView({ block: 'center' }); await wait(50);
  p = place();
  calls.length = 0;
  await press(later(), () => numbers().includes(TOP - 4 * PER));
  check('Show later reads the page let go exactly: its own window', calls.length === 1 && calls[0].before === (TOP - 3 * PER) * 100 && calls[0].after === (TOP - 4 * PER) * 100, JSON.stringify(calls));
  let ns = numbers();
  check('Show later: the same messages, in order, no duplicates, no hole', new Set(ns).size === ns.length && runsWords() === `${TOP - 13 * PER}-${TOP - 3 * PER - 1}, ${start}-${end - 1}`, runsWords());
  check('Show later lets go of the top page, and Show earlier is still there', numbers()[0] === TOP - 13 * PER && !!earlier(), numbers()[0]);
  check('Show later keeps the reader where they were', held(p), heldWords(p));

  // The newest window keeps updating while pages come and go.
  await newMessage();
  check('the newest messages keep arriving at the bottom', numbers().at(-1) === end - 1, runsWords());

  // A failure on Show later says so, with Try again that works.
  failNext = true; later().click();
  await until(() => document.querySelector('[data-later-cant]'));
  const cant = document.querySelector('[data-later-cant]');
  check('a failed Show later says so, with Try again', cant.textContent.includes("Couldn't read the later messages just now.") && cant.querySelector('button')?.textContent === 'Try again', cant.textContent);
  const lastLoaded = runs()[0][1];
  await press(cant.querySelector('button'), () => numbers().includes(lastLoaded + 1));
  check('Try again reads the later page', !document.querySelector('[data-later-cant]') && runs()[0][1] === lastLoaded + PER && new Set(numbers()).size === numbers().length, runsWords());
  check('the agent\'s run still continues across the edge of pages read again', rowOf(7400)?.classList.contains('v2a-cont') && !rowOf(7399)?.classList.contains('v2a-cont'), rowOf(7400)?.className);

  // Down to the newest messages: no Show later, no hole.
  for (let n = 0; n < 6 && later(); n++) { const last = runs()[0][1]; await press(later(), () => runs()[0][1] > last); }
  check('Show later all the way down meets the newest messages with no hole', !later() && runs().length === 1 && numbers().at(-1) === end - 1 && new Set(numbers()).size === numbers().length, runsWords());
  check('the loaded history is still at the cap or under', numbers().length - (end - start) <= HISTORY_CAP, numbers().length - (end - start));

  // Back up again: Show earlier reads the pages let go above, each with its own window, then goes further back.
  const top = numbers()[0];
  calls.length = 0;
  await press(earlier(), () => numbers()[0] === top - PER);
  check('Show earlier reads a page let go above exactly: its own window', calls.length === 1 && calls[0].before === top * 100 && calls[0].after === (top - PER) * 100, JSON.stringify(calls));
  for (let n = 0; n < 12; n++) { const first = numbers()[0]; await press(earlier(), () => numbers()[0] === first - PER); }
  ns = numbers();
  check('paging up again: in order, no duplicates, the newest at the bottom', new Set(ns).size === ns.length && runs().length === 2 && runs()[1][1] === end - 1 && !!later(), runsWords());
  check('paging up again past where it had been reads further back', numbers()[0] === top - 13 * PER, numbers()[0]);
  check('one day line per day after paging both ways', document.querySelectorAll('#cv .v2a-day').length === days(), `${document.querySelectorAll('#cv .v2a-day').length} lines, ${days()} days`);
  await newMessage();
  check('a new message after paging both ways still arrives at the bottom', numbers().at(-1) === end - 1 && new Set(numbers()).size === numbers().length, runsWords());
  ctrl.abort();
  return out;
} };
