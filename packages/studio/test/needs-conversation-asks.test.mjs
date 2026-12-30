// A team's question to the person
// in their own coding-agent conversation is also a Needs you card ("Asked in your conversation with <asker>", "for you", never the
// conversation's id), answered in either place and settled once; a seat's permission prompt sent there is "Answer in its terminal →"; a
// second answer reads "Already answered in <the other place> · <when>"; History reads where it was answered. Invented rows and items in
// Core's shapes (attention.ts AttentionItem with askedIn/answer/answered; mission-control's 409 qitem_already_terminal); no real Core.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { handle as needs, _resetNeedsCache } from '../server/places/needs.mjs';
import needsPlace from '../web/places/needs/index.mjs';
import { _closeStores, _resetAgents } from '../server/places/lib/context.mjs';
import { fakeEl } from './browser/tpl-string.mjs';
import { answerTiming as decideTiming } from "../web/places/needs/index.mjs";
// What Decide sends, not its hold (needs-quick-hold.test.mjs): here it sends at once.
decideTiming.decideHoldMs = 0;

const dirs = []; test.afterEach(() => { _closeStores(); _resetAgents(); _resetNeedsCache(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

// The fixtures' times, relative to the clock: History only lists answers from the last days, so a fixed date ages out of the window
// (12-08's fixtures did on 12-22). `at` keeps each fixture's order and spacing, with 2026-12-08T03:15Z read as two hours ago.
const AGO = Date.now() - 2 * 3_600_000, at = (/** @type {string} */ s) => new Date(AGO + Date.parse(s) - Date.parse('2026-12-08T03:15:00.000Z')).toISOString();
const CONV = 'conversation-0123456789ab@kernel', SEAT = 'dev-build@starter', REVIEW = 'dev-review@starter';
const Q = 'qitem-20261208031500-c0a1b2c3', P = 'qitem-20261208031600-d4e5f6a7', AT = at('2026-12-08T03:15:00.000Z');
const OPTIONS = [{ id: 'q1', question: 'Push to main now?', options: [{ id: 'yes', label: 'Yes, push it' }, { id: 'no', label: 'Not yet' }] }];
// The rows as GET /api/queue/<id> gives them: a question from the seat to the person's conversation, and a seat's permission prompt there.
const question = (over = {}) => ({ qitemId: Q, sourceSession: SEAT, destinationSession: CONV, humanIntent: 'decision', state: 'pending', summary: 'May the team push to main?',
  body: 'The tests pass on the branch. May the team push to main?', tags: [], tsCreated: AT, tsUpdated: AT, decisionRevision: 'rev-q1', priority: 'routine', ...over });
const prompt = (over = {}) => ({ qitemId: P, sourceSession: REVIEW, destinationSession: CONV, humanIntent: 'decision', state: 'pending', summary: `Permission: ${REVIEW} asks to Bash: npm test`,
  body: 'npm test', tags: ['runner-permission', 'permission-asked-by:return-route'], tsCreated: at('2026-12-08T03:16:00.000Z'), tsUpdated: at('2026-12-08T03:16:00.000Z'), decisionRevision: 'rev-p1',
  humanQuestions: [{ id: 'permission', question: `Allow ${REVIEW} to Bash: npm test?`, options: [{ id: 'allow', label: 'Allow once' }, { id: 'deny', label: 'Deny' }] }], humanAnswers: {}, ...over });
// Core's attention item for each (routes/attention.ts): recipient null, askedIn, asker, and answer only on a question.
// nativeAnswer: a Core that answers a seat's permission prompt from the card: its item carries answer like a question's.
const itemOf = (row, viewing, actorAs = null, nativeAnswer = false) => ({ id: `queue:${row.qitemId}`, kind: 'action', recipient: null,
  ...((row.tags.includes('runner-permission') && !nativeAnswer) || !['pending', 'in-progress'].includes(row.state) ? {} : { answer: { verb: 'answer', actorSession: actorAs ?? viewing } }),
  askedIn: 'conversation', asker: row.sourceSession, ...(row.humanQuestions ? { humanQuestions: row.humanQuestions, humanAnswers: row.humanAnswers ?? {} } : {}),
  summary: row.summary, urgency: row.priority ?? 'routine', unblocks: 'No dependent task recorded; inspect the request for its intended outcome.', at: row.tsUpdated,
  scope: 'instance · project unknown', project: null, source: `/api/queue/${row.qitemId}`, revision: row.decisionRevision, about: [],
  ...(row.answered ? { answered: row.answered } : {}) });

/** An invented daemon. rows: the queue; post: Core's answer to a mission-control write. calls: what was read and posted. coreHistory: a
 *  Core with the History read (answered=conversation lists the answered conversation questions too, newest first); actorAs: the actor
 *  Core names for an answer, when it isn't the view person. */
function daemon(rows, { post = async () => ({ status: 200, body: { verb: 'answer', answer: { outcome: 'answered' } } }), coreHistory = false, actorAs = null, nativeAnswer = false } = {}) {
  const calls = { reads: [], posts: [] };
  const open = (r) => ['pending', 'in-progress'].includes(r.state);
  const d = async (p) => { const u = new URL(p, 'http://d'); calls.reads.push(p);
    if (u.pathname === '/api/rigs') return { status: 200, body: [] };
    if (u.pathname === '/api/team-operations/capabilities') return { status: 200, body: { capabilities: { 'needs-me.read': 'supported' } } };
    if (u.pathname === '/api/attention') {
      // No view: the whole team's read (Core's 'all'); a conversation's question is its primary person's, Maya here (perspective.actingAs).
      const viewing = u.searchParams.get('view') ? `${u.searchParams.get('view')}@external` : 'maya@external', wanted = u.searchParams.get('item');
      const detailRow = wanted ? rows.find((r) => `queue:${r.qitemId}` === wanted) : null;
      const answered = coreHistory && u.searchParams.get('answered') === 'conversation'
        ? rows.filter((r) => !open(r) && r.answered).sort((a, b) => b.answered.at.localeCompare(a.answered.at)).slice(0, 200) : [];
      return { status: 200, body: { scope: 'instance', readAt: at('2026-12-08T03:20:00Z'), perspective: { basis: u.searchParams.get('view') ? 'chosen-here' : 'all', viewing, actingAs: { person: 'maya@external' } }, items: [...rows.filter(open), ...answered].map((r) => itemOf(r, viewing, actorAs, nativeAnswer)),
        sources: [{ source: 'queue', state: 'available' }], detail: detailRow ? { item: itemOf(detailRow, viewing, actorAs, nativeAnswer), lines: [`To: ${CONV}`], files: [] } : null, detailError: null } };
    }
    if (u.pathname === '/api/queue/list') { const dd = u.searchParams.get('destinationSession'), st = u.searchParams.get('state'), src = u.searchParams.get('sourceSession');
      return { status: 200, body: src ? [] : rows.filter((r) => (!dd || r.destinationSession === dd) && (!st || r.state === st) && (u.searchParams.get('activeOnly') !== '1' || open(r))) }; }
    const m = u.pathname.match(/^\/api\/queue\/([^/]+)(\/transitions)?$/);
    if (m) { const r = rows.find((x) => x.qitemId === decodeURIComponent(m[1])); return r ? { status: 200, body: m[2] ? [] : r } : { status: 404, body: null }; }
    return { status: 404, body: null }; };
  d.post = async (p, b) => { calls.posts.push({ path: p, body: b }); return post(p, b); };
  d.get = d; d.calls = calls; return d;
}
const cfgOf = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), 'needs-conv-')); dirs.push(x); return { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, 'data'), daemonId: 'daemon-conv-01', roots: { work: x } }; };
const MAYA = { owner: true, name: 'Maya', entityId: 'maya' };
async function call(p, d, cfg, { method = 'GET', body = null, viewer = MAYA, recovery, url } = {}) {
  const r = { code: 0, body: null };
  await needs({ method, url: url ?? `http://x/api/places/needs/${p}`, headers: {} }, {}, { path: p, viewer, daemon: d, cfg,
    json: (_r, c, b) => { r.code = c; r.body = b; return true; }, readBody: async () => JSON.stringify(body ?? {}), ...(recovery ? { recovery } : {}) });
  return r;
}
const answer = (d, cfg, over = {}, viewer = MAYA) => call('answer', d, cfg, { method: 'POST', viewer, body: { id: Q, revision: 'rev-q1', operationId: 'op-conv-0001', viewKey: 'maya', ...over } });

test('listed: a question from the conversation is a card for you, asked by the seat, answerable here, with no conversation id', async () => {
  const d = daemon([question()]), cfg = cfgOf();
  const r = await call('items', d, cfg);
  assert.equal(r.code, 200); assert.equal(r.body.counts.current, 1);
  const [it] = r.body.items;
  assert.equal(it.askedIn, 'conversation'); assert.deepEqual(it.assignee, { kind: 'you', address: '' });
  assert.equal(it.parked, false, 'theirs, not an agent row parked on them'); assert.equal(it.inTerminal, false); assert.equal(it.answerAs, 'maya@external');
  assert.equal(it.asker.address, SEAT); assert.equal(it.stateWords, 'Waiting on you'); assert.equal(it.revision, 'rev-q1');
  assert.doesNotMatch(JSON.stringify(r.body), /conversation-0123456789ab/, 'the conversation id never reaches the page');
  // Its conversation is kept for History (Studio's own store), and the badge counts it.
  assert.equal((await call('badge', d, cfg)).body.count, 1);
});

