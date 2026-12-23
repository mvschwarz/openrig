// The Press by default on self-hosted teams: Home's
// words match the setup. One team has the daily post and the morning front page; the before-first line says what both need; the footer
// says when the next front page comes (none when it's off); a Press a person stopped reads "The Press is off for this team." with Turn it
// on. Invented seats and times; a stubbed api, never the real host.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import home, { PWORDS, needsLine, frontLine, clockOf, pressOff, _resetHome } from "../web/places/home/index.mjs";
import { _resetPressCache } from "../server/places/lib/press-read.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

const sp = (/** @type {string} */ s) => s.replace(/\s/g, " ");
const FRONT_AT = "2026-12-08T14:30:00.000Z";   // 6:30 AM Pacific
test.afterEach(() => { _resetPressCache(); _resetHome(); });

async function draw(/** @type {any} */ press, { posts = [], own = null, lead = {} } = {}) {
  const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
  const calls = [];
  const ctx = { lead: "dev-build@starter", api: async (/** @type {string} */ u, /** @type {any} */ o) => { calls.push([u, o?.method ?? "GET"]); return String(u).startsWith("/api/places/home/press") ? press : String(u) === "/api/studio/agents" ? { agents: [{ id: "dev-build@starter", name: "Dev Build", app: "claude-code", ...lead }] } : {}; },
    href: () => "/", go() {}, live() {}, store: { get: () => null, set() {} },
    // own: the host's own-computer flag (info.rigs) and this machine's name, as the shell gives them; null: an older ctx with neither.
    ...(own ? { has: (/** @type {string} */ k) => k === "rigs" && own.rigs, workspace: own.workspace } : {}) };
  await home.main(el, {}, ctx, new AbortController().signal);
  return { h: sp(el.innerHTML), calls };
}

test("the words: what the duties need, the front page's time, and nothing that waits for more teams", () => {
  assert.equal(needsLine({ post: { lead: "dev-build@starter", at: FRONT_AT }, front: { at: FRONT_AT } }), "Both need OpenRig running on this computer and dev-build signed in.");
  assert.equal(needsLine({ post: null, front: { at: FRONT_AT, lead: "dev-build@starter" } }, { name: () => "Dev Build" }), "It needs OpenRig running on this computer and Dev Build signed in.");
  assert.equal(needsLine({ post: null, front: { at: FRONT_AT } }), "", "no lead named: nothing said");
  assert.equal(sp(clockOf(FRONT_AT, "America/Los_Angeles", { locale: "en-US" })), "6:30 AM");
  assert.equal(sp(frontLine({ front: { at: FRONT_AT }, tz: "America/Los_Angeles" }, { locale: "en-US" })), "A new front page comes each morning at 6:30 AM, covering the last 24 hours.");
  assert.equal(frontLine({ front: null, tz: "UTC" }), "", "no front page set: no word of one");
  assert.equal(frontLine(null), "");
  assert.equal(PWORDS.firstLine, "Your team's posts land here by day.");
  assert.doesNotMatch(PWORDS.explainer, /several|grows|if you chose/);
});

test("off: the whole Press stopped (every post, and the front page off or never set); fewer pages isn't off", () => {
  assert.equal(pressOff({ off: { posts: [{ pod: "dev" }], front: true }, schedule: { post: null, front: null } }), true);
  assert.equal(pressOff({ off: { posts: [{ pod: "dev" }], front: false }, schedule: { post: null, front: { at: FRONT_AT } } }), false, "just the morning front page: not off");
  assert.equal(pressOff({ off: { posts: [], front: true }, schedule: { post: { at: FRONT_AT }, front: null } }), false, "only when work finishes, or no front page: not off");
  assert.equal(pressOff({ schedule: { post: null, front: null } }), false, "nothing stopped: not off");
});

