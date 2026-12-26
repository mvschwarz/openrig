// A Press piece that didn't reach its writer is never silent: press-duties.mjs reads Core's own watchdog record (`rig watchdog status`)
// for a duty evaluated after its last delivery, Home's press route carries it, and Home says it in one line with where to act. The
// history shapes are Core's (watchdog_history as `rig watchdog status --json` gives it: outcome, deliveryStatus, evaluationNotes with
// deliveryReason, retryAt and nextAction), from a real missed front page; seats and times are invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pressDuties, missedOf, owedSince, DUE_REREAD_MS } from "../server/press-duties.mjs";
import { handle as homeRoute } from "../server/places/home.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { _resetPressCache } from "../server/places/lib/press-read.mjs";
import { missedTpl, missedPiece, MISSED_WORDS, todayTpl } from "../web/places/home/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); _resetPressCache(); });
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const NOW = Date.parse("2026-12-12T08:00:00Z");
const FRONT = 'policy: periodic-reminder\nmessage: "Write today\'s front page in the Press (digests skill). Run node /x/digests.mjs draft front-page --tz UTC"';
const POST = 'policy: periodic-reminder\nmessage: "Write your team\'s post. Run node /x/digests.mjs draft post --pod starter"';
const PROMPT = "Refused: 'dev-build@starter' is at an interactive prompt (selection_prompt). A message must not select or approve it. No text was sent.";
const job = (/** @type {any} */ o = {}) => ({ jobId: "wd-front", policy: "periodic-reminder", state: "active", specYaml: FRONT, targetSession: "dev-build@starter",
  registeredBySession: "openrig-studio", registeredAt: "2026-12-09T23:52:54Z", intervalSeconds: 86398,
  lastEvaluationAt: "2026-12-12T07:00:04.026Z", lastActionableAt: "2026-12-10T06:30:02.267Z", ...o });
const ev = (/** @type {string} */ at, /** @type {any} */ notes, outcome = "refused") => ({ evaluatedAt: at, outcome, deliveryStatus: "failed", deliveryTargetSession: "dev-build@starter", evaluationNotes: notes });
// This morning's: four refusals at a prompt, the last one ending the occurrence (Core gives the newest first).
const MORNING = [
  ev("2026-12-12T07:00:04.026Z", { deliveryInputPhase: "not_reached", deliveryFact: "not-delivered", nextAction: "Inspect outbox x: retry budget exhausted. This occurrence ends; the next regular cycle is a new occurrence.", deliveryReason: PROMPT }),
  ev("2026-12-12T06:55:03.230Z", { deliveryFact: "not-delivered", retryAt: "2026-12-12T07:00:03.338Z", nextAction: "Occurrence remains owed", deliveryReason: PROMPT }),
  ev("2026-12-12T06:50:02.301Z", { deliveryFact: "not-delivered", retryAt: "2026-12-12T06:55:02.384Z", nextAction: "Occurrence remains owed", deliveryReason: PROMPT }),
  ev("2026-12-12T06:45:01.186Z", { deliveryFact: "not-delivered", retryAt: "2026-12-12T06:50:01.341Z", nextAction: "Occurrence remains owed", deliveryReason: PROMPT }),
  ev("2026-12-11T06:45:02.516Z", { deliveryFact: "not-delivered", nextAction: "retry budget exhausted", deliveryReason: "Refused: session not found" }, "failed"),
];