/** The page with these items (and Core's answer to a POST), drawn like the shell does. */
const ctxOf = (items, layer, answerRes = null) => ({ api: async (_u, o) => (o?.method === 'POST' ? answerRes : { known: true, viewKey: 'maya', layer, items, counts: { current: layer === 'current' ? items.length : 0 },
  workstreams: [], unregistered: [], none: items.length, canWrite: true, canAnswer: true }),
  href: (o) => (o?.agent ? `/agents/${encodeURIComponent(o.agent)}${o.tab ? `?tab=${o.tab}` : ''}` : '/needs'), badge() {}, go() {}, store: { get: (_k, f) => f ?? null, set() {} } });
const el = () => fakeEl({ innerHTML: '', listeners: {}, contains: () => true, querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; } });
async function page(items, { layer = 'current', open = null } = {}) {
  const prev = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: '/needs', search: '' }; globalThis.CSS = { escape: (s) => s };
  try { const e = el(); await needsPlace.main(e, { stream: 'all', layer, ...(open ? { open } : {}) }, ctxOf(items, layer), new AbortController().signal); return e.innerHTML; }
  finally { for (const [k, v] of Object.entries(prev)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
}

test('the card reads "Asked in your conversation with dev-build" and "for you", and takes an answer; no conversation id', async () => {
  const d = daemon([question({ humanQuestions: OPTIONS, humanAnswers: {} })]), cfg = cfgOf();
  const items = (await call('items', d, cfg)).body.items;
  const closed = await page(items);
  assert.match(closed, /data-asked-in>Asked in your conversation with dev-build</);
  assert.match(closed, /from dev-build · for you/);
  const opened = await page(items, { open: Q });
  assert.match(opened, /data-decide="qitem-20261208031500-c0a1b2c3"/, 'answered here');
  assert.match(opened, /Or answer in your own words/);
  assert.doesNotMatch(opened, /Answer in its terminal/);
  for (const html of [closed, opened]) assert.doesNotMatch(html, /conversation-0123456789ab|To: /);
});

test('answering in words: the existing answer route, as Core\'s actor for it, the person\'s exact words; behind a door, as the signed-in person', async () => {
  const words = 'Yes, but only after the release notes are in';
  let d = daemon([question()]); let cfg = cfgOf();
  let r = await answer(d, cfg, { text: words });
  assert.equal(r.code, 200); assert.equal(r.body.ok, true);
  assert.equal(d.calls.posts.length, 1);
  const { path: p, body: b } = d.calls.posts[0];
  assert.equal(p, '/api/mission-control/action');
  assert.equal(b.verb, 'answer'); assert.equal(b.qitemId, Q); assert.equal(b.actorSession, 'maya@external', "Core's answer.actorSession");
  assert.equal(b.decision, words); assert.equal(b.expectedRevision, 'rev-q1'); assert.equal(b.questionId, undefined);
  assert.equal(r.body.sentTo, SEAT, 'it went to the seat that asked');
  assert.doesNotMatch(JSON.stringify(r.body), /conversation-0123456789ab/);
  // A sign-in door: the host's verified person (Sam, viewing Maya's Needs you) answers as themselves, never as the viewed person.
  d = daemon([question()]); cfg = cfgOf();
  r = await answer(d, cfg, { text: words }, { ...MAYA, actorEntityId: 'sam' });
  assert.equal(r.code, 200); assert.equal(d.calls.posts[0].body.actorSession, 'sam@external');
});

test('answering with an option: questionId and optionId, one call (Core records the label as the words)', async () => {
  const d = daemon([question({ humanQuestions: OPTIONS, humanAnswers: {} })]), cfg = cfgOf();
  const r = await answer(d, cfg, { choices: { q1: 'yes' } });
  assert.equal(r.code, 200);
  assert.equal(d.calls.posts.length, 1);
  const b = d.calls.posts[0].body;
  assert.equal(b.questionId, 'q1'); assert.equal(b.optionId, 'yes'); assert.equal(b.decision, undefined); assert.equal(b.actorSession, 'maya@external');
});

// Core's answering in parts: one call per part, as for a person's ask. A part that leaves others
// unanswered is 200 answer.outcome "recorded" with answer.unanswered, and the card stays open; the last part settles it once.
test('a question in parts: one call per part in order, "recorded" then settled; one part alone keeps the card open', async () => {
  const two = [...OPTIONS, { id: 'q2', question: 'Tag a release?', options: [{ id: 'tag', label: 'Tag it' }, { id: 'skip', label: 'Skip' }] }];
  /** Core's answer route for a question in parts, over these rows. */
  const partsPost = (rows) => async (_p, b) => {
    const r = rows[0], answers = { ...r.humanAnswers, [b.questionId]: b.optionId };
    if (b.expectedRevision !== r.decisionRevision) return { status: 409, body: { error: 'decision_revision_changed', message: 'The decision changed.' } };
    if (Object.keys(answers).length < two.length) {
      rows[0] = { ...r, humanAnswers: answers, decisionRevision: `${r.decisionRevision}+` };
      return { status: 200, body: { verb: 'answer', answer: { outcome: 'recorded', unanswered: two.filter((q) => !answers[q.id]).map((q) => q.question) } } };
    }
    const words = two.map((q) => `${q.question}: ${q.options.find((o) => o.id === answers[q.id]).label}`).join('\n');
    rows[0] = { ...r, humanAnswers: answers, state: 'done', resolution: words, answered: { place: 'studio', by: b.actorSession, at: at('2026-12-08T03:19:00.000Z'), words } };
    return { status: 200, body: { verb: 'answer', answer: { outcome: 'answered', message: 'Answer sent to dev-build@starter.' }, createdQitemId: null, closedQitem: { resolution: words } } };
  };
  const rows = [question({ humanQuestions: two, humanAnswers: {} })];
  const d = daemon(rows, { post: partsPost(rows) }), cfg = cfgOf();
  const r = await answer(d, cfg, { choices: { q1: 'yes', q2: 'tag' } });
  assert.equal(r.code, 200); assert.equal(r.body.ok, true); assert.equal(r.body.outcome, 'recorded');
  const answers = (dd) => dd.calls.posts.filter((x) => x.path === '/api/mission-control/action');
  assert.deepEqual(answers(d).map((x) => [x.body.questionId, x.body.optionId, x.body.expectedRevision, x.body.actorSession]),
    [['q1', 'yes', 'rev-q1', 'maya@external'], ['q2', 'tag', 'rev-q1+', 'maya@external']], 'one call per part, in order, each at the revision Core holds');
  assert.equal(r.body.item.open, false); assert.equal(r.body.sentTo, SEAT);
  assert.doesNotMatch(JSON.stringify(r.body), /conversation-0123456789ab/);
  // One part of two: recorded, the card stays open with the other part, no error.
  const rows1 = [question({ humanQuestions: two, humanAnswers: {} })];
  const d1 = daemon(rows1, { post: partsPost(rows1) });
  const r1 = await answer(d1, cfgOf(), { choices: { q1: 'no' } });
  assert.equal(r1.code, 200); assert.equal(r1.body.ok, true); assert.equal(r1.body.outcome, 'partial');
  assert.equal(answers(d1).length, 1); assert.equal(r1.body.item.open, true); assert.deepEqual(r1.body.item.ask.answers, { q1: 'no' });
  assert.equal(r1.body.item.askedIn, 'conversation');
  // Then the other part settles it.
  const r2 = await answer(d1, cfgOf(), { revision: 'rev-q1+', choices: { q2: 'skip' } });
  assert.equal(r2.code, 200); assert.equal(r2.body.outcome, 'recorded'); assert.equal(r2.body.item.open, false);
  assert.deepEqual(answers(d1).map((x) => x.body.questionId), ['q1', 'q2']);
});

test('a permission prompt sent to the conversation: its question, Answer in its terminal →, no form, no Decline, and no second card for the same agent', async () => {
  const d = daemon([prompt()]), cfg = cfgOf();
  // The prompt condition for the same agent at the same prompt (recovery.mjs's card): the conversation's item is its one card.
  const cond = { id: `recovery:prompt:here:${REVIEW}`, recovery: true, layer: 'current', kind: 'prompt', where: 'Bench', agents: ['dev-review'], agent: REVIEW, askKey: REVIEW,
    last: at('2026-12-08T03:15:59.000Z'), at: at('2026-12-08T03:16:00.000Z'), title: 'dev-review is waiting at a prompt in its terminal', action: { label: 'Answer in its terminal →', href: `/agents/${encodeURIComponent(REVIEW)}?tab=term`, external: false }, note: '' };
  const recovery = async () => ({ current: [cond], cleared: [] });
  const r = await call('items', d, cfg, { recovery });
  assert.deepEqual(r.body.items.map((i) => (i.recovery ? 'condition' : 'ask')), ['ask'], 'one card, never doubled');
  assert.equal(r.body.counts.current, 1); assert.equal((await call('badge', d, cfg, { recovery })).body.count, 1);
  const [it] = r.body.items;
  assert.equal(it.inTerminal, true); assert.equal(it.answerAs, null); assert.equal(it.askedIn, 'conversation');
  const closed = await page(r.body.items), opened = await page(r.body.items, { open: P });
  assert.match(closed, /data-asked-in>Asked in your conversation with dev-review</);
  assert.match(closed, /href="\/agents\/dev-review%40starter\?tab=term" data-answer-there>Answer in its terminal →</);
  assert.match(opened, /dev-review asks to run: <code>npm test<\/code>/);
  // No "Allow once · Deny" as words (there's no answer route here), and none of Core's
  // brief to the relaying agent (the row's body); the person sees what it asks, what it holds up, and Answer in its terminal →.
  assert.doesNotMatch(opened, /Allow once · Deny/); assert.doesNotMatch(opened, /<div class="why/, 'no body: it is the agent brief');
  assert.doesNotMatch(closed, /class="prevw"/, 'no preview of the agent brief either');
  assert.doesNotMatch(opened, /data-reply=/, 'a note on the prompt reaches nobody: answered in its terminal');
  assert.match(opened, /data-answer-there href="\/agents\/dev-review%40starter\?tab=term">Answer in its terminal →</);
  for (const html of [closed, opened]) {
    assert.doesNotMatch(html, /data-decide=|data-opt=|data-snap=|data-pick=|Or answer in your own words|data-more=|data-withdraw=/, 'no answer form here');
    assert.doesNotMatch(html, /conversation-0123456789ab/);
  }
  // And the server never sends one: nothing is posted.
  const a = await answer(d, cfg, { id: P, revision: 'rev-p1', choices: { permission: 'allow' } });
  assert.equal(a.body.ok, false); assert.equal(a.body.outcome, 'refused'); assert.equal(d.calls.posts.length, 0);
});

test('a second answer (Core 409 qitem_already_terminal, answered in the conversation meanwhile): "Already answered in …", with the words, nothing sent', async () => {
  const there = 'Not yet: wait for the security review';
  const conflict = { status: 409, body: { error: 'qitem_already_terminal', message: `Already answered in your conversation with ${SEAT} · ${at('2026-12-08T03:18:00.000Z')}: "${there}". Nothing was recorded or sent.`,
    qitemId: Q, answeredIn: 'conversation', answeredBy: CONV, answeredAt: at('2026-12-08T03:18:00.000Z'), words: there } };
  const rows = [question()];
  const d = daemon(rows, { post: async () => { rows[0] = question({ state: 'done', resolution: there, tsUpdated: at('2026-12-08T03:18:00.000Z') }); return conflict; } }), cfg = cfgOf();
  const r = await answer(d, cfg, { text: 'Yes' });
  assert.equal(r.code, 409); assert.equal(r.body.ok, false); assert.equal(r.body.outcome, 'changed');
  assert.deepEqual(r.body.already, { place: 'conversation', at: at('2026-12-08T03:18:00.000Z'), words: there, by: null });
  assert.doesNotMatch(JSON.stringify(r.body), /conversation-0123456789ab/, "never the conversation's address, even as who answered");
  // Answered there before this send: Studio finds it closed and says the same from Core's own item, without posting.
  const rows2 = [question({ state: 'done', resolution: there, tsUpdated: at('2026-12-08T03:18:00.000Z'), answers: [{ by: CONV, text: there, at: at('2026-12-08T03:18:00.000Z') }],
    answered: { place: 'conversation', by: CONV, at: at('2026-12-08T03:18:00.000Z'), words: there } })];
  const d2 = daemon(rows2), r2 = await answer(d2, cfgOf(), { text: 'Yes' });
  assert.equal(r2.code, 409); assert.deepEqual(r2.body.already, r.body.already); assert.equal(d2.calls.posts.length, 0);
  // Core records the answer given there as by the conversation: the recorded answer stays (its words), never its id.
  assert.equal(r2.body.item.ask.recorded.text, there); assert.equal(r2.body.item.ask.recorded.by, null);
  assert.doesNotMatch(JSON.stringify(r2.body), /conversation-/);
  // This very answer landing (a re-send after an unconfirmed one): already, not "answered elsewhere".
  const mine = { ...conflict, body: { ...conflict.body, answeredIn: 'studio', answeredBy: 'maya@external', words: 'Yes' } };
  const r3 = await answer(daemon([question()], { post: async () => mine }), cfgOf(), { text: 'Yes' });
  assert.equal(r3.code, 200); assert.equal(r3.body.outcome, 'already');

  // The page: the card says where and when, with the words given there, as a receipt, never a failure; the draft goes.
  const prev = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: '/needs', search: '' }; globalThis.CSS = { escape: (s) => s };
  try {
    const listed = (await call('items', daemon([question({ humanQuestions: OPTIONS, humanAnswers: {} })]), cfgOf())).body.items;
    const e = el(), route = { layer: 'current', stream: 'all', open: Q };
    await needsPlace.main(e, route, ctxOf(listed, 'current', { ok: false, status: 409, ...r.body }), new AbortController().signal);
    await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { opt: Q, q: 'q1', o: 'yes' } }) } });
    await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { decide: Q } }) } });
    for (let n = 0; n < 2; n++) {
      await needsPlace.main(e, route, ctxOf([], 'current', null), new AbortController().signal);
      const html = e.innerHTML;
      assert.match(html, /data-answered-elsewhere/);
      assert.match(html, /Already answered in your conversation with dev-build · (just now|\d+ (min|h|d) ago|on \w+)/);
      assert.match(html, /<div class="nd-words">Not yet: wait for the security review<\/div>/);
      assert.match(html, /<blockquote class="nd-unsent">Yes, push it<\/blockquote><button class="or-link" type="button" data-copy="Yes, push it">Copy your answer/, 'what they chose here stays, to copy');
      assert.doesNotMatch(html, /data-not-sent|class="warn"/, 'never as a failure');
      assert.doesNotMatch(html, /conversation-0123456789ab/);
    }
  } finally { for (const [k, v] of Object.entries(prev)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
});

