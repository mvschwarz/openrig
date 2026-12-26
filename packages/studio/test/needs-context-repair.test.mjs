// After Accept on a context repair card, Needs you says what Core did (fixed, changed, or not applied and why) and links to what the agent
// is told now, instead of "Sent to daemon".
import test from 'node:test'; import assert from 'node:assert/strict';
import { repairReceipt } from '../server/places/needs.mjs';
import { REPAIR_WORDS } from '../web/places/needs/index.mjs';

const ID = '0123456789abcdef';
const row = (answers) => ({ tags: [`context-repair:${ID}`], humanAnswers: answers });
const repair = (extra) => ({ id: ID, session: 'dev-build@starter', file: '/w/seat/CLAUDE.md', line: 2, after: 'Read notes/PLAN.md first.', ...extra });
const daemonOf = (...bodies) => { let n = 0; return async (p) => { assert.equal(p, `/api/context/repairs/${ID}`); const b = bodies[Math.min(n++, bodies.length - 1)]; return b ? { status: 200, body: b } : { status: 404, body: null }; }; };
const now = () => new Date().toISOString();

test('an applied repair whose gap is gone reads "Fixed", with the line as it reads now and the way to the agent', async () => {
  const r = await repairReceipt(daemonOf(repair({ applied: { at: now(), by: 'pat@external', gone: true } })), row({ repair: 'accept' }), null);
  assert.deepEqual(r, { id: ID, seat: 'dev-build@starter', file: 'CLAUDE.md', line: 2, after: 'Read notes/PLAN.md first.', outcome: 'fixed' });
  assert.equal(REPAIR_WORDS.chip.fixed, 'Fixed');
  assert.equal(REPAIR_WORDS.fixed(r), 'CLAUDE.md line 2 now reads “Read notes/PLAN.md first.” Checked again: that gap is gone.');
  assert.equal(REPAIR_WORDS.see('dev-build'), 'See what dev-build is told →');
  assert.equal(REPAIR_WORDS.fixed({ ...r, after: 'See @docs/a.md' }), 'CLAUDE.md line 2 now reads “See @docs/a.md”. Checked again: that gap is gone.');
});

test('applied but still found says so; not applied gives Core\'s reason and that nothing changed', async () => {
  assert.equal((await repairReceipt(daemonOf(repair({ applied: { at: now(), by: null, gone: false } })), row({ repair: 'accept' }), null)).outcome, 'changed');
  const refused = await repairReceipt(daemonOf(repair({ refused: { at: now(), code: 'changed', message: '/w/seat/CLAUDE.md changed after the check read it, so this repair wasn\'t applied. Run the check again.' } })), row({ repair: 'accept' }), null);
  assert.equal(refused.outcome, 'refused');
  assert.equal(REPAIR_WORDS.chip.refused, 'Not applied');
  assert.equal(REPAIR_WORDS.refused(refused), 'CLAUDE.md was edited after the check, so it was left alone. Check again.', 'no contradiction, the file by its name');
  assert.equal(REPAIR_WORDS.refused({ code: 'not_allowed', why: 'This repair can\'t change /a/b/CULTURE.md. It is a link; a repair doesn\'t write through links.' }),
    'This repair can\'t change CULTURE.md. It is a link; a repair doesn\'t write through links. Nothing changed.');
  assert.equal(REPAIR_WORDS.chip.changed, 'Not fixed yet');
});

test('the apply landing a moment after the answer is still seen', async () => {
  const r = await repairReceipt(daemonOf(repair({}), repair({ applied: { at: now(), by: null, gone: true } })), row({ repair: 'accept' }), null);
  assert.equal(r.outcome, 'fixed');
});

test('no receipt for Not now, another card, another machine, or an old outcome from an earlier card', async () => {
  const applied = repair({ applied: { at: now(), by: null, gone: true } });
  assert.equal(await repairReceipt(daemonOf(applied), row({ repair: 'not-now' }), null), null);
  assert.equal(await repairReceipt(daemonOf(applied), { tags: ['studio-ask'] }, null), null);
  assert.equal(await repairReceipt(daemonOf(applied), row({ repair: 'accept' }), 'other-mac'), null);
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  assert.equal(await repairReceipt(daemonOf(repair({ refused: { at: old, message: 'x' } })), row({ repair: 'accept' }), null), null);
  assert.equal(await repairReceipt(daemonOf(repair({ applied: { at: old, by: null, gone: true } })), row({ repair: 'accept' }), null), null);
});

import { toItem } from '../server/places/lib/items.mjs';
import { recordFromAnswer } from '../server/places/lib/decision-from-answer.mjs';
import { fromWords } from '../web/places/needs/index.mjs';
import { markdown } from '../web/shell/markdown.mjs';