// ---- what counts as missed ----
test("missedOf: a duty evaluated after its last delivery whose latest try failed is missed: the piece, its writer, when it was first tried, ended, why", () => {
  assert.deepEqual(missedOf([job()], new Map([["wd-front", MORNING]]), NOW),
    [{ piece: "front", seat: "dev-build@starter", at: "2026-12-12T06:45:01.186Z", ended: true, why: "prompt" }]);
  // Core's notes as the database keeps them (a JSON string), not only the CLI's object.
  // An earlier occurrence that ended only hours before (a re-timed duty): its last try marks the boundary, so this one starts at 06:45.
  const close = [...MORNING.slice(0, 4), ev("2026-12-12T03:10:00Z", { deliveryFact: "not-delivered", nextAction: "retry budget exhausted. This occurrence ends", deliveryReason: PROMPT }),
    ev("2026-12-12T03:05:00Z", { deliveryFact: "not-delivered", retryAt: "2026-12-12T03:10:00Z", nextAction: "Occurrence remains owed", deliveryReason: PROMPT })];
  assert.equal(missedOf([job()], new Map([["wd-front", close]]), NOW)[0].at, "2026-12-12T06:45:01.186Z", "never borrows an earlier occurrence's first try");
  const asText = MORNING.map((e) => ({ ...e, evaluationNotes: JSON.stringify(e.evaluationNotes) }));
  assert.equal(missedOf([job()], new Map([["wd-front", asText]]), NOW)[0].why, "prompt");
});

test("missedOf: still being retried reads as not yet written; its writer not running reads as down; a post is a post", () => {
  const owed = MORNING.slice(2);   // 06:50 is the newest: a retry is still due
  assert.deepEqual(missedOf([job({ lastEvaluationAt: "2026-12-12T06:50:02.301Z" })], new Map([["wd-front", owed]]), NOW)[0], { piece: "front", seat: "dev-build@starter", at: "2026-12-12T06:45:01.186Z", ended: false, why: "prompt" });
  const down = [ev("2026-12-12T07:00:00Z", { deliveryFact: "not-delivered", nextAction: "retry budget exhausted", deliveryReason: "Refused: session 'dev-build@starter' not found" }, "failed")];
  assert.equal(missedOf([job()], new Map([["wd-front", down]]), NOW)[0].why, "down");
  const odd = [ev("2026-12-12T07:00:00Z", { deliveryFact: "not-delivered", nextAction: "retry budget exhausted", deliveryReason: "Refused: something else" })];
  assert.equal(missedOf([job()], new Map([["wd-front", odd]]), NOW)[0].why, "unknown");
  assert.equal(missedOf([job({ jobId: "wd-post", specYaml: POST })], new Map([["wd-post", MORNING]]), NOW)[0].piece, "post");
});

test("missedOf: nothing missed when the try is over a day old, the latest try worked, or its history can't be read; a job stamp never hides a failed try", () => {
  const h = new Map([["wd-front", MORNING]]);
  // Core stamps lastActionableAt on the first try whether or not it delivers: the history decides, not the stamp.
  assert.equal(missedOf([job({ lastActionableAt: "2026-12-12T06:45:01.963Z", lastFireAt: null })], h, NOW)[0]?.at, "2026-12-12T06:45:01.186Z", "a fresh actionable stamp with a failed history is still missed, from its first try");
  assert.deepEqual(missedOf([job()], h, Date.parse("2026-12-13T07:00:05Z")), [], "a day later says nothing old");
  assert.deepEqual(missedOf([job()], new Map([["wd-front", [{ ...MORNING[0], outcome: "fired", deliveryStatus: "delivered" }, ...MORNING.slice(1)]]]), NOW), [], "the latest try reached it");
  assert.deepEqual(missedOf([job()], new Map(), NOW), [], "no history read: no claim");
  assert.deepEqual(missedOf([job({ specYaml: "message: a plain reminder" })], h, NOW), [], "not a Press duty");
  assert.equal(owedSince(job(), NOW), true, "acted in the last day: worth reading");
  const notDue = { lastEvaluationAt: null, registeredAt: "2026-12-12T07:00:00Z", intervalSeconds: 86400 };   // due tomorrow 07:00
  assert.equal(owedSince(job({ ...notDue, lastActionableAt: null, lastFireAt: null }), NOW), null, "nothing recent, not due");
  assert.equal(owedSince(job({ ...notDue, lastActionableAt: "2026-12-12T07:30:00Z", lastFireAt: null }), NOW), true, "a recent actionable stamp alone");
  assert.equal(owedSince(job({ ...notDue, lastActionableAt: null, lastFireAt: "2026-12-12T07:30:00Z" }), NOW), true, "a recent fire alone");
  assert.equal(owedSince(job({ lastEvaluationAt: "2026-12-10T07:00:00Z", lastActionableAt: "2026-12-10T06:30:00Z", lastFireAt: "2026-12-10T07:00:00Z", intervalSeconds: 259200 }), NOW), null, "nothing in a day and not yet due: not read");
});