test('History: "You answered in your conversation with dev-build", "You answered: <words>", from Core\'s own item, each read once', async () => {
  const rows = [question(), prompt()];
  const d = daemon(rows), cfg = cfgOf();
  await call('items', d, cfg);   // Needs you met the conversation
  const there = 'Not yet: wait for the security review';
  rows[0] = question({ state: 'done', resolution: there, tsUpdated: at('2026-12-08T03:18:00.000Z'), answered: { place: 'conversation', by: CONV, at: at('2026-12-08T03:18:00.000Z'), words: there } });
  rows[1] = prompt({ state: 'done', resolution: 'Allow once', tsUpdated: at('2026-12-08T03:19:00.000Z'), answered: { place: 'studio', by: 'maya@external', at: at('2026-12-08T03:19:00.000Z'), words: 'Allow once' } });
  // A result the team sent the conversation (not a question): never History's.
  rows.push({ qitemId: 'qitem-20261208031700-e8f9a0b1', sourceSession: SEAT, destinationSession: CONV, state: 'done', summary: 'Done: word counts are in.', body: 'Done.', tags: [], tsCreated: AT, tsUpdated: AT });
  const h = await call('items', d, cfg, { url: 'http://x/api/places/needs/items?layer=decided' });
  assert.equal(h.code, 200);
  const conv = h.body.items.filter((i) => i.askedIn === 'conversation');
  assert.deepEqual(conv.map((i) => i.id).sort(), [Q, P].sort());
  assert.deepEqual(conv.find((i) => i.id === Q).answeredIn, { place: 'conversation', at: at('2026-12-08T03:18:00.000Z'), words: there, by: null });
  assert.equal(conv.find((i) => i.id === P).answeredIn.by.kind, 'you');
  assert.doesNotMatch(JSON.stringify(h.body), /conversation-0123456789ab/);
  const opened = (id) => d.calls.reads.filter((p) => p.includes(`item=queue%3A${id}`)).length;
  assert.equal(opened(Q), 1); assert.equal(opened('qitem-20261208031700-e8f9a0b1'), 0, 'only questions are opened');
  await call('items', d, cfg, { url: 'http://x/api/places/needs/items?layer=decided' });
  assert.equal(opened(Q), 1, 'a closed question is read once');
  const q = conv.find((i) => i.id === Q), pr = conv.find((i) => i.id === P);
  const html = await page([q], { layer: 'decided', open: Q });
  assert.match(html, /data-answered-in>You answered in your conversation with dev-build · (just now|\d+ (min|h|d) ago|on \w+)</);
  assert.match(html, /<div class="nd-words">Not yet: wait for the security review<\/div>/);
  const html2 = await page([pr], { layer: 'decided', open: P });
  assert.match(html2, /data-answered-in>You answered: Allow once · (just now|\d+ (min|h|d) ago|on \w+)</);
  for (const x of [html, html2]) { assert.doesNotMatch(x, /conversation-0123456789ab/); assert.doesNotMatch(x, /Answer in its terminal|data-decide=/); }
});

// Core can't name whoever answered at a terminal as human@host. On a local Studio that's the owner, "You"; behind
// a sign-in door it could be anyone admitted, so it reads "Answered at the terminal".
test("an answer from the unattributed terminal person is 'You' on a local Studio and 'Answered at the terminal' behind a door", async () => {
  const { answeredOf } = await import('../server/places/needs.mjs');
  const { conversationAnsweredLine } = await import('../web/places/needs/filters.mjs');
  const x = { place: 'studio', by: 'human@host', at: at('2026-12-08T03:20:00.000Z'), words: 'Use the blue one' };
  const local = answeredOf(x, { door: false }), door = answeredOf(x, { door: true });
  assert.equal(local.by.kind, 'you'); assert.equal(door.by.kind, 'terminal');
  assert.equal(conversationAnsweredLine({ answeredIn: local }), 'You answered: Use the blue one');
  assert.equal(conversationAnsweredLine({ answeredIn: door }), 'Answered at the terminal: Use the blue one');
});

