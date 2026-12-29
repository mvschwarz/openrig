// The work-in-progress line: the top of every Studio page until launch, the same
// words as app.openrig.ai, quiet, hidden for the session by its ×. One switch, removed at launch: WORK_IN_PROGRESS in web/shell/wip.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { WORK_IN_PROGRESS, WIP_WORDS, WIP_KEY, wipBand } from "../web/shell/wip.mjs";
const src = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("the words are the agreed ones, the same as app.openrig.ai's; on until launch; off draws nothing", () => {
  assert.equal(WIP_WORDS.line, "OpenRig is still a work in progress, so expect some disruptions while we build it.");
  assert.equal(WIP_WORDS.short, "A work in progress: expect some disruptions.");
  assert.equal(WIP_WORDS.hide, "Hide for now");
  assert.equal(WORK_IN_PROGRESS, false, "off at launch (the public 0.8.0 Studio)");
  assert.equal(wipBand(), "", "so no band is drawn");
  assert.equal(wipBand(false), "");
  assert.match(wipBand(true), /^<div class="wip-line" role="note" data-wip><span class="wip-long">OpenRig is still[^<]+<\/span><span class="wip-short">A work in progress[^<]+<\/span><button type="button" class="wip-hide" data-wip-hide aria-label="Hide for now"/);
});

test("hidden for the session once its × is pressed (sessionStorage), and the shell slots it above the page beside its other bands", () => {
  const store = new Map(); globalThis.sessionStorage = /** @type {any} */ ({ getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) });
  try { store.set(WIP_KEY, "1"); assert.equal(wipBand(true), "", "hidden this session"); } finally { delete globalThis.sessionStorage; }
  assert.match(src("web/shell/app.mjs"), /<div slot="sidebar" class="vside"><\/div>\$\{wipBand\(\)\}\$\{updateBand\(\)\}/);
  assert.match(src("web/shell/app.mjs"), /\ninstallWip\(\);/);
  const css = src("web/shell/studio.css");
  assert.match(css, /\.wip-line\{[^}]*color:var\(--or-muted\)/); assert.doesNotMatch(css.slice(css.indexOf(".wip-line{"), css.indexOf(".wip-line{") + 300), /warn/);
});