// Core's missed-duty retries: a daily duty stays owed until its next due time, retried every half hour, and
// lastEvaluationAt stays at the last finished occurrence's due time until this one ends. The miss must still show, from its due time.
test("an occurrence Core keeps owed past its due time is missed, not yet written, named from its due time", () => {
  const owedJob = job({ lastEvaluationAt: "2026-12-11T06:30:00.000Z", lastActionableAt: "2026-12-10T06:30:02.267Z", intervalSeconds: 86400 });
  const OWED = "This scheduled duty's regular tries are used up. It stays owed until 2026-12-13T06:30:00.000Z.";
  const h = [
    ev("2026-12-12T09:00:01Z", { deliveryFact: "not-delivered", retryAt: "2026-12-12T09:30:01Z", nextAction: OWED, deliveryReason: PROMPT }),
    ev("2026-12-12T08:30:01Z", { deliveryFact: "not-delivered", retryAt: "2026-12-12T09:00:01Z", nextAction: OWED, deliveryReason: PROMPT }),
    ev("2026-12-12T06:45:01Z", { deliveryFact: "not-delivered", retryAt: "2026-12-12T06:50:01Z", nextAction: "Occurrence remains owed", deliveryReason: PROMPT }),
    ev("2026-12-11T06:30:05Z", { deliveryFact: "delivered" }, "fired")];
  assert.notEqual(owedSince(owedJob, NOW + 3_600_000), null, "past due with no newer evaluation: owed, though lastEvaluationAt is a day old");
  assert.deepEqual(missedOf([owedJob], new Map([["wd-front", h]]), Date.parse("2026-12-12T09:05:00Z")),
    [{ piece: "front", seat: "dev-build@starter", at: "2026-12-12T06:30:00.000Z", ended: false, why: "prompt" }]);
  const line = toHtml(missedTpl({ missed: [{ piece: "front", seat: "dev-build@starter", at: "2026-12-12T06:30:00.000Z", ended: false, why: "prompt", tz: "UTC" }] }, ctx, undefined, Date.parse("2026-12-12T09:05:00Z")));
  assert.match(line, /This morning's front page hasn't been written yet: dev-build is waiting at a prompt in its terminal\./);
});
test("a duty that has only just come due, and is about to fire, isn't owed yet; a delivered one shows nothing", () => {
  const j = job({ lastEvaluationAt: "2026-12-11T06:30:00.000Z", lastActionableAt: "2026-12-11T06:30:00.000Z", lastFireAt: "2026-12-11T06:30:00.000Z", intervalSeconds: 86400 });
  assert.equal(owedSince(j, Date.parse("2026-12-12T06:31:00Z")), null, "inside the grace");
  assert.notEqual(owedSince(j, Date.parse("2026-12-12T06:33:00Z")), null, "past it");
  const fired = job({ lastEvaluationAt: "2026-12-12T06:30:05Z", lastActionableAt: "2026-12-12T06:30:05Z", lastFireAt: "2026-12-12T06:30:05Z", intervalSeconds: 86400 });
  assert.deepEqual(missedOf([fired], new Map([["wd-front", [ev("2026-12-12T06:30:05Z", { deliveryFact: "delivered" }, "fired")].map((e) => ({ ...e, deliveryStatus: "delivered" }))]]), Date.parse("2026-12-12T09:00:00Z")), [], "fired and delivered: nothing missed");
});