test('any other 409 from Core on a conversation question returns the item as the card, with no conversation id', async () => {
  const conflict = { status: 409, body: { error: 'decision_revision_changed', message: 'The decision changed since you read it.' } };
  const d = daemon([question()], { post: async () => conflict });
  const r = await answer(d, cfgOf(), { text: 'Yes' });
  assert.equal(r.code, 409); assert.equal(r.body.outcome, 'changed'); assert.equal(r.body.why, 'The decision changed since you read it.');
  assert.equal(r.body.item.askedIn, 'conversation'); assert.deepEqual(r.body.item.assignee, { kind: 'you', address: '' });
  assert.doesNotMatch(JSON.stringify(r.body), /conversation-/);
});

test('Decline on a permission prompt sent to the conversation is refused before anything is posted', async () => {
  const d = daemon([prompt()]), cfg = cfgOf();
  const r = await call('layer', d, cfg, { method: 'POST', body: { id: P, layer: 'withdrawn', reason: 'Not now', viewKey: 'maya' } });
  assert.equal(r.code, 409); assert.equal(r.body.ok, false); assert.equal(r.body.outcome, 'refused');
  assert.match(r.body.why, /Answer this in dev-review's terminal/);
  assert.equal(d.calls.posts.length, 0, 'no "Declined by …" answer to the prompt');
  // Later is Studio's own list only, so it stays; a question (not a prompt) can still be declined.
  const q = daemon([question()]);
  const ok = await call('layer', q, cfgOf(), { method: 'POST', body: { id: Q, layer: 'withdrawn', reason: 'Not now', viewKey: 'maya' } });
  assert.equal(ok.code, 200); assert.equal(q.calls.posts.length, 1); assert.match(q.calls.posts[0].body.decision, /^Declined by Maya: Not now$/);
});

test("the person's own retried answer that landed reads as theirs (already), compared with the actor actually sent", async () => {
  // Core names its own actor for the answer (here the unattributed terminal person), not the viewed person: Studio sends that one.
  const landed = { status: 409, body: { error: 'qitem_already_terminal', message: 'Already answered in Studio.', qitemId: Q, answeredIn: 'studio', answeredBy: 'human@host', answeredAt: at('2026-12-08T03:18:00.000Z'), words: 'Yes' } };
  const d = daemon([question()], { post: async () => landed, actorAs: 'human@host' });
  const r = await answer(d, cfgOf(), { text: 'Yes' });
  assert.equal(d.calls.posts[0].body.actorSession, 'human@host');
  assert.equal(r.code, 200); assert.equal(r.body.ok, true); assert.equal(r.body.outcome, 'already', 'Decided, not "Already answered in Studio"');
  // Someone else's words in Studio are still "Already answered".
  const other = { ...landed, body: { ...landed.body, words: 'No' } };
  const r2 = await answer(daemon([question()], { post: async () => other, actorAs: 'human@host' }), cfgOf(), { text: 'Yes' });
  assert.equal(r2.code, 409); assert.equal(r2.body.already.words, 'No');
});

// The local route (the host's actorLocal, with its customer seat as actorSession) and a sign-in door (actorLocal false, a verified person).
const LOCAL = { ...MAYA, viewEntityId: 'maya', actorEntityId: null, actorSession: 'owner@box', actorLocal: true };
const DOOR = { ...MAYA, viewEntityId: 'maya', actorEntityId: 'sam', actorSession: null, actorLocal: false };
const answeredRows = () => [
  question({ state: 'done', resolution: 'Not yet', tsUpdated: at('2026-12-08T03:18:00.000Z'), answers: [{ by: CONV, text: 'Not yet', at: at('2026-12-08T03:18:00.000Z') }],
    answered: { place: 'conversation', by: CONV, at: at('2026-12-08T03:18:00.000Z'), words: 'Not yet' } }),
  prompt({ state: 'done', resolution: 'Allow once', tsUpdated: at('2026-12-08T03:19:00.000Z'), answered: { place: 'studio', by: 'human@host', at: at('2026-12-08T03:19:00.000Z'), words: 'Allow once' } }),
];
const decided = (d, cfg, viewer) => call('items', d, cfg, { viewer, url: 'http://x/api/places/needs/items?layer=decided' });

test('on the local route (with a customer seat) the terminal answer is "You"; behind a door it is "Answered at the terminal", and the conversation is "the conversation"', async () => {
  const cfg = cfgOf(), d = daemon(answeredRows(), { coreHistory: true });
  const local = (await decided(d, cfg, LOCAL)).body.items.filter((i) => i.askedIn === 'conversation');
  const door = (await decided(d, cfg, DOOR)).body.items.filter((i) => i.askedIn === 'conversation');
  const line = async (items, id) => (await page(items.filter((i) => i.id === id), { layer: 'decided', open: id })).match(/data-answered-in>([^<]*)</)?.[1];
  assert.match(await line(local, P), /^You answered: Allow once · /);
  assert.match(await line(local, Q), /^You answered in your conversation with dev-build · /);
  assert.match(await line(door, P), /^Answered at the terminal: Allow once · /);
  assert.match(await line(door, Q), /^Answered in the conversation with dev-build · /);
  for (const x of [local, door]) assert.doesNotMatch(JSON.stringify(x), /conversation-/);
});

test("History is Core's answered=conversation list (one read), each row read once by id, newest first in the window; an older Core falls back", async () => {
  const cfg = cfgOf(), rows = answeredRows();
  // An answer outside the window (Decided's default) isn't shown.
  rows.push(question({ qitemId: 'qitem-20250101000000-0a0b0c0d', state: 'done', tsUpdated: '2025-01-01T00:00:00.000Z', answered: { place: 'studio', by: 'maya@external', at: '2025-01-01T00:00:00.000Z', words: 'Old' } }));
  const d = daemon(rows, { coreHistory: true });
  const h = await decided(d, cfg, MAYA);
  assert.equal(h.code, 200);
  const conv = h.body.items.filter((i) => i.askedIn === 'conversation');
  assert.deepEqual(conv.map((i) => i.id), [P, Q], 'newest first, the old one outside the window left out');
  assert.equal(conv[1].ask.recorded.by, null); assert.equal(conv[1].ask.recorded.text, 'Not yet');
  assert.equal(h.body.conversationUnread, undefined); assert.equal(h.body.conversationBounded, undefined);
  const reads = () => ({ list: d.calls.reads.filter((p) => p.includes('answered=conversation')).length, rows: d.calls.reads.filter((p) => /^\/api\/queue\/qitem-/.test(p)).length,
    convLists: d.calls.reads.filter((p) => p.includes(`destinationSession=${encodeURIComponent(CONV)}`)).length, opened: d.calls.reads.filter((p) => p.includes('item=queue')).length });
  assert.deepEqual(reads(), { list: 1, rows: 2, convLists: 0, opened: 0 });
  await decided(d, cfg, MAYA);
  assert.deepEqual(reads(), { list: 2, rows: 2, convLists: 0, opened: 0 }, 'a closed row is read once');
  // More than 20 answered: the newest 20, and History says some older ones aren't shown.
  const many = Array.from({ length: 22 }, (_, n) => question({ qitemId: `qitem-20261208031${String(n).padStart(3, '0')}-aa${String(n).padStart(6, '0')}`, state: 'done',
    answered: { place: 'conversation', by: CONV, at: at(`2026-12-08T04:${String(n).padStart(2, '0')}:00.000Z`), words: `w${n}` } }));
  const dm = daemon(many, { coreHistory: true }), hm = await decided(dm, cfgOf(), MAYA);
  assert.equal(hm.body.items.filter((i) => i.askedIn === 'conversation').length, 20); assert.equal(hm.body.conversationBounded, true);
  assert.equal(dm.calls.reads.filter((p) => /^\/api\/queue\/qitem-/.test(p)).length, 20);
  // An older Core ignores the parameter (no item carries answered): the remembered conversations' lists, as before. The badge's read
  // remembers the conversation too, so a question seen only as the badge reaches History.
  const old = [question()], dold = daemon(old), cfg2 = cfgOf();
  assert.equal((await call('badge', dold, cfg2)).body.count, 1);
  old[0] = answeredRows()[0];
  const ho = await decided(dold, cfg2, MAYA);
  assert.deepEqual(ho.body.items.filter((i) => i.askedIn === 'conversation').map((i) => i.id), [Q]);
  assert.ok(dold.calls.reads.some((p) => p.includes(`destinationSession=${encodeURIComponent(CONV)}`)));
});

test("a new permission prompt counts in the badge only after a short settle: one a standing rule answers in seconds never flashes", async () => {
  const fresh = prompt({ tsCreated: new Date().toISOString(), tsUpdated: new Date().toISOString() });
  const d = daemon([fresh]), cfg = cfgOf();
  assert.equal((await call('badge', d, cfg)).body.count, 0, 'not yet counted');
  assert.equal((await call('items', d, cfg)).body.items.length, 1, 'but listed at once');
  const old = new Date(Date.now() - 30_000).toISOString();
  const d2 = daemon([prompt({ tsCreated: old, tsUpdated: old })]);
  assert.equal((await call('badge', d2, cfgOf())).body.count, 1, 'after the settle it counts');
  const q = new Date().toISOString();
  assert.equal((await call('badge', daemon([question({ tsCreated: q, tsUpdated: q })]), cfgOf())).body.count, 1, 'a question counts at once');
});

// A Core that answers a seat's permission prompt from the card: the conversation's prompt carries answer {verb, actorSession}
// with OpenRig's two options. A pick is the person's own answer; Answer in its terminal → stays the other way; no note, Decline or saved decision.
test("a permission prompt Core lets the card answer: Allow once / Deny, its terminal as the other way, the pick sent as the person; no note, Decline or saved decision", async () => {
  const d = daemon([prompt()], { nativeAnswer: true }), cfg = cfgOf();
  const r = await call('items', d, cfg);
  const [it] = r.body.items;
  assert.equal(it.inTerminal, false); assert.equal(it.answerAs, 'maya@external');
  const opened = await page(r.body.items, { open: P });
  assert.match(opened, /data-q="permission" data-o="allow"[^>]*><span class="radio"><\/span><span><b>Allow once<\/b>/);
  assert.match(opened, /data-o="deny"[^>]*><span class="radio"><\/span><span><b>Deny<\/b>/);
  assert.match(opened, /<a class="lnk" data-answer-there href="\/agents\/dev-review%40starter\?tab=term">Answer in its terminal →<\/a>/);
  assert.match(opened, /data-decide=/);
  assert.doesNotMatch(opened, /data-note-box=|data-more=|data-withdraw=|data-dkind=|Agents keep following this/, 'no note, Decline or saved decision on a prompt');
  assert.doesNotMatch(opened, /conversation-0123456789ab/);
  const a = await answer(d, cfg, { id: P, revision: 'rev-p1', choices: { permission: 'allow' } });
  assert.equal(a.code, 200); assert.equal(d.calls.posts.length, 1);
  const b = d.calls.posts[0].body;
  assert.equal(b.verb, 'answer'); assert.equal(b.qitemId, P); assert.equal(b.questionId, 'permission'); assert.equal(b.optionId, 'allow'); assert.equal(b.actorSession, 'maya@external');
});

// Core's own bodies (routes/mission-control.ts: { error, message, ...details }).
test("a pick after the prompt ended (Core 409 prompt_ended): 'Couldn't answer from here', with its terminal; other words (400 words_need_judging) are said in Studio's words", async () => {
  // Core's own bodies for these two refusals, with this test's ids.
  const ended = { status: 409, body: { error: 'prompt_ended', message: "Too late: the prompt ended in the seat's terminal: it was answered or cancelled there, or the seat's Claude Code stopped (a relaunch, say). An answer here is too late and isn't sent. Nothing was recorded or sent.", qitemId: P, askedIn: 'conversation' } };
  let d = daemon([prompt()], { nativeAnswer: true, post: async () => ended });
  let r = await answer(d, cfgOf(), { id: P, revision: 'rev-p1', choices: { permission: 'allow' } });
  assert.equal(r.code, 409); assert.equal(r.body.outcome, 'ended');
  assert.equal(r.body.why, "Couldn't answer from here: dev-review's prompt moved on. If it's still waiting, answer in its terminal.");
  assert.equal(r.body.terminalOf, REVIEW);
  assert.doesNotMatch(JSON.stringify(r.body), /conversation-0123456789ab/);
  const judging = { status: 400, body: { error: 'answer_not_recorded', message: `Only one of its options, or a plain yes or no, answers ${REVIEW}'s prompt from here. Tell your conversation with the team anything else: its agent judges whether this exact action meets your words. Nothing was recorded or sent.`, qitemId: P, reason: 'words_need_judging', askedIn: 'conversation' } };
  d = daemon([prompt()], { nativeAnswer: true, post: async () => judging });
  r = await answer(d, cfgOf(), { id: P, revision: 'rev-p1', text: 'Only if it skips the slow tests' });
  assert.equal(r.code, 400); assert.equal(r.body.outcome, 'refused');
  assert.equal(r.body.why, "Your words weren't sent. dev-review runs an older OpenRig that takes only one of the listed options, or a plain yes or no, from here. Pick one, or tell dev-review in its own chat.");
  assert.doesNotMatch(r.body.why, /@starter/, 'the agent by name, never its address');
});

// Words on a seat's permission prompt that aren't one of its options or a plain yes or no: Core records them as the person's answer and
// sends them to the agent they were talking to (answer.judging), which decides. The card shows the words as sent, never a yes, and no
// decision record is saved for them: the agent hasn't decided yet.
test("words on a permission prompt are sent, not refused: the card shows them as sent, and no decision is saved before the agent decides", async () => {
  const words = 'Only if it skips the slow tests';
  const rows = [prompt()];
  const answered = { by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), place: 'studio', words, answeredAs: 'words', said: words };
  const d = daemon(rows, { nativeAnswer: true, post: async (p) => {
    if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    rows[0] = { ...rows[0], state: 'done', resolution: words, humanAnswers: { permission: { kind: 'typed-reply', text: words } }, answered };
    return { status: 200, body: { verb: 'answer', createdQitemId: 'qitem-runner-permission-words-d4e5f6a7', answer: { outcome: 'answered', unanswered: [], judging: true } } };
  } });
  const r = await answer(d, cfgOf(), { id: P, revision: 'rev-p1', text: words });
  assert.equal(r.code, 200); assert.equal(r.body.ok, true);
  assert.equal(d.calls.posts.length, 1, 'the answer only: no decision record');
  assert.equal(d.calls.posts[0].body.decision, words); assert.equal(d.calls.posts[0].body.optionId, undefined, 'never an option for them');
  assert.equal(r.body.decision, undefined); assert.equal(r.body.decisionWhy, undefined);
  const { conversationAnsweredLine } = await import('../web/places/needs/filters.mjs');
  const { answeredOf } = await import('../server/places/needs.mjs');
  const card = { permission: { lead: 'dev-review asks to run:', command: 'npm test' }, asker: { kind: 'agent', name: 'dev-review', address: REVIEW },
    ask: { questions: prompt().humanQuestions, answers: { permission: { kind: 'typed-reply', text: words } } }, answeredIn: answeredOf(answered, { door: false, person: { entityId: 'maya' } }) };
  assert.equal(card.answeredIn.decider, undefined, 'nobody decided yet');
  assert.equal(conversationAnsweredLine(card, '1 min ago'),
    "You answered: “Only if it skips the slow tests” · 1 min ago. The agent you were talking to has your words. It acts on them, or asks you if it isn't sure.");
  assert.doesNotMatch(conversationAnsweredLine(card), /Allow once|yes/i);
  assert.doesNotMatch(JSON.stringify(r.body), /conversation-0123456789ab/);
});

