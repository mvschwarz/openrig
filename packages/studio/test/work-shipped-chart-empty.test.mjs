// An empty Work shipped chart is a heading and one line. The chart moved
// to Work with the trust chart when Home became the Press; the needs line it once sat beside ("and N more →") was retired.
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import { NOTHING_SHIPPED } from '../web/places/work/trust.mjs';
const TRUST = fs.readFileSync(new URL('../web/places/work/trust.mjs', import.meta.url), 'utf8');

test('an empty Work shipped chart is its heading and one line, never an empty axis', () => {
  assert.equal(NOTHING_SHIPPED, 'Nothing shipped in the last 7 days.');
  assert.ok(TRUST.includes('shp?.known && !shp.perDay.some((d) => d.n) ?') && TRUST.includes('<b>Work shipped</b></figcaption><p class="sub">${NOTHING_SHIPPED}</p>'), "the big chart's empty axis is a line");
});