// A real Core record: an owed, failed front page with lastActionableAt stamped 0.77 s after due on the first try,
// lastFireAt and lastEvaluationAt null. It must show.
test("Core's record: actionable stamped on a failed first try, no fire or evaluation yet: still missed", () => {
  const due = "2026-12-12T14:30:00.000Z";
  const j = job({ registeredAt: "2026-12-11T14:30:00.000Z", intervalSeconds: 86400, lastActionableAt: "2026-12-12T14:30:00.770Z", lastFireAt: null, lastEvaluationAt: null });
  const h = [ev("2026-12-12T14:30:00.770Z", { deliveryFact: "not-delivered", retryAt: "2026-12-12T14:35:00.770Z", nextAction: "Occurrence remains owed", deliveryReason: "Refused: something else" }, "failed")];
  assert.deepEqual(missedOf([j], new Map([["wd-front", h]]), Date.parse("2026-12-12T14:33:00Z")),
    [{ piece: "front", seat: "dev-build@starter", at: due, ended: false, why: "unknown" }]);
});

// ---- the host's read ----
function watchdog(jobs = [job(), job({ jobId: "wd-post", specYaml: POST, lastEvaluationAt: "2026-12-11T22:00:00Z", lastActionableAt: "2026-12-11T22:00:00Z" })]) {
  const delivered = [{ ...ev("2026-12-11T22:00:00Z", { deliveryFact: "delivered" }, "fired"), deliveryStatus: "delivered" }];
  const w = { jobs, lists: 0, statuses: /** @type {string[]} */ ([]), clock: NOW, history: MORNING, histories: /** @type {Record<string, any[]>} */ ({ "wd-post": delivered }) };
  const rig = async (/** @type {string[]} */ args) => {
    if (args[1] === "list") { w.lists++; return { code: 0, out: JSON.stringify({ jobs: w.jobs }), err: "" }; }
    if (args[1] === "status") { w.statuses.push(args[2]); return { code: 0, out: JSON.stringify({ job: w.jobs.find((j) => j.jobId === args[2]), quiet: 0, recentHistory: w.histories[args[2]] ?? w.history }), err: "" }; }
    return { code: 2, out: "", err: "not in this test" };
  };
  return { w, rig };
}
const dutiesOf = (/** @type {any} */ rig, /** @type {any} */ w) => pressDuties({ readRoster: async () => null, rig, skill: async () => ({ code: 1, out: "", err: "" }), cfg: {},
  log: () => {}, now: () => w.clock, findSkill: () => null });

test("missed(): reads the status of a duty that acted in the last day, keeps it while its evaluation is unchanged, and never throws", async () => {
  const { w, rig } = watchdog(), d = dutiesOf(rig, w);
  assert.deepEqual(await d.missed(), [{ piece: "front", seat: "dev-build@starter", at: "2026-12-12T06:45:01.186Z", ended: true, why: "prompt" }], "the post's history shows a delivery: no line for it");
  assert.deepEqual(w.statuses, ["wd-front", "wd-post"], "both acted in the last day, so both histories are read");
  await d.missed();
  assert.deepEqual(w.statuses, ["wd-front", "wd-post"], "kept while unchanged");
  w.clock += DUE_REREAD_MS; await d.missed();
  assert.deepEqual(w.statuses, ["wd-front", "wd-post", "wd-front", "wd-post"], "read again after a minute");
  const broken = pressDuties({ readRoster: async () => null, rig: async () => ({ code: 1, out: "", err: "down" }), skill: async () => ({ code: 1, out: "", err: "" }), cfg: {}, log: () => {}, now: () => NOW, findSkill: () => null });
  assert.equal(await broken.missed(), null, "the watchdog unread: nothing known");
  const noStatus = watchdog(); noStatus.w.history = /** @type {any} */ (null);
  const rig2 = async (/** @type {string[]} */ a) => (a[1] === "status" ? { code: 1, out: "", err: "unknown command" } : rig(a));
  assert.deepEqual(await dutiesOf(rig2, w).missed(), [], "a Core without watchdog status: no claim");
});