// A retry of the same words that Core reconciled from its record (two copies in flight, or a resend after an uncertain reply) may come back
// without Core's judging. Core's own card for the prompt still says the words went to the agent (answeredAs "words"), so no Decisions
// record is saved: retried words never become a decision.
test("words answered twice at once, or retried and reconciled without judging, never save a Decisions record", async () => {
  const words = 'Only if it skips the slow tests';
  const answered = { by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), place: 'studio', words, answeredAs: 'words', said: words };
  const close = (/** @type {any[]} */ rows) => { rows[0] = { ...rows[0], state: 'done', resolution: words, humanAnswers: { permission: { kind: 'typed-reply', text: words } }, answered }; };
  // Two copies in flight: both read the open card; the first is Core's judging reply, the second its reconciled one.
  let rows = [prompt()], emitted = [], entered = 0, release = () => {};
  const both = new Promise((resolve) => { release = resolve; });
  let d = daemon(rows, { nativeAnswer: true, post: async (p, b) => {
    if (p === '/api/stream/emit') { emitted.push(b); return { status: 201, body: { body: b.body } }; }
    if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    const n = ++entered; if (n === 2) release(); await both;
    close(rows);
    return { status: 200, body: n === 1 ? { verb: 'answer', answer: { outcome: 'answered', unanswered: [], judging: true } } : { verb: 'answer', reconciled: true, createdQitemId: null } };
  } });
  const cfg = cfgOf();
  const results = await Promise.all([answer(d, cfg, { id: P, revision: 'rev-p1', text: words }), answer(d, cfg, { id: P, revision: 'rev-p1', text: words })]);
  assert.equal(entered, 2);
  assert.deepEqual(results.map((r) => r.body.ok), [true, true]);
  assert.equal(emitted.length, 0, 'neither copy saves the words as a decision');
  assert.deepEqual(results.map((r) => r.body.decision ?? null), [null, null]);
  // One reconciled reply alone.
  rows = [prompt()]; emitted = [];
  d = daemon(rows, { nativeAnswer: true, post: async (p, b) => {
    if (p === '/api/stream/emit') { emitted.push(b); return { status: 201, body: { body: b.body } }; }
    if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    close(rows);
    return { status: 200, body: { verb: 'answer', createdQitemId: null, reconciled: true } };
  } });
  const r = await answer(d, cfgOf(), { id: P, revision: 'rev-p1', text: words });
  assert.equal(r.code, 200); assert.equal(r.body.ok, true);
  assert.equal(d.calls.posts.length, 1, 'the answer only: no decision record');
  assert.equal(r.body.decision, undefined); assert.equal(r.body.decisionWhy, undefined);
});

