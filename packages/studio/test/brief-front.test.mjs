// The old JSON editions, read on Home (the Press) as older pieces: the edition format's two optional fields (standfirst, lead), a daily
// edition drawn as its day's front page (the lead story first), a team file drawn as a post, and times that name their day. The
// read state and derived standfirst were retired with Home's old page (no read state; the needs line went too).
// Invented editions.
import test from 'node:test'; import assert from 'node:assert/strict';
import { parseEdition } from '../server/places/lib/briefing.mjs';
import { olderFront, olderPost, olderJournal, clockOf } from '../web/places/home/older.mjs';
import { toHtml } from './browser/tpl-string.mjs';
const validEdition = (j, name) => parseEdition(JSON.stringify(j), name);   // the file's text, as Home reads it
const ctx = { href: (t) => (t.work ? `/work/${Object.keys(t.work)[0]}/${Object.values(t.work)[0]}` : t.needs ? `/needs?open=${t.needs.open}` : '/') };

const base = (x = {}) => ({ schema: 'openrig.studio-briefing.v1', id: '2026-11-23-r1', date: '2026-11-23', revision: 1, kind: 'daily', title: 'Today', author: 'lead@team', writtenAt: '2026-11-23T07:00:00Z',
  sections: [{ id: 's1', workstream: null, author: 'lead@team', headline: 'One' }, { id: 's2', workstream: 'ws1', author: 'lead@team', headline: 'Two', atRisk: 'Late.' }], ...x });

test('the edition format: an optional standfirst and lead: true on at most one section', () => {
  const ok = validEdition(base({ standfirst: 'From the lead.', sections: [{ id: 's1', workstream: null, author: 'lead@team', headline: 'One', lead: true }] }), '2026-11-23-r1.json');
  assert.equal(ok.edition.standfirst, 'From the lead.'); assert.equal(ok.edition.sections[0].lead, true);
  const two = validEdition(base({ sections: [{ id: 'a', workstream: null, author: 'lead@team', headline: 'A', lead: true }, { id: 'b', workstream: null, author: 'lead@team', headline: 'B', lead: true }] }), '2026-11-23-r1.json');
  assert.ok(two.invalid?.some((w) => /only one section can lead/.test(w)));
  assert.ok(validEdition(base({ standfirst: 'x'.repeat(301) }), '2026-11-23-r1.json').invalid?.some((w) => /standfirst/.test(w)));
  assert.equal(validEdition(base(), '2026-11-23-r1.json').edition.standfirst, null);
});

test('a daily edition as its day\'s front page: the lead story first (the marked one, else the first), each workstream opening its journal when that day has one', () => {
  const e = validEdition(base(), '2026-11-23-r1.json').edition;
  const h = toHtml(olderFront(e, { date: e.date, streams: [{ id: 'ws1', name: 'Booking' }], journals: new Set(['ws1']) }, ctx));
  assert.match(h, /<article class="flead" id="sec-s1">.*Across workstreams · Lead story.*One/s);
  assert.match(h, /<a class="lnkin" href="\/home\/2026-11-23\/journals\/ws1">Two<\/a>/);
  assert.match(h, /<span class="chip wait">at risk<\/span>/);
  const marked = toHtml(olderFront({ ...e, sections: [e.sections[0], { ...e.sections[1], lead: true }] }, { date: e.date, streams: [], journals: new Set() }, ctx));
  assert.match(marked, /<article class="flead" id="sec-s2">/);
  assert.doesNotMatch(marked, /journals\/ws1/, 'no journal that day: no link');
  // The front page's old words are gone: no needs line, no Headlines only, no "edition".
  for (const w of ['waiting on you', 'Headlines only', 'edition', 'Edition', 'stories read']) assert.ok(!h.includes(w), w);
  assert.match(toHtml(olderFront({ ...e, standfirst: 'The lead\'s own.' }, { date: e.date }, ctx)), /<p class="fstand">The lead's own\.<\/p>/);
  assert.doesNotMatch(h, /fstand/, 'no standfirst written: none derived');
});

test('an older edition names the kernel\'s members by their names ("Advisor", "Operator"), as the roster does', () => {
  const e = validEdition(base({ author: 'advisor-lead@kernel', sections: [{ id: 's1', workstream: null, author: 'operator-agent@kernel', headline: 'One' }] }), '2026-11-23-r1.json').edition;
  const h = toHtml(olderFront(e, { date: e.date }, ctx));
  assert.match(h, /Written by Advisor and Operator/);
  assert.doesNotMatch(h, /advisor-lead|operator-agent/);
  const j = toHtml(olderJournal({ title: 'Launch', date: '2026-12-04', author: 'operator-agent@kernel', sections: [] }, {}, ctx));
  assert.match(j, /Written by Operator/);
  assert.match(toHtml(olderFront(validEdition(base(), '2026-11-23-r1.json').edition, { date: '2026-11-23' }, ctx)), /Written by lead/, 'anyone else: the seat');
});

test('a team file as a post, line by line with each line\'s links; a workstream edition as a journal whose stories open the team posts', () => {
  const dg = { team: 'app-team', label: 'App team', date: '2026-12-04', by: 'builder@demo', at: '2026-12-04T17:54:46Z',
    lines: [{ who: 'builder@demo', at: '2026-12-04T17:00:00Z', what: 'Shipped [the address book](mention:1).', links: [{ kind: 'url', target: 'https://example.com/pr/1', text: 'The change', resolved: { href: 'https://example.com/pr/1', host: 'example.com' } }] }] };
  const h = toHtml(olderPost(dg, ctx));
  assert.match(h, /<h2 class="fhead">App team<\/h2>/);
  assert.match(h, /By builder · 1 agent/);
  assert.match(h, /Shipped <a class="lnkin" href="https:\/\/example\.com\/pr\/1" target="_blank" rel="noopener">the address book<\/a>/);
  assert.doesNotMatch(h, /digest|Digest/);
  const we = { title: 'Launch', date: '2026-12-04', author: 'coord@demo', writtenAt: '2026-12-04T18:00:00Z', digests: [{ team: 'app-team', date: '2026-12-04', revision: 1 }],
    sections: [{ id: 'c', headline: 'Checkout passed', mentions: [], digest: { team: 'app-team', date: '2026-12-04' } }] };
  const j = toHtml(olderJournal(we, { 'app-team': { label: 'App team', link: '/home/2026-12-04/posts/team-app-team' } }, ctx));
  assert.match(j, /<a class="lnk" href="\/home\/2026-12-04\/posts\/team-app-team">From the App team post →<\/a>/);
  assert.match(j, /from 1 team/);
});

// A California reader: a digest written 06:40Z on Jan 14 read "Mon, Jan 14 10:40 PM", a day late, and its
// lines' bare times read as that evening. A time on another local day than the digest's or edition's own date names its day.
test('times name their day when the reader\'s local day differs from the digest\'s or edition\'s date', () => {
  const tz = process.env.TZ; process.env.TZ = 'America/Los_Angeles';
  try {
    assert.match(clockOf('2030-01-14T06:40:00Z', '2030-01-14'), /^Sun 10:40\sPM$/);
    assert.match(clockOf('2030-01-14T20:00:00Z', '2030-01-14'), /^12:00\sPM$/, 'the same local day: the time alone');
    assert.match(clockOf('2030-01-14T06:40:00Z'), /^10:40\sPM$/, 'no day given: the time alone');
    assert.equal(clockOf('not a time', '2030-01-14'), '');
  } finally { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
});