test("missed(): Home never waits on a slow refresh, two reads at once share one, and the statuses are read side by side", async () => {
  const { w, rig } = watchdog();
  let hold = /** @type {null | (() => void)} */ (null), inFlight = 0, most = 0;
  const slow = async (/** @type {string[]} */ a) => {
    if (a[1] !== "status") return rig(a);
    inFlight++; most = Math.max(most, inFlight);
    if (hold === null) await new Promise((r) => setImmediate(r)); else await new Promise((r) => { const prev = hold; hold = () => { prev?.(); r(undefined); }; });
    inFlight--; return rig(a);
  };
  const d = dutiesOf(slow, w);
  const [a, b] = await Promise.all([d.missed(), d.missed()]);
  assert.deepEqual(a, b); assert.equal(a.length, 1);
  assert.deepEqual(w.statuses.slice().sort(), ["wd-front", "wd-post"], "two reads at once: one status read per duty");
  assert.equal(most, 2, "the two duties' statuses were read side by side");
  // A minute on, the refresh hangs: the page still answers at once, from the kept histories.
  hold = () => {}; w.clock += DUE_REREAD_MS;
  const t0 = Date.now(); const c = await d.missed();
  assert.deepEqual(c, a, "answered from the kept read"); assert.ok(Date.now() - t0 < 200, "didn't wait on the hung refresh");
  hold();
});

// ---- Home's press route ----
const tmp = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), "press-missed-")); dirs.push(x); return x; };
async function press(/** @type {any} */ cfg, /** @type {any} */ pressMissed) {
  const r = /** @type {any} */ ({});
  await homeRoute({ method: "GET", url: "/api/places/home/press" }, {}, { path: "/press", viewer: { owner: true }, daemon: async () => ({ status: 404, body: null }), cfg,
    json: (/** @type {any} */ _r, /** @type {number} */ c, /** @type {any} */ b) => { r.code = c; r.body = b; return true; },
    ...(pressMissed ? { pressMissed } : {}) });
  return r;
}
test("Home's press route carries what was missed, in the owner's zone; nothing missed, unread or failing adds nothing", async () => {
  const cfg = { roots: { work: tmp() }, owner: { timeZone: "America/Los_Angeles" } };
  const m = { piece: "front", seat: "dev-build@starter", at: "2026-12-12T06:45:01.186Z", ended: true, why: "prompt" };
  assert.deepEqual((await press(cfg, async () => [m])).body.missed, [{ ...m, tz: "America/Los_Angeles" }]);
  assert.equal((await press(cfg, async () => [])).body.missed, undefined);
  assert.equal((await press(cfg, async () => null)).body.missed, undefined);
  assert.equal((await press(cfg, async () => { throw new Error("x"); })).body.missed, undefined);
  assert.equal((await press(cfg)).body.missed, undefined, "a host with no duties to ask");
});