// The same words, then the prompt answered in its terminal before the agent decided (Core's ended on the card): the card says so, and
// never that the agent still has them to act on.
test("words whose prompt was then answered in its terminal: the card says the terminal answered it, before anyone acted on them", async () => {
  const words = 'Only if it skips the slow tests';
  const { conversationAnsweredLine } = await import('../web/places/needs/filters.mjs');
  const { answeredOf } = await import('../server/places/needs.mjs');
  const who = { door: false, person: { entityId: 'maya' } };
  const cardOf = (/** @type {any} */ answered) => ({ permission: { lead: 'dev-review asks to run:', command: 'npm test' }, asker: { kind: 'agent', name: 'dev-review', address: REVIEW },
    ask: { questions: prompt().humanQuestions, answers: { permission: { kind: 'typed-reply', text: words } } }, answeredIn: answeredOf(answered, who) });
  const base = { by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), place: 'studio', words, answeredAs: 'words', said: words };
  const inTerminal = cardOf({ ...base, ended: 'answered_in_terminal' });
  assert.equal(inTerminal.answeredIn.ended, 'answered_in_terminal');
  assert.equal(conversationAnsweredLine(inTerminal, '1 min ago'),
    "You answered: “Only if it skips the slow tests” · 1 min ago. The prompt was then answered in its terminal, before anyone acted on your words.");
  assert.equal(conversationAnsweredLine(cardOf({ ...base, ended: 'answer_window_ended' })),
    "You answered: “Only if it skips the slow tests”. The prompt ended before anyone acted on your words.");
  // Only on words, and only a plain reason word.
  assert.equal(answeredOf({ ...base, answeredAs: 'person', ended: 'answered_in_terminal' }, who).ended, undefined);
  assert.equal(answeredOf({ ...base, ended: '<b>x</b>' }, who).ended, undefined);
});

// Core's answered on a native prompt's card, as Core's routes write them: whose answer it was
// decides the Answered line; the conversation's own address never reaches the page.
const CAPTURED = {
  questions: [{ id: 'permission', question: 'Allow dev-impl@perm-rig to Bash: git push origin docs?', options: [{ id: 'allow', label: 'Allow once' }, { id: 'deny', label: 'Deny' }] }],
  person: { answers: { permission: 'allow' }, answered: { by: 'human@host', at: '2026-01-05T10:00:00.900Z', place: 'studio', words: 'Allow dev-impl@perm-rig to Bash: git push origin docs?: Allow once', answeredAs: 'person' } },
  relayed: { answers: { permission: 'allow' }, answered: { by: CONV, at: '2026-01-05T10:00:00.948Z', place: 'conversation', words: `Allowed once: ${CONV} relayed this as the person's answer (unconfirmed: OpenRig didn't get this answer from them). ${CONV} reports they said: "yes"`, answeredAs: 'relayed', reported: 'yes' } },
  agent: { answers: { permission: 'deny' }, answered: { by: CONV, at: '2026-01-05T10:00:00.970Z', place: 'conversation', words: `Not allowed: ${CONV}, deciding on the person's answer, judged that this exact action doesn't meet it (it isn't the docs branch they named). That's its judgment, not the person's own no. ${CONV} reports they said: "only the docs branch"`, answeredAs: 'agent', reported: 'only the docs branch' } },
};
test("whose answer it was (answeredAs, Core's captured shapes): the person's own pick reads as its option; an agent passing it on, or deciding on the person's words, says so", async () => {
  const { answeredOf } = await import('../server/places/needs.mjs');
  const { conversationAnsweredLine } = await import('../web/places/needs/filters.mjs');
  const WHO = { door: false, person: { entityId: 'maya', unattributed: true }, agents: new Set(['dev-impl@perm-rig']) };
  const card = ({ answers, answered }) => ({ permission: { lead: 'dev-impl asks to run:', command: 'git push origin docs' }, asker: { kind: 'agent', name: 'dev-impl', address: 'dev-impl@perm-rig' },
    ask: { questions: CAPTURED.questions, answers }, answeredIn: answeredOf(answered, WHO) });
  const mine = card(CAPTURED.person), relayed = card(CAPTURED.relayed), judged = card(CAPTURED.agent);
  // The person's own pick in Studio: Core's words repeat the prompt with the seat's address; the line reads as the option.
  assert.equal(conversationAnsweredLine(mine, '3 min ago'), 'You answered: Allow once · 3 min ago');
  // Relayed by the conversation's agent (by: the conversation itself): never its address; the words it reported.
  assert.equal(relayed.answeredIn.decider, undefined, 'the conversation is never named');
  assert.equal(conversationAnsweredLine(relayed, '3 min ago'), "The agent you were talking to passed on your answer: “yes” · 3 min ago");
  // An agent's judgment on the person's words: the option it chose, and the words as reported.
  assert.equal(conversationAnsweredLine(judged, ''), "The agent you were talking to decided for you: Deny, from your words “only the docs branch”");
  for (const x of [mine, relayed, judged]) assert.doesNotMatch(conversationAnsweredLine(x) + JSON.stringify(x.answeredIn.decider ?? null), /conversation-0123456789ab|@perm-rig/);
  // A named seat that decided is named from its address even when this Studio doesn't list it.
  const bySeat = card({ answers: { permission: 'deny' }, answered: { ...CAPTURED.agent.answered, by: 'operator-agent@kernel' } });
  assert.equal(conversationAnsweredLine(bySeat, ''), 'operator-agent decided for you: Deny, from your words “only the docs branch”');
  // A conversation question with no answeredAs (any Core before this, or not a prompt) reads exactly as before.
  const plain = answeredOf({ place: 'conversation', by: CONV, at: '2026-01-05T10:00:00.000Z', words: 'Not yet' }, { door: false });
  assert.deepEqual(plain, { place: 'conversation', at: '2026-01-05T10:00:00.000Z', words: 'Not yet', by: null });
});

// A person pressed "Allow once" three times over 80 s and nothing was sent: only the separate Decide button answered.
// On a seat's permission prompt in the conversation, pressing an option IS the answer, at once.
test("a permission prompt in the conversation answers when Allow once or Deny is pressed: one call, the pick as the person; no Decide needed", async () => {
  const d = daemon([prompt()], { nativeAnswer: true }), cfg = cfgOf();
  const items = (await call('items', d, cfg)).body.items;
  const posts = [];
  const prev = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: '/needs', search: '' }; globalThis.CSS = { escape: (s) => s };
  try {
    const ctx = { ...ctxOf(items, 'current'), api: async (u, o) => {
      if (o?.method === 'POST') { posts.push([u, o.body]); return { ok: true, outcome: 'recorded', item: { ...items[0], open: false, state: 'done' } }; }
      return ctxOf(items, 'current').api(u, o);
    } };
    const e = el();
    await needsPlace.main(e, { stream: 'all', layer: 'current', open: P }, ctx, new AbortController().signal);
    await e.listeners.click({ target: { closest: () => ({ disabled: false, dataset: { opt: P, q: 'permission', o: 'allow' } }) } });
    const answers = posts.filter(([u]) => String(u).includes('/api/places/needs/answer'));
    assert.equal(answers.length, 1, 'pressing the option sent the answer');
    assert.deepEqual(answers[0][1].choices, { permission: 'allow' });
  } finally { for (const [k, v] of Object.entries(prev)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
});

// The person's own words on a seat's prompt go to the agent they were talking to (Core's judging), not to the seat that asked: the
// answer said "Sent to dev-review." Its reply now says where they went, without the conversation's id, and the card says it in words.
test("words on a permission prompt: the reply names the conversation's agent as where they went, never the seat that asked", async () => {
  const words = 'Only if it skips the slow tests';
  const rows = [prompt()];
  const answered = { by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), place: 'studio', words, answeredAs: 'words', said: words };
  const d = daemon(rows, { nativeAnswer: true, post: async (p) => {
    if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    rows[0] = { ...rows[0], state: 'done', resolution: words, humanAnswers: { permission: { kind: 'typed-reply', text: words } }, answered };
    return { status: 200, body: { verb: 'answer', createdQitemId: 'qitem-runner-permission-words-d4e5f6a7', answer: { outcome: 'answered', unanswered: [], judging: true } } };
  } });
  const r = await answer(d, cfgOf(), { id: P, revision: 'rev-p1', text: words });
  assert.equal(r.code, 200); assert.equal(r.body.ok, true);
  assert.notEqual(r.body.sentTo, REVIEW, 'the seat that asked never got the words');
  assert.equal(r.body.toConversation, true, 'they went to the agent the person was talking to');
  assert.doesNotMatch(JSON.stringify(r.body), /conversation-0123456789ab/, "the conversation's id never reaches the page");
  const { sentToLine } = await import('../web/places/needs/index.mjs');
  assert.equal(sentToLine({ sentTo: r.body.sentTo, toConversation: r.body.toConversation }), ' Sent to the agent you were talking to.');
  assert.equal(sentToLine({ sentTo: REVIEW, sentWho: { kind: 'agent', address: REVIEW } }), ' Sent to dev-review.', 'any other answer: as before');
});

