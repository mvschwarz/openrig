// Right after a first sign-in, Agents could say "Your team starts once its lead is signed in · Go to Sign-ins" with the lead already
// signed in, until a reload: the page read the roster once. While the team isn't listed, the page now reads again (fresh) and draws afresh,
// backed off; the host keeps "the lead isn't listed" only 5 s.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { followLeadUp, leadWaitMs, teamWait, unavailableWords, LEAD_WAIT_MS, LEAD_WAIT_MAX_MS, TEAM_WAIT_MAX_MS } from "../web/places/agents/index.mjs";
import { waitLead } from "../web/places/agents/views.mjs";
import { LWORDS } from "../web/places/agents/locations.mjs";
import { PWORDS } from "../web/places/agents/agent-page.mjs";

test("while the lead isn't up, the page draws afresh after LEAD_WAIT_MS; once up, or once left, it doesn't", () => {
  const g = /** @type {any} */ (globalThis), saved = g.location; g.location = { pathname: "/agents/advisor-lead%40kernel", search: "" };
  try {
    const timers = [], goes = [], later = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    const ctx = { go: (p, o) => goes.push([p, o]) };
    const ac = new AbortController();
    assert.equal(followLeadUp({ leadNotUp: true, agents: [] }, ctx, ac.signal, later), true);
    assert.equal(timers[0].ms, LEAD_WAIT_MS); assert.equal(LEAD_WAIT_MS, 5_000);
    followLeadUp({ leadNotUp: true }, ctx, ac.signal, later); assert.equal(timers[1].ms, 10_000, "backed off"); timers.pop();
    timers[0].fn(); assert.deepEqual(goes, [["/agents/advisor-lead%40kernel", { replace: true }]], "the same page, drawn afresh");
    assert.equal(followLeadUp({ agents: [{ id: "advisor-lead@kernel" }] }, ctx, ac.signal, later), false, "up: no more reads");
    assert.equal(timers.length, 1);
    const left = new AbortController(); followLeadUp({ leadNotUp: true }, ctx, left.signal, later); left.abort();
    timers[1].fn(); assert.equal(goes.length, 1, "a page left is never redrawn");
  } finally { g.location = saved; }
});

test("backed off: 5, 10, then every 15 s for about 5 minutes, then every 60 s; only the page whose agent isn't listed follows; the list views re-read their data only", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 9, 19, 20, 25].map(leadWaitMs), [5_000, 10_000, 15_000, 15_000, 15_000, 15_000, 15_000, 60_000, 60_000]); assert.equal(LEAD_WAIT_MAX_MS, 60_000);
  const idx = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(idx, /ctx\.api\("\/api\/studio\/agents", \{ signal, \.\.\.\(leadWaiting \? \{ fresh: true \} : \{\}\) \}\);/, "fresh while waiting");
  assert.match(idx, /if \(!a\) followLeadUp\(rs, ctx, signal\); else followLeadUp\(\{\}, ctx, signal\);/, "an agent's own page (listed) is never redrawn");
  const roster = idx.slice(idx.indexOf("export async function roster(ctx, signal) {"), idx.indexOf("export function distinctNames"));
  assert.ok(roster.length > 0);
  assert.doesNotMatch(roster, /followLeadUp/, "not on every page that reads the roster");
  // The list views: one timer at a time, backed off, data only.
  const timers = [], later = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  const d = { roster: { leadNotUp: true } };
  assert.equal(waitLead(d, later), true); assert.equal(waitLead(d, later), true); assert.equal(timers.length, 1, "one at a time");
  assert.equal(timers[0].ms, 5_000); timers[0].fn(); waitLead(d, later); assert.equal(timers[1].ms, 10_000);
  d.roster = { agents: [{}] }; assert.equal(waitLead(d, later), false); assert.equal(d.leadN, 0, "up: reset");
  const views = fs.readFileSync(new URL("../web/places/agents/views.mjs", import.meta.url), "utf8");
  assert.match(views, /d\.leadTimer = later\(\(\) => \{ d\.leadTimer = null; rosterAgain\?\.\(true\); \}, \(wait === "coming" \? teamWaitMs : leadWaitMs\)\(n\)\);/, "a data re-read, never a page redraw");
  assert.match(views, /\.then\(\(r\) => withOwnSignin\(r, ctx\)\)\.then\(\(r\) => \{\n\s+\/\/ A "still reading" answer[^\n]*\n\s+if \(r && typeof r === "object" && r\.ok !== false && !\(r\.stillReading && d\.roster\?\.agents\?\.length\)\) \{ d\.roster = r; bumpAll\(\); \} waitLead\(d\); \}, \(\) => \{ waitLead\(d\); \}\);/,
    "a re-read that failed keeps following on what's shown");
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(host, /ttl: node && up !== false \? 60_000 : exists === false \? 5_000 : 10_000/, "a lead Core doesn't list yet is read again in 5 s");
});