// ---- the words on Home ----
const ctx = { href: (/** @type {any} */ o) => (o.needs ? "/needs" : o.agent ? `/agents/${o.agent}` : "/") };
const M = { piece: "front", seat: "dev-build@starter", at: "2026-12-12T06:45:01.186Z", ended: true, why: "prompt", tz: "UTC" };
test("the line: what was missed, what its writer waits on, and where to act; Needs you for a prompt still being retried, the writer's page otherwise", () => {
  const live = toHtml(missedTpl({ missed: [{ ...M, ended: false }] }, ctx, (s) => s.split("@")[0], NOW));
  assert.match(live, /This morning's front page hasn't been written yet: dev-build is waiting at a prompt in its terminal\./);
  assert.match(live, /href="\/needs"[^>]*>See it in Needs you →/); assert.match(live, /role="status"/); assert.match(live, /data-press-missed="front"/);
  // Over: the prompt was when it was tried; the agent may have moved on since ("is waiting" stayed after it answered).
  const h = toHtml(missedTpl({ missed: [M] }, ctx, (s) => s.split("@")[0], NOW));
  assert.match(h, /This morning's front page wasn't written: dev-build was waiting at a prompt in its terminal\./);
  assert.match(h, /href="\/agents\/dev-build@starter"[^>]*>Open dev-build →/); assert.doesNotMatch(h, /Needs you/);
  const down = toHtml(missedTpl({ missed: [{ ...M, why: "down", ended: false }] }, ctx, (s) => s.split("@")[0], NOW));
  assert.match(down, /This morning's front page hasn't been written yet: dev-build wasn't running\./); assert.match(down, /href="\/agents\/dev-build@starter"[^>]*>Open dev-build →/);
  assert.match(toHtml(missedTpl({ missed: [{ ...M, why: "unknown" }] }, ctx, undefined, NOW)), /dev-build couldn't be reached\./);
  assert.equal(toHtml(missedTpl({}, ctx)), "", "nothing missed: no line");
  assert.equal(toHtml(missedTpl({ missed: [{ piece: "other", seat: "x@y" }] }, ctx)), "", "an unknown piece says nothing");
});
test("the piece's name follows the owner's day: this morning's / yesterday's front page, tonight's / last night's post", () => {
  assert.equal(missedPiece({ piece: "front", at: "2026-12-12T06:45:00Z", tz: "UTC" }, NOW), "This morning's front page");
  assert.equal(missedPiece({ piece: "front", at: "2026-12-11T06:45:00Z", tz: "UTC" }, NOW), "Yesterday's front page");
  assert.equal(missedPiece({ piece: "post", at: "2026-12-12T06:00:00Z", tz: "America/Los_Angeles" }, Date.parse("2026-12-12T07:00:00Z")), "Today's post", "10 PM Pacific, still that evening");
  assert.equal(missedPiece({ piece: "post", at: "2026-12-11T22:00:00Z", tz: "UTC" }, NOW), "Yesterday's post");
  assert.equal(MISSED_WORDS.line("Today's post", false), "Today's post hasn't been written yet");
});
test("Today (before the first piece) shows the line under the team's name", () => {
  const h = toHtml(todayTpl({ name: "Starter", lead: "", talk: "", apps: [], done: [], needs: 0, foot: "", ctx, missed: missedTpl({ missed: [M] }, ctx, undefined, NOW) }));
  assert.match(h, /<h2>Starter<\/h2><p class="press-missed"/);
});

// A Home whose writer is working again after a prompt held it opened under two "wasn't written" lines: true, but they read as a fault.
// Over, with its writer working now: one quiet past line per writer.
test("misses that are over, whose writer is working now, fold into one quiet past line; still retried or still stuck keep their own lines", () => {
  const Y = { ...M, at: "2026-12-11T06:45:01.186Z" }, POSTY = { ...Y, piece: "post", at: "2026-12-11T05:00:00Z" };
  const roster = (o = {}) => new Map([["dev-build@starter", { name: "Advisor", app: "claude", prompt: false, held: null, working: true, ...o }]]);
  const nm = (/** @type {string} */ s) => (s === "dev-build@starter" ? "Advisor" : s);
  const calm = toHtml(missedTpl({ missed: [Y, POSTY] }, ctx, nm, NOW, roster()));
  assert.match(calm, /Yesterday's front page and post weren't written while Advisor was waiting at a prompt in its terminal\. It's working again\./);
  assert.match(calm, /class="press-missed press-missed-past"/); assert.doesNotMatch(calm, /role="status"/, "history, not a status banner");
  assert.equal((calm.match(/<p /g) ?? []).length, 1, "one line for the writer"); assert.match(calm, /href="\/agents\/dev-build@starter"[^>]*>Open Advisor →/);
  assert.match(toHtml(missedTpl({ missed: [M] }, ctx, nm, NOW, roster())), /This morning's front page wasn't written while Advisor was waiting at a prompt in its terminal\. It's working again\./);
  assert.match(toHtml(missedTpl({ missed: [M, POSTY] }, ctx, nm, NOW, roster())), /This morning's front page and yesterday's post weren't written/);
  assert.match(toHtml(missedTpl({ missed: [{ ...Y, why: "down" }] }, ctx, nm, NOW, roster())), /wasn't written while Advisor was not running\. It's working again\./);
  // Still at a prompt, held, not on the roster, no roster, or still being retried: the lines as before.
  for (const [r, why] of [[roster({ prompt: true }), "at a prompt"], [roster({ held: { reason: "signin" } }), "held"], [new Map(), "not on the roster"], [null, "no roster"],
    [roster({ working: false }), "a state the roster can't read as working"], [roster({ working: undefined }), "no working reading at all"]]) {
    const h = toHtml(missedTpl({ missed: [Y, POSTY] }, ctx, nm, NOW, r));
    assert.equal((h.match(/role="status"/g) ?? []).length, 2, why); assert.doesNotMatch(h, /working again/, why);
  }
  const live = toHtml(missedTpl({ missed: [{ ...M, ended: false }, POSTY] }, ctx, nm, NOW, roster()));
  assert.match(live, /This morning's front page hasn't been written yet: Advisor is waiting at a prompt in its terminal\..*See it in Needs you/s, "an occurrence still being retried keeps its banner");
  assert.match(live, /Yesterday's post wasn't written while Advisor was waiting at a prompt in its terminal\. It's working again\./, "the ended one beside it folds");
});

test("agentsOf's working is a positive reading only: a known running state and a known working or idle activity; anything unknown isn't", async () => {
  const { agentsOf } = await import("../web/places/work/list.mjs");
  const one = (/** @type {any} */ a) => agentsOf({ agents: [{ id: "x@y", name: "x", ...a }] }).get("x@y").working;
  assert.equal(one({ state: "running", about: { activity: "idle" } }), true);
  assert.equal(one({ state: "running", about: { activity: "working" } }), true);
  for (const [a, why] of [[{ state: "unknown", about: { activity: "idle" } }, "unknown state"], [{ state: "running", about: { activity: "unknown" } }, "unknown activity"],
    [{ state: "running" }, "no activity"], [{}, "nothing"], [{ state: "running", about: { activity: "needs-input" } }, "at a prompt"],
    [{ state: "waiting", about: { activity: "idle" } }, "waiting"], [{ state: "starting", about: { activity: "idle" } }, "starting"], [{ state: "stopped", about: { activity: "idle" } }, "stopped"],
    // At its usage limit: Core reads the activity unknown with a reset, and a limit on an idle-looking seat still holds it.
    [{ state: "running", about: { activity: "unknown", usageLimit: { resetsAt: "2026-12-12T09:40:00Z" } } }, "usage limit, activity unknown"],
    [{ state: "running", about: { activity: "idle", usageLimit: { resetsAt: null } } }, "usage limit, idle"],
    [{ state: "running", about: { activity: "idle", signinNeeded: "claude" } }, "needs a sign-in"]]) {
    assert.equal(one(a), false, why);
  }
});

test("a writer at its usage limit keeps the miss's own line: it's still stuck, never 'working again'", async () => {
  const { agentsOf } = await import("../web/places/work/list.mjs");
  const Y = { ...M, at: "2026-12-11T06:45:01.186Z" };
  for (const about of [{ activity: "unknown", usageLimit: { resetsAt: "2026-12-12T09:40:00Z" } }, { activity: "idle", usageLimit: { resetsAt: null } }]) {
    const agents = agentsOf({ agents: [{ id: "dev-build@starter", name: "Advisor", state: "running", about }] });
    const h = toHtml(missedTpl({ missed: [Y] }, ctx, () => "Advisor", NOW, agents));
    assert.match(h, /role="status"/); assert.doesNotMatch(h, /working again/);
  }
  // The same seat working again, through the real agentsOf: it folds.
  const back = agentsOf({ agents: [{ id: "dev-build@starter", name: "Advisor", state: "running", about: { activity: "idle" } }] });
  assert.match(toHtml(missedTpl({ missed: [Y] }, ctx, () => "Advisor", NOW, back)), /It's working again\./);
});