// Core says when the conversation's agent wasn't notified (its held messages are full): the words are queued, not yet seen. Studio carried
// only "Sent to the agent you were talking to.", so the person could wait out the window. The served answer and the receipt keep it.
test("words on a permission prompt whose agent wasn't notified: the answer and its receipt say so, and nothing else changes", async () => {
  const words = 'Only if it skips the slow tests';
  const rows = [prompt()];
  const answered = { by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), place: 'studio', words, answeredAs: 'words', said: words };
  const d = daemon(rows, { nativeAnswer: true, post: async (p) => {
    if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    rows[0] = { ...rows[0], state: 'done', resolution: words, humanAnswers: { permission: { kind: 'typed-reply', text: words } }, answered };
    return { status: 200, body: { verb: 'answer', createdQitemId: 'qitem-runner-permission-words-d4e5f6a7', answer: { outcome: 'answered', unanswered: [], judging: true, notNotified: true,
      message: "Your words were recorded and queued for your conversation with the team as qitem-runner-permission-words-d4e5f6a7, but its agent wasn't notified: too many messages are already waiting for it. Your words alone allowed or denied nothing." } } };
  } });
  const r = await answer(d, cfgOf(), { id: P, revision: 'rev-p1', text: words });
  assert.equal(r.code, 200); assert.equal(r.body.ok, true); assert.equal(r.body.outcome, 'recorded', 'still a recorded answer, never a failure');
  assert.equal(r.body.toConversation, true); assert.equal(r.body.notNotified, true, 'the served answer keeps the warning');
  assert.equal(r.body.decision, undefined, 'and no decision record');
  assert.doesNotMatch(JSON.stringify(r.body), /qitem-runner-permission-words/, "the queued row's id never reaches the page");
  const { sentToLine } = await import('../web/places/needs/index.mjs');
  assert.equal(sentToLine({ sentTo: r.body.sentTo, toConversation: r.body.toConversation, notNotified: r.body.notNotified }),
    " Queued for the agent you were talking to, but it wasn't notified: too many messages are already waiting for it.");
});

// Studio takes up to 4000 characters of the person's own words; History's line cut them at 1000 with no "…". Core keeps them whole.
test("History's line for words on a permission prompt shows all of the person's words, however long", async () => {
  const words = `Only if it skips the slow tests. ${'And keep the logs. '.repeat(120)}End.`;
  assert.ok(words.length > 1000 && words.length <= 4000);
  const { conversationAnsweredLine } = await import('../web/places/needs/filters.mjs');
  const { answeredOf } = await import('../server/places/needs.mjs');
  const card = { permission: { lead: 'dev-review asks to run:', command: 'npm test' }, asker: { kind: 'agent', name: 'dev-review', address: REVIEW },
    ask: { questions: prompt().humanQuestions, answers: { permission: { kind: 'typed-reply', text: words } } },
    answeredIn: answeredOf({ by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), place: 'studio', words, answeredAs: 'words', said: words }, { door: false, person: { entityId: 'maya' } }) };
  assert.ok(conversationAnsweredLine(card).includes(`“${words.trim()}”`), 'the whole of their words');
  const ended = { ...card, answeredIn: { ...card.answeredIn, ended: 'answered_in_terminal' } };
  assert.ok(conversationAnsweredLine(ended).includes(words.trim()), 'and when the prompt then ended');
});

// A seat's prompt asked of the person (its chosen answer owner), answered in their own words: Core hands the request to the receiving
// agent to judge (the asked row is handed off to it). The card said "Sent to dev-build." though the words went to that agent.
const OPERATOR = 'operator-agent@kernel';
/** The same invented daemon, with the attention item Core gives a person's own ask (not asked in a conversation). */
function personDaemon(rows, opts) {
  const d0 = daemon(rows, opts);
  const d = async (p) => {
    const r = await d0(p);
    if (r?.body?.items) for (const it of [...r.body.items, ...(r.body.detail?.item ? [r.body.detail.item] : [])]) {
      const row = rows.find((x) => `queue:${x.qitemId}` === it.id);
      if (row?.destinationSession === 'maya@external') { delete it.askedIn; if (['pending', 'in-progress'].includes(row.state)) it.answer = { verb: 'answer', actorSession: 'maya@external' }; }
    }
    return r;
  };
  d.post = d0.post; d.get = d; d.calls = d0.calls; return d;
}
const personPrompt = (over = {}) => prompt({ destinationSession: 'maya@external', tags: ['runner-permission', 'runner-permission-native:claude-code', 'permission-asked-by:chosen-person'], ...over });

test("words on a prompt asked of the person: the reply names the receiving agent the request went to, never the seat that asked", async () => {
  const words = 'Yes, but only inside docs/';
  const rows = [personPrompt()];
  const d = personDaemon(rows, { post: async (p) => {
    if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    rows[0] = { ...rows[0], state: 'handed-off', handedOffTo: OPERATOR, humanAnswers: { permission: { kind: 'typed-reply', text: words } } };
    return { status: 200, body: { verb: 'answer', answer: { outcome: 'answered', unanswered: [],
      message: `Your words on ${P} went to ${OPERATOR}, the receiving agent, which judges whether this exact action meets them.` } } };
  } });
  const r = await answer(d, cfgOf(), { id: P, revision: 'rev-p1', text: words });
  assert.equal(r.code, 200); assert.equal(r.body.ok, true);
  assert.equal(r.body.sentTo, OPERATOR, 'the receiving agent has the words');
  assert.equal(r.body.passedOn, true);
  const { sentToLine } = await import('../web/places/needs/index.mjs');
  assert.equal(sentToLine({ sentTo: r.body.sentTo, passedOn: true, judge: true }), ' Sent to operator-agent to judge.');
  assert.equal(sentToLine({ sentTo: OPERATOR, passedOn: true }), ' Sent to operator-agent to decide.', 'a pick passed on to decide');
});

// A team's ordinary question (not a permission prompt) answered in the person's own words: the card showed only "Answered in your words."
// and Your replies didn't count it. The card says their words, and Your replies lists them; a permission prompt's words stay its own path.
test("an ordinary question answered in the person's words: the card shows them, and Your replies counts them once", async () => {
  const words = 'Push after the demo, not before';
  const rows = [question()];
  const d = daemon(rows, { post: async (p) => {
    if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    rows[0] = { ...rows[0], state: 'done', resolution: words, answered: { by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), place: 'studio', words } };
    return { status: 200, body: { verb: 'answer', createdQitemId: 'qitem-reply-0001', answer: { outcome: 'answered', unanswered: [] } } };
  } });
  const cfg = cfgOf();
  const r = await answer(d, cfg, { text: words });
  assert.equal(r.code, 200); assert.equal(r.body.ok, true);
  const again = await answer(d, cfg, { text: words });   // the same operation sent again
  assert.equal(again.body.ok, true);
  const sent = await call('sent', d, cfg);
  assert.equal(sent.body.known, true);
  assert.deepEqual(sent.body.items.map((x) => [x.id, x.kind, x.preview]), [[Q, 'answer', words]], 'once, with their words');
  const { answerWords } = await import('../web/places/needs/index.mjs');
  assert.equal(answerWords({ ask: {} }, { text: `  ${words}  ` }), `Your answer: “${words}”.`);
  assert.equal(answerWords({ permission: { command: 'npm test' }, ask: {} }, { text: words }), 'Answered in your words.', "a permission prompt's card keeps its own line");
  // A permission prompt's words aren't listed as a reply.
  const prows = [personPrompt()];
  const pd = personDaemon(prows, { post: async (p) => {
    if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    prows[0] = { ...prows[0], state: 'handed-off', handedOffTo: OPERATOR, humanAnswers: { permission: { kind: 'typed-reply', text: words } } };
    return { status: 200, body: { verb: 'answer', answer: { outcome: 'answered', unanswered: [] } } };
  } });
  const pcfg = cfgOf();
  assert.equal((await answer(pd, pcfg, { id: P, revision: 'rev-p1', text: words, operationId: 'op-perm-0001' })).body.ok, true);
  assert.deepEqual((await call('sent', pd, pcfg)).body.items, []);
});

// A retried or checked answer (its first send unconfirmed: Core recorded it, but the reply never came back) was confirmed with a receipt
// of its own: own words on a seat's prompt read "Sent to dev-review." though they went to the conversation's agent, "wasn't notified" and
// "passed on" were lost, and a reply only the retry confirmed never reached Your replies. The first send and the retry now share one
// receipt rule, and the retry confirms without sending the words again.
const actions = (d) => d.calls.posts.filter((x) => x.path === '/api/mission-control/action');
/** A daemon whose first answer is recorded (close() runs) but whose reply never arrives (a 503): the page's retry then finds it closed. */
const lostReply = (rows, close, opts = {}) => daemon(rows, { ...opts, post: async (p) => {
  if (p !== '/api/mission-control/action') return { status: 201, body: {} };
  close(); return { status: 503, body: null };
} });

test("control: retried words on a seat's prompt keep the first send's receipt: to the conversation's agent, not notified, and nothing sent twice", async () => {
  const words = 'Only if it skips the slow tests';
  const rows = [prompt()];
  const d = lostReply(rows, () => { rows[0] = { ...rows[0], state: 'done', resolution: words, humanAnswers: { permission: { kind: 'typed-reply', text: words } },
    answered: { by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), place: 'studio', words, answeredAs: 'words', said: words, notNotified: true } }; }, { nativeAnswer: true });
  const cfg = cfgOf();
  const first = await answer(d, cfg, { id: P, revision: 'rev-p1', text: words });
  assert.equal(first.body.outcome, 'unknown', 'the first reply was lost');
  const retry = await answer(d, cfg, { id: P, revision: 'rev-p1', text: words });
  assert.equal(retry.code, 200); assert.equal(retry.body.ok, true); assert.equal(retry.body.outcome, 'already');
  assert.equal(retry.body.sentTo, null, 'never "Sent to dev-review"');
  assert.equal(retry.body.toConversation, true, 'to the agent the person was talking to');
  assert.equal(retry.body.notNotified, true, "and that agent wasn't notified, from Core's record");
  assert.equal(actions(d).length, 1, 'the words were sent once');
  const { sentToLine } = await import('../web/places/needs/index.mjs');
  assert.equal(sentToLine({ sentTo: retry.body.sentTo, toConversation: retry.body.toConversation, notNotified: retry.body.notNotified }),
    " Queued for the agent you were talking to, but it wasn't notified: too many messages are already waiting for it.");
  assert.deepEqual((await call('sent', d, cfg)).body.items, [], "a permission prompt's words aren't one of Your replies");
});