// After a working sign-in the lead's page could say "The Studio's team couldn't be read" until a reload: the follow stopped whenever a
// read failed or Core already listed the lead's node (neither is leadNotUp). The page keeps reading while its team is on its way or its
// roster couldn't be read, every 5-15 s.
test("teamWait: idle before anyone signs in, coming while the team starts or its roster couldn't be read, nothing once listed or with no lead", () => {
  assert.equal(teamWait({ leadNotUp: true, agents: [] }), "idle", "nobody signed in yet");
  assert.equal(teamWait({ leadNotUp: true, leadSignedIn: true }), "coming");
  assert.equal(teamWait({ leadStarting: true, why: "The Studio's team couldn't be read." }), "coming", "Core lists the lead; the roster can't read the team yet");
  assert.equal(teamWait({ ok: false, why: "This machine's agents could not be read completely.", agents: [] }), "coming", "a failed read: read again");
  assert.equal(teamWait({ agents: [], why: "x" }), "coming");
  assert.equal(teamWait({ agents: [], why: "Studio is still reading your agents.", stillReading: true }), "coming", "the host's first read is still going");
  assert.equal(teamWait({ agents: [{ id: "advisor-lead@kernel" }] }), null, "listed");
  assert.equal(teamWait({ agents: [], why: "No lead is configured.", noLead: true }), null, "a Studio with no lead says so on every read");
  assert.equal(teamWait(null), null);
});

test("a read that failed, or a team starting: the page keeps following, every 5, 10, then 15 s, and comes up by itself", () => {
  const g = /** @type {any} */ (globalThis), saved = g.location; g.location = { pathname: "/agents/advisor-lead%40kernel", search: "" };
  try {
    const timers = [], goes = [], later = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    const ctx = { go: (p, o) => goes.push([p, o]) }, ac = new AbortController();
    followLeadUp({ agents: [] }, ctx, ac.signal, later);   // reset (a listed or no-wait read)
    timers.length = 0;
    for (const r of [{ ok: false, why: "unread", agents: [] }, { leadStarting: true, why: "x" }, { ok: false, why: "unread" }, { ok: false, why: "unread" }]) assert.equal(followLeadUp(r, ctx, ac.signal, later), true);
    assert.deepEqual(timers.map((t) => t.ms), [5_000, 10_000, 15_000, 15_000]); assert.equal(TEAM_WAIT_MAX_MS, 15_000);
    timers[0].fn(); assert.deepEqual(goes, [["/agents/advisor-lead%40kernel", { replace: true }]], "drawn afresh, no reload");
    assert.equal(followLeadUp({ agents: [{ id: "advisor-lead@kernel" }] }, ctx, ac.signal, later), false, "listed: done");
  } finally { g.location = saved; }
});

test("the agent page says what it waits for: starting, slow, not signed in, or a failed read that it tries again by itself", () => {
  assert.equal(unavailableWords({ leadNotUp: true, leadSignedIn: true }), LWORDS.leadStarting);
  assert.equal(unavailableWords({ leadStarting: true }, "x", true), LWORDS.leadStarting);
  assert.equal(unavailableWords({ leadStarting: true, leadSlow: true }), LWORDS.leadSlow, "slow before the lead is listed: its sign-in is worth a look");
  assert.equal(unavailableWords({ leadStarting: true, leadSlow: true, leadListed: true }), LWORDS.leadSlowUp, "slow with the lead listed: Studio keeps trying");
  assert.equal(unavailableWords({ leadNotUp: true }), LWORDS.leadNotUp);
  assert.equal(unavailableWords({ ok: false }, "This machine isn't answering.", true), `This machine isn't answering. ${PWORDS.triesAgain}`);
  assert.equal(unavailableWords({}, "Gone.", false), "Gone.");
  assert.equal(unavailableWords({}), "");
  const idx = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(idx, /const unavailable = unavailableWords\(rs, unread, coming\);/);
});

test("the agent page's 'Reading your agents…' shows whenever the pane has no words yet, an empty mount root included", () => {
  const idx = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(idx, /if \(!signal\.aborted && !String\(el\.textContent \?\? ""\)\.trim\(\)\) render\(html`<div class="pad">\$\{trusted\(waiting\(PWORDS\.readingAgent\)\)\}<\/div>`, mount\(el\)\);/);
});