test("the empty Press: the before-first line, then what both need", async () => {
  const now = Date.now(), at = (/** @type {number} */ h) => new Date(now + h * 3600_000).toISOString();
  const { h } = await draw({ ok: true, empty: true, groups: [], firstDue: { post: { lead: "dev-build@starter", at: at(2) }, front: { at: at(30), lead: "dev-build@starter" }, tz: "UTC" } });
  assert.match(h, /Dev Build's first post comes [^<]+, and the first front page [^<]+\.<\/p><p class="press-needs">Both need OpenRig running on this computer and Dev Build signed in\.<\/p>/);
  const fewer = await draw({ ok: true, empty: true, groups: [], firstDue: { post: null, front: { at: at(30), lead: "dev-build@starter" }, tz: "UTC" } });
  assert.match(fewer.h, /<p>The first front page comes [^<]+\.<\/p><p class="press-needs">It needs OpenRig running on this computer and Dev Build signed in\.<\/p>/, "fewer pages: only what's set");
});

test("off the viewer's own computer (Hosted, or through a sign-in door): the lead's coding agent signed in on this machine, with Sign-ins", async () => {
  const now = Date.now(), at = (/** @type {number} */ h) => new Date(now + h * 3600_000).toISOString();
  const press = { ok: true, empty: true, groups: [], firstDue: { post: { lead: "dev-build@starter", at: at(2) }, front: { at: at(30), lead: "dev-build@starter" }, tz: "UTC" } };
  const { h } = await draw(press, { own: { rigs: false, workspace: "General team" }, lead: { about: { signinNeeded: "claude" } } });
  assert.match(h, /<p class="press-needs">Dev Build needs Claude signed in on General team\. <a class="lnk" href="\/accounts">Sign-ins →<\/a><\/p>/);
  // A lead that's signed in and answering: no line saying it needs a sign-in (it read as a problem).
  const signedIn = await draw(press, { own: { rigs: false, workspace: "General team" } });
  assert.doesNotMatch(signedIn.h, /press-needs|needs Claude signed in/);
  assert.doesNotMatch(h, /this computer/);
  const mine = await draw(press, { own: { rigs: true, workspace: "My Mac" } });
  assert.match(mine.h, /Both need OpenRig running on this computer and Dev Build signed in\.<\/p>/, "the person's own computer: as before");
  assert.doesNotMatch(mine.h, /href="\/accounts"/);
  assert.equal(needsLine({ post: { lead: "a@r" }, front: null }, { away: { app: "", machine: "", needed: true } }), "a needs its coding agent signed in.", "nothing known: still true");
  assert.equal(needsLine({ post: { lead: "a@r" }, front: null }, { away: { app: "Codex", machine: "Studio box", needed: true } }), "a needs Codex signed in on Studio box.");
  assert.equal(needsLine({ post: { lead: "a@r" }, front: null }, { away: { app: "Codex", machine: "Studio box", needed: false } }), "", "signed in: nothing to say");
});

test("the Press off: one line and Turn it on (where this Studio makes changes); Turn it on asks the host", async () => {
  const off = { ok: true, empty: true, groups: [], schedule: { post: null, front: null, tz: "UTC" }, off: { posts: [{ pod: "dev", lead: "dev-build@starter" }], front: true, canTurnOn: true } };
  const { h } = await draw(off);
  assert.match(h, /<p class="press-off">The Press is off for this team\. <button class="or-link" type="button" data-press-on>Turn it on<\/button>/);
  assert.doesNotMatch(h, /first post comes|land here by day|data-say-hello-link/);
  const ro = await draw({ ...off, off: { ...off.off, canTurnOn: false } });
  assert.match(ro.h, /<p class="press-off">The Press is off for this team\.<\/p>/); assert.doesNotMatch(ro.h, /data-press-on/);
  const src = fs.readFileSync(new URL("../web/places/home/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('ctx.api("/api/studio/press/on", { method: "POST", body: {} })'));
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  // Wherever this Studio makes changes, by anyone admitted (no reviewer wall).
  assert.match(host, /if \(p === "\/api\/studio\/press\/on" && req\.method === "POST"\) \{\n\s+if \(cfg\.writes !== true\) return json\(res, 403[^\n]+\n\s+const r = await duties\.turnOn\(\)/);
});