test("control: retried words on a prompt asked of the person, handed to its receiving agent, keep 'passed on'; nothing sent twice", async () => {
  const words = 'Yes, but only inside docs/';
  const rows = [personPrompt()];
  const d0 = personDaemon(rows, {});
  const d = async (p) => d0(p);
  d.get = d; d.calls = d0.calls;
  d.post = async (p, b) => { d0.calls.posts.push({ path: p, body: b }); if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    rows[0] = { ...rows[0], state: 'handed-off', handedOffTo: OPERATOR, humanAnswers: { permission: { kind: 'typed-reply', text: words } }, resolution: words,
      answers: [{ qitemId: 'qitem-20261208031700-a1b2c3d4', by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), text: words }] };
    return { status: 503, body: null }; };
  const cfg = cfgOf();
  assert.equal((await answer(d, cfg, { id: P, revision: 'rev-p1', text: words })).body.outcome, 'unknown');
  const retry = await answer(d, cfg, { id: P, revision: 'rev-p1', text: words });
  const { holdsAnswer } = await import('../web/places/needs/index.mjs');
  assert.ok(retry.body.ok === true || (retry.body.outcome === 'changed' && retry.body.item?.open === false && holdsAnswer(retry.body.item, { text: words })), 'the page reads it as landed');
  assert.equal(retry.body.sentTo, OPERATOR, 'the receiving agent has the words');
  assert.equal(retry.body.passedOn, true);
  assert.equal(actions(d).length, 1, 'sent once');
});

test("control: an ordinary question's words that only the retry confirms are one of Your replies, once, and aren't sent again", async () => {
  const words = 'Push after the demo, not before';
  // In the person's conversation.
  const rows = [question()];
  const d = lostReply(rows, () => { rows[0] = { ...rows[0], state: 'done', resolution: words, answered: { by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), place: 'studio', words } }; });
  const cfg = cfgOf();
  assert.equal((await answer(d, cfg, { text: words })).body.outcome, 'unknown');
  const retry = await answer(d, cfg, { text: words });
  assert.equal(retry.body.ok, true); assert.equal(retry.body.outcome, 'already');
  assert.equal(retry.body.sentTo, SEAT, 'to the seat that asked');
  await answer(d, cfg, { text: words });   // checked again
  assert.deepEqual((await call('sent', d, cfg)).body.items.map((x) => [x.id, x.kind, x.preview]), [[Q, 'answer', words]], 'once, with their words');
  assert.equal(actions(d).length, 1, 'sent once');
  // Asked of the person directly (not in a conversation).
  const prow = [question({ destinationSession: 'maya@external', humanQuestions: OPTIONS, humanAnswers: {} })];
  const pd = personDaemon(prow, { post: async (p) => {
    if (p !== '/api/mission-control/action') return { status: 201, body: {} };
    prow[0] = { ...prow[0], state: 'done', resolution: words, humanAnswers: { q1: { kind: 'typed-reply', text: words } },
      answers: [{ qitemId: 'qitem-20261208031700-a1b2c3d4', by: 'maya@external', at: at('2026-12-08T03:17:00.000Z'), text: words }] };
    return { status: 503, body: null };
  } });
  const pcfg = cfgOf();
  assert.equal((await answer(pd, pcfg, { text: words })).body.outcome, 'unknown');
  const pr = await answer(pd, pcfg, { text: words });
  const { holdsAnswer } = await import('../web/places/needs/index.mjs');
  assert.ok(pr.body.outcome === 'changed' && pr.body.item?.open === false && holdsAnswer(pr.body.item, { text: words }), 'the page reads it as landed');
  assert.equal(pr.body.sentTo, SEAT, "the first send's receipt");
  assert.deepEqual((await call('sent', pd, pcfg)).body.items.map((x) => [x.id, x.kind, x.preview]), [[Q, 'answer', words]], 'one of Your replies');
  assert.equal(actions(pd).length, 1, 'sent once');
});

// The sidebar reads Your replies' count only while it has none (repliesCount null). An answer in the person's own words cleared only the
// pending read, so the count it had stayed, one short, until a reload. It now reads the count again on the next sidebar draw, for an answer
// the page confirms on its first send or finds landed on a retry.
test("control: after an answer in the person's own words, the sidebar reads Your replies' count again and shows the new one", async () => {
  const words = 'Push after the demo, not before';
  const d = daemon([question()]), cfg = cfgOf();
  const items = (await call('items', d, cfg)).body.items;
  let replies = [], sentReads = 0;
  const prev = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: '/needs', search: '' }; globalThis.CSS = { escape: (s) => s };
  try {
    const base = ctxOf(items, 'current');
    const ctx = { ...base, refreshSidebar: async () => {}, api: async (u, o) => {
      if (String(u).startsWith('/api/places/needs/sent')) { sentReads++; return { known: true, items: replies }; }
      if (o?.method === 'POST') { replies = [{ id: Q, kind: 'answer', preview: words }]; return { ok: true, outcome: 'recorded', sentTo: SEAT, item: { ...items[0], open: false, state: 'done' } }; }
      const r = await base.api(u, o); return { ...r, counts: { current: items.length, later: 1, withdrawn: 0 } };
    } };
    const side = async () => { const s = el(); await needsPlace.sidebar(s, { stream: 'all', layer: 'current', open: '' }, ctx, new AbortController().signal);
      for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); return s.innerHTML; };
    const repliesRow = (h) => /data-key="replies"[\s\S]*?<\/a>/.exec(h)?.[0] ?? '';
    assert.match(repliesRow(await side()), /or-tree-count">0</, 'none yet');
    const e = fakeEl({ innerHTML: '', listeners: {}, contains: () => true, querySelector: (q) => (String(q).startsWith('textarea[data-own=') ? { value: words } : null), addEventListener(t, fn) { this.listeners[t] = fn; } });
    await needsPlace.main(e, { stream: 'all', layer: 'current', open: Q }, ctx, new AbortController().signal);
    await e.listeners.click({ target: { closest: (q) => (String(q).includes('data-decide') || q === '[data-decide]' || String(q).includes('button') ? { disabled: false, dataset: { decide: Q } } : null) } });
    const reads = sentReads;
    assert.match(repliesRow(await side()), /or-tree-count">1</, 'the new count');
    assert.equal(sentReads, reads + 1, 'read again once');
  } finally { for (const [k, v] of Object.entries(prev)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
});

// The retry's 409 carries the first send's receipt; ctx.api (web/shell/api.mjs) kept only a fixed list of a refused answer's fields and
// dropped it, so the card said "Answered" with no "Sent to … to judge." line. Through the real api(), as the page meets it.
test("control: through the page's own api(), a retried answer's 409 receipt reaches the card: 'Sent to operator-agent to judge.'", async () => {
  const words = 'Yes, but only inside docs/';
  const d = personDaemon([personPrompt()], {}), cfg = cfgOf();
  const items = (await call('items', d, cfg)).body.items;
  const realFetch = globalThis.fetch;
  const prev = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}), cookie: '' }; globalThis.location = { pathname: '/needs', search: '' }; globalThis.CSS = { escape: (s) => s };
  try {
    const { api } = await import('../web/shell/api.mjs');
    const landed = { ...items[0], open: false, state: 'done', ask: { ...items[0].ask, recorded: { text: words } } };
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, outcome: 'changed', why: 'This is answered now.', item: landed, sentTo: OPERATOR, passedOn: true }),
      { status: 409, headers: { 'content-type': 'application/json' } });
    const r = await api('/api/places/needs/answer', { method: 'POST', body: {} });
    assert.equal(r.sentTo, OPERATOR, "api() keeps the 409's receipt"); assert.equal(r.passedOn, true);
    const base = ctxOf(items, 'current');
    const ctx = { ...base, refreshSidebar: async () => {}, api: async (u, o) => (o?.method === 'POST' ? api(u, o) : base.api(u, o)) };
    const e = fakeEl({ innerHTML: '', listeners: {}, contains: () => true, querySelector: (q) => (String(q).startsWith('textarea[data-own=') ? { value: words } : null), addEventListener(t, fn) { this.listeners[t] = fn; } });
    await needsPlace.main(e, { stream: 'all', layer: 'current', open: P }, ctx, new AbortController().signal);
    await e.listeners.click({ target: { closest: (q) => (String(q).includes('data-decide') || q === '[data-decide]' || String(q).includes('button') ? { disabled: false, dataset: { decide: P } } : null) } });
    for (let n = 0; n < 20; n++) await new Promise((res) => setImmediate(res));
    assert.match(e.innerHTML, /Sent to operator-agent to judge\./, 'the card says where the words went');
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
  }
});