test('a repair card is its own kind of item: no team Decision is saved for its answer, and OpenRig asks it by name', async () => {
  const it = toItem({ qitemId: 'qitem-20261224160000-0123456789abcdef', state: 'pending', destinationSession: 'pat@external', sourceSession: 'daemon@kernel', summary: 'Fix a dead link in what dev-build is told?',
    humanIntent: 'decision', humanQuestions: [{ id: 'repair', question: 'Apply it?', options: [{ id: 'accept', label: 'Accept and apply it' }, { id: 'not-now', label: 'Not now' }] }], tags: [`context-repair:${ID}`] });
  assert.equal(it.contextRepair, ID);
  let wrote = 0;
  const daemon = async () => { wrote++; return { status: 200, body: {} }; };
  for (const choice of ['accept', 'not-now']) assert.deepEqual(await recordFromAnswer(daemon, { it, choices: { repair: choice }, person: { entityId: 'pat' }, name: 'Pat', actor: 'pat@external' }), { ok: false, why: 'not a decision' });
  assert.equal(wrote, 0, 'nothing written to Decisions');
  assert.equal(fromWords(it.from), 'OpenRig');
});

test('a diff in a card reads as its lines, removed in red and added in green, without the patch header', async () => {
  const out = await markdown('```diff\n-Read docs/PLAN.md.\n+Read notes/PLAN.md.\n```', { ctx: { href: () => '#', api: async () => ({}) } });
  assert.match(out, /<pre class="md-diff"><code><span class="del">-Read docs\/PLAN\.md\.<\/span>\n<span class="add">\+Read notes\/PLAN\.md\.<\/span>/);
});

test('Build\'s read of #5440: a repair card draws no Decline, its receipt names the agent as Studio does, and OpenRig\'s sender is named once per side', async () => {
  const { readFileSync } = await import('node:fs');
  const web = readFileSync(new URL('../web/places/needs/index.mjs', import.meta.url), 'utf8');
  assert.match(web, /!promptPick && !i\.contextRepair \? html`<button class="or-act nd-withdraw"/, 'no Decline button on a repair card');
  assert.match(web, /!promptPick && !i\.contextRepair \? html`<div class="withdraw"/, 'no reason box either');
  assert.match(web, /REPAIR_WORDS\.see\(nameIn\(\{ kind: "agent", address: r\.seat \}, pageNamed, r\.seat\.split\("@"\)\[0\]\)\)/);
  assert.equal((web.match(/"daemon@kernel"/g) ?? []).length, 1, 'one named constant in the page');
  const server = readFileSync(new URL('../server/places/needs.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /"daemon@kernel"/);
  const told = readFileSync(new URL('../web/places/agents/told.mjs', import.meta.url), 'utf8');
  assert.match(told, /rep\.effectAt \? rep\.effectAt === "next-start" : rep\.file === r\.guidanceFile/, 'Core\'s effectAt decides the line');
  assert.doesNotMatch(told, /hasn't started it yet/);
});

test('a refusal newer than an earlier application is the answer: "Not applied", never "Fixed"; the newer application wins the other way', async () => {
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const refusedLater = await repairReceipt(daemonOf(repair({ applied: { at: ago(30_000), by: null, gone: true }, refused: { at: ago(1_000), code: 'changed', message: 'x' } })), row({ repair: 'accept' }), null);
  assert.equal(refusedLater.outcome, 'refused');
  const appliedLater = await repairReceipt(daemonOf(repair({ applied: { at: ago(1_000), by: null, gone: true }, refused: { at: ago(30_000), code: 'changed', message: 'x' } })), row({ repair: 'accept' }), null);
  assert.equal(appliedLater.outcome, 'fixed');
});

test('a record that couldn\'t be kept: Core\'s words as they are, never "Nothing changed." added to them', () => {
  const kept = REPAIR_WORDS.refused({ code: 'not_recorded', why: 'This repair\'s record couldn\'t be kept (disk full), and its change couldn\'t be taken back (the file changed after this repair wrote it): line 2 of /w/seat/CLAUDE.md has the repaired text.' });
  assert.equal(kept, 'This repair\'s record couldn\'t be kept (disk full), and its change couldn\'t be taken back (the file changed after this repair wrote it): line 2 of CLAUDE.md has the repaired text.');
  const back = REPAIR_WORDS.refused({ code: 'not_recorded', why: 'This repair\'s record couldn\'t be kept (disk full), so its change was taken back. Nothing changed.' });
  assert.equal(back, 'This repair\'s record couldn\'t be kept (disk full), so its change was taken back. Nothing changed.', 'said once');
  const already = REPAIR_WORDS.refused({ code: 'not_recorded', why: 'The change was already in /w/seat/CLAUDE.md, but its record couldn\'t be kept (disk full), so undo can\'t find it.' });
  assert.doesNotMatch(already, /Nothing changed/);
});
