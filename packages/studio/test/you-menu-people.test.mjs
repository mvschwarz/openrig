// The You menu tells loading, failed (with Try again) and a truly empty list apart, never "Core lists nobody to choose from
// yet." while it loads or when its read fails.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import { peopleOutcome, PEOPLE_WORDS } from '../web/shell/people.mjs';
const SHELL = fs.readFileSync(new URL('../web/shell/app.mjs', import.meta.url), 'utf8');

test('an answer with people is a list; an answer with an empty list and no reason is truly empty', () => {
  const people = [{ id: 'cus-example0000002', name: 'Sam' }, { id: 'alex-qa', name: 'Alex (QA)' }];
  assert.deepEqual(peopleOutcome({ people, person: 'cus-example0000002', source: 'chosen' }), { state: 'ok', people });
  assert.deepEqual(peopleOutcome({ people: [] }), { state: 'ok', people: [] });
});

test('every way the read can fail is failed, never "nobody"', () => {
  for (const r of [
    { ok: false, status: 403, why: 'Sign in to this machine first.' },   // the door
    { ok: false, status: 0, why: "This machine isn't answering." },      // no answer
    { ok: true },                                                          // a page instead of data (api() can't parse it)
    { people: [], why: "Core's list of people couldn't be read." },      // the host couldn't read Core
    null,
  ]) assert.equal(peopleOutcome(r).state, 'failed', JSON.stringify(r));
});

test("the menu shows Studio's words for each state, and Core's name is gone from the empty line", async () => {
  assert.equal(PEOPLE_WORDS.loading, 'Finding the people on this machine…');
  assert.equal(PEOPLE_WORDS.failed, "Couldn't load the people on this machine.");
  assert.equal(PEOPLE_WORDS.empty, 'No one is set up on this machine yet.');
  assert.ok(!SHELL.includes('Core lists nobody'));
  // The rows are in the account menu itself, drawn by frame.mjs peopleHtml.
  const { peopleHtml } = await import('../web/shell/frame.mjs');
  assert.match(peopleHtml({ state: 'loading' }), /Finding the people on this machine…/, 'loading has its own line');
  assert.match(peopleHtml({ state: 'failed' }), /Couldn&#39;t load the people on this machine\.<\/p><button role="menuitem" type="button" data-people-retry="1">Try again<\/button>/, 'failed has its line and a Try again button');
  assert.match(peopleHtml({ state: 'ok', people: [] }), /No one is set up on this machine yet\./);
  assert.ok(SHELL.includes('if (t.dataset.peopleRetry) { loadPeople(); drawYouMenu(); return; }'), 'Try again reads again');
  assert.ok(SHELL.includes('if (seq !== peopleSeq) return;'), 'a late answer never overwrites a newer one');
});

test("two people with one name read apart: their email where the host sends it, else their id; a unique name has no line under it", async () => {
  const { personSub } = await import('../web/shell/people.mjs');
  const { peopleHtml } = await import('../web/shell/frame.mjs');
  const dees = [{ id: 'dee', name: 'Dee' }, { id: 'dee2', name: 'Dee' }, { id: 'sam', name: 'Sam' }];
  const ids = { ids: true };   // a viewer the host tells who's bound (it sends their emails too)
  assert.equal(personSub(dees[0], dees, ids), 'dee'); assert.equal(personSub(dees[1], dees, ids), 'dee2');
  assert.equal(personSub(dees[2], dees, ids), '', 'a unique name: nothing under it');
  assert.equal(personSub({ id: 'sam', name: 'Sam', email: 'sam@example.com' }, dees), 'sam@example.com', 'an email the host sent is shown, as on the People page');
  assert.equal(personSub({ id: 'x', name: ' dee ' }, [{ name: 'Dee' }, { name: ' dee ' }], ids), 'x', 'names compare as people read them');
  const h = peopleHtml({ state: 'ok', people: dees, cur: 'dee', source: 'chosen', ids: true });
  assert.match(h, /data-person="dee"[^>]*><span class="st-mgrow">Dee<small>dee<\/small>/);
  assert.match(h, /data-person="dee2"[^>]*><span class="st-mgrow">Dee<small>dee2<\/small>/);
  assert.match(h, /data-person="sam"[^>]*><span class="st-mgrow">Sam<\/span>/, 'Sam has no line under the name');

  // A reviewer is sent no emails, and a colleague's id carries their email's local part: no id under the name.
  assert.equal(personSub(dees[0], dees), '', 'no ids unless asked'); assert.equal(personSub(dees[1], dees, { ids: false }), '');
  const r = peopleHtml({ state: 'ok', people: dees, cur: 'dee' });
  assert.doesNotMatch(r, /<small>dee2?<\/small>/, 'the menu shows no id to a viewer without emails');
  const { peopleOutcome } = await import('../web/shell/people.mjs');
  assert.ok(peopleOutcome({ people: dees, boundEmails: [] }).bound, 'the host sends boundEmails (even empty) exactly when it may show emails');
  assert.equal(peopleOutcome({ people: dees }).bound, undefined, 'and leaves it out for a reviewer');
});
