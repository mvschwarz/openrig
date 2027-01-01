// Studio keeps every Press duty on its time (server/press-duties.mjs retimes): a post at 05:00, a journal at 06:00 and the front page at
// 07:00 in the owner's zone, whoever wrote and however. A stubbed watchdog, never the real CLI or daemon.
import test from "node:test";
import assert from "node:assert/strict";
import { retimes, nextSlot, pressDuties, REGISTRAR, dueOf, configHere } from "../server/press-duties.mjs";

const LA = "America/Los_Angeles";
const iso = (s) => new Date(s).toISOString();
const job = (o) => ({ jobId: "wd-1", policy: "periodic-reminder", state: "active", registeredBySession: REGISTRAR, registeredByGeneration: null,
  targetSession: "lab-lead@lab", specYaml: "… node digests.mjs draft post --pod lab …", intervalSeconds: 86400, ...o });

test("nextSlot: the next local time by calendar day, across a 23-hour and a 25-hour day", () => {
  // 2026-12-19 05:10 PST (13:10Z): the next 05:00 is tomorrow's, 13:00Z.
  assert.equal(iso(nextSlot(LA, Date.parse("2026-12-19T13:10:00Z"), 5, 0)), "2026-12-20T13:00:00.000Z");
  // 04:59 PST: today's.
  assert.equal(iso(nextSlot(LA, Date.parse("2026-12-19T12:59:00Z"), 5, 0)), "2026-12-19T13:00:00.000Z");
  // Spring forward (2026-03-08): Saturday 05:00 PST (13:00Z), then Sunday 05:00 PDT (12:00Z), 23 hours later.
  assert.equal(iso(nextSlot(LA, Date.parse("2026-03-07T13:00:00Z"), 5, 0)), "2026-03-08T12:00:00.000Z");
  // Fall back (2026-11-01): Saturday 05:00 PDT (12:00Z), then Sunday 05:00 PST (13:00Z), 25 hours later.
  assert.equal(iso(nextSlot(LA, Date.parse("2026-10-31T12:00:00Z"), 5, 0)), "2026-11-01T13:00:00.000Z");
});

test("retimes: A post settled from the evaluation before its firing (about two days) goes back to tomorrow 05:00", () => {
  // It fired at 05:00 PST today and the watchdog recorded that; the interval the skill set from yesterday's evaluation is 172761 s.
  const j = job({ lastEvaluationAt: "2026-12-19T13:00:05Z", intervalSeconds: 172761 });
  const now = Date.parse("2026-12-19T13:10:00Z");
  const [r] = retimes([j], { tz: LA, now });
  assert.deepEqual(r, { jobId: "wd-1", kind: "post", from: 172761, to: 86395, at: "2026-12-20T13:00:00.000Z" });
  assert.equal(iso(Date.parse(j.lastEvaluationAt) + r.to * 1000), "2026-12-20T13:00:00.000Z", "measured from its last evaluation, as watchdog update measures");
});

test("retimes: a journal that kept its first-fire interval (its lead wrote from its own job) goes to 06:00; the front page to 07:00", () => {
  const now = Date.parse("2026-12-19T15:10:00Z");
  const journal = job({ jobId: "wd-j", specYaml: "digests.mjs draft journal ops", lastEvaluationAt: "2026-12-19T14:00:00Z", intervalSeconds: 60770 });
  const front = job({ jobId: "wd-f", specYaml: "digests.mjs draft front-page", lastEvaluationAt: "2026-12-19T15:00:00Z", intervalSeconds: 3600 });
  assert.deepEqual(retimes([journal, front], { tz: LA, now }).map((x) => [x.jobId, x.at, x.to]),
    [["wd-j", "2026-12-20T14:00:00.000Z", 86400], ["wd-f", "2026-12-20T15:00:00.000Z", 86400]]);
});

test("retimes: left alone when it's on its time, due or firing now (its firing isn't recorded yet), not Studio's own, or no owner zone", () => {
  const now = Date.parse("2026-12-19T13:00:30Z");
  // On its time: tomorrow 05:00.
  assert.deepEqual(retimes([job({ lastEvaluationAt: "2026-12-19T13:00:00Z" })], { tz: LA, now: Date.parse("2026-12-19T13:10:00Z") }), []);
  // Due now (yesterday's evaluation + a day = today 05:00, past): re-timing from that base is the bug itself, so wait for the firing.
  const firing = job({ lastEvaluationAt: "2026-12-18T13:00:00Z" });
  assert.ok(dueOf(firing) <= now);
  assert.deepEqual(retimes([firing], { tz: LA, now }), []);
  const off = job({ lastEvaluationAt: "2026-12-19T13:00:05Z", intervalSeconds: 172761 });
  const later = Date.parse("2026-12-19T13:10:00Z");
  assert.deepEqual(retimes([{ ...off, registeredBySession: "openrig-other" }], { tz: LA, now: later }), [], "another non-seat registrar's");
  assert.deepEqual(retimes([{ ...off, state: "stopped" }], { tz: LA, now: later }), [], "a stopped one");
  assert.deepEqual(retimes([{ ...off, specYaml: "rig queue sweep" }], { tz: LA, now: later }), [], "not a Press duty");
  assert.deepEqual(retimes([off], { tz: null, now: later }), [], "no owner zone: never moved to this machine's");
  assert.deepEqual(retimes([{ ...off, specYaml: `${off.specYaml} --config /other/studio-ui.json` }], { tz: LA, now: later, configFile: "/mine/studio-ui.json" }), [], "another Studio's");
});

test("retimes: a seat's own journal (its lead set it up, with its first-fire interval) is put on its time too, never stopped", () => {
  const seat = job({ jobId: "wd-s", specYaml: "digests.mjs draft journal research", targetSession: "research-lead@lab", registeredBySession: "research-lead@lab", registeredByGeneration: "gen-1",
    lastEvaluationAt: "2026-12-20T14:00:00Z", intervalSeconds: 55678 });
  const at = Date.parse("2026-12-20T14:10:00Z"), here = new Set(["research-lead@lab"]);
  assert.deepEqual(retimes([seat], { tz: LA, now: at, seats: here }).map((x) => [x.jobId, x.to, x.at]), [["wd-s", 86400, "2026-12-21T14:00:00.000Z"]]);
  // Only a seat on this Studio's own roster.
  assert.deepEqual(retimes([seat], { tz: LA, now: at, seats: new Set(["other-lead@elsewhere"]) }), [], "another Studio's seat");
  assert.deepEqual(retimes([seat], { tz: LA, now: at }), [], "no roster read: Studio's own only");
});

test("retimes: across a clock change, the day after reads 25 hours (fall back) so it stays at 05:00", () => {
  // Saturday 2026-10-31 05:00 PDT fired; a plain day would land Sunday 04:00 PST.
  const [r] = retimes([job({ lastEvaluationAt: "2026-10-31T12:00:00Z" })], { tz: LA, now: Date.parse("2026-10-31T12:10:00Z") });
  assert.deepEqual([r.to, r.at], [90000, "2026-11-01T13:00:00.000Z"]);
});

test("each check re-times Studio's own drifted duties through watchdog update, as Studio, and says so once", async () => {
  const jobs = [job({ lastEvaluationAt: "2026-12-19T13:00:05Z", intervalSeconds: 172761, registeredAt: "2026-12-16T21:00:00Z" })];
  const calls = [], logs = [];
  const rig = async (args, { env } = {}) => {
    calls.push({ args, as: env?.OPENRIG_SESSION_NAME });
    const ok = (v) => ({ code: 0, out: JSON.stringify(v), err: "" });
    if (args[1] === "list") return ok({ jobs: jobs.filter((j) => j.state === "active") });
    if (args[1] === "update") { const j = jobs.find((x) => x.jobId === args[2]); j.intervalSeconds = Number(args[args.indexOf("--interval-seconds") + 1]); return ok({ job: j }); }
    return { code: 2, out: "", err: "unknown" };
  };
  const d = pressDuties({ readRoster: async () => null, rig, skill: async () => ({ code: 0, out: "", err: "" }), cfg: { owner: { timeZone: LA } },
    now: () => Date.parse("2026-12-19T13:10:00Z"), log: (l) => logs.push(l) });
  await d.check();
  const up = calls.filter((c) => c.args[1] === "update");
  assert.deepEqual(up.map((c) => [c.args[2], c.args[4], c.as]), [["wd-1", "86395", REGISTRAR]]);
  assert.equal(iso(dueOf(jobs[0])), "2026-12-20T13:00:00.000Z", "tomorrow 05:00");
  assert.equal(logs.filter((l) => /put back on its time/.test(l)).length, 1);
  await d.check();
  assert.equal(calls.filter((c) => c.args[1] === "update").length, 1, "on its time now: nothing more to do");
});

test("configHere: this Studio's --config as a whole argument, never a longer path that starts the same", () => {
  const f = "/a/studio-ui.json";
  assert.equal(configHere(`node digests.mjs draft post --config ${f} --pod lab`, f), true);
  assert.equal(configHere(`node digests.mjs draft post --config '${f}'`, f), true);
  assert.equal(configHere(`node digests.mjs draft post --config ${f}`, f), true, "at the end");
  assert.equal(configHere(`node digests.mjs draft post --config ${f}.bak --pod lab`, f), false);
  assert.equal(configHere(`node digests.mjs draft post --config /a/studio-ui.jsonx`, f), false);
  assert.equal(configHere("anything", null), true, "one Studio on the machine: every spec is its own");
});

test("retimes: a shared roster isn't ownership. A seat's journal named for another Studio's --config is left to that Studio; its own Studio re-times it", () => {
  // Studio A (/a, Los Angeles) and Studio B (/b, UTC) share one Core roster. The seat's journal runs with A's config and sits at A's 06:00.
  const j = job({ jobId: "journal-a", specYaml: "node digests.mjs draft journal research --config /a/studio-ui.json", registeredBySession: "lab-lead@lab",
    registeredByGeneration: "generation-a", targetSession: "lab-lead@lab", lastEvaluationAt: "2026-12-19T14:00:00Z", intervalSeconds: 86400 });
  const seats = new Set(["lab-lead@lab"]);
  assert.deepEqual(retimes([j], { tz: "UTC", now: Date.parse("2026-12-19T15:10:00Z"), configFile: "/b/studio-ui.json", seats }), [], "B leaves A's journal alone");
  assert.deepEqual(retimes([j], { tz: LA, now: Date.parse("2026-12-19T15:10:00Z"), configFile: "/a/studio-ui.json", seats }), [], "A: already on its time");
  const drifted = { ...j, intervalSeconds: 60770 };
  assert.deepEqual(retimes([drifted], { tz: LA, now: Date.parse("2026-12-19T15:10:00Z"), configFile: "/a/studio-ui.json", seats }).map((x) => [x.jobId, x.to]), [["journal-a", 86400]], "A puts its own seat's journal back");
});

test("retimes: a reminder a few seconds behind the time just passed fires today, never moved to tomorrow", () => {
  const j = job({ lastEvaluationAt: "2026-12-19T13:00:05Z", intervalSeconds: 86400 });
  assert.deepEqual(retimes([j], { tz: LA, now: Date.parse("2026-12-20T13:00:01Z") }), []);
});

test("retimes: a front page keeps 07:00 in the zone its own reminder names, whatever Studio's owner zone", () => {
  const j = job({ specYaml: "… node digests.mjs draft front-page --tz UTC …", lastEvaluationAt: "2026-12-20T07:30:00Z", intervalSeconds: 86400 });
  const r = retimes([j], { tz: LA, now: Date.parse("2026-12-20T08:00:00Z") });
  assert.equal(r.length, 1); assert.equal(r[0].at, "2026-12-21T07:00:00.000Z", "07:00 in UTC, not 07:00 in Los Angeles");
});

// The skill's own reminder text (digests.mjs reminder(), as a self-hosted Studio's setup registers it, read back from a Linux test machine's
// watchdog): the --config word is followed by ", write", ", then" or the sentence's last "." inside the JSON message, never a space or the end.
// A Studio started with --config re-times its own duties only if it knows these as its own; before, it knew none and moved nothing.
const CFG = "/home/owner/studio/studio-ui.json";
const SKILL = "/home/owner/.openrig/plugins/openrig-core/skills/digests/scripts/digests.mjs";
const skillPost = `policy: periodic-reminder\ntarget:\n  session: lab-lead@lab\nmessage: "Write today's post for lab in the Press (digests skill): node ${SKILL} draft post --pod lab --config ${CFG}, write each line's sentence from its facts and a title, then node ${SKILL} write post <your draft> --config ${CFG}."\n`;
const skillFront = (tz) => `policy: periodic-reminder\ntarget:\n  session: lab-lead@lab\nmessage: "Write today's front page in the Press (digests skill). Run node ${SKILL} draft front-page --tz ${tz} --config ${CFG}, then write the page in your own words from the draft. Then node ${SKILL} write front-page <your page> --config ${CFG}."\n`;

test("retimes: a Studio started with --config knows its duties by the skill's own reminder text, and puts them back on their times", () => {
  const now = Date.parse("2026-12-19T13:10:00Z");
  const post = job({ jobId: "wd-p", specYaml: skillPost, lastEvaluationAt: "2026-12-19T13:00:05Z", intervalSeconds: 172761 });
  assert.deepEqual(retimes([post], { tz: LA, now, configFile: CFG }).map((x) => [x.jobId, x.at]), [["wd-p", "2026-12-20T13:00:00.000Z"]], "the post, drifted to two days");
  const front = job({ jobId: "wd-f", specYaml: skillFront(LA), lastEvaluationAt: "2026-12-19T15:00:00Z", intervalSeconds: 3600 });
  assert.deepEqual(retimes([front], { tz: LA, now: Date.parse("2026-12-19T15:10:00Z"), configFile: CFG }).map((x) => [x.jobId, x.at]), [["wd-f", "2026-12-20T15:00:00.000Z"]], "the front page, an hour out");
  // Another Studio's config in the same words is still never this one's.
  assert.deepEqual(retimes([{ ...post, specYaml: skillPost.replaceAll(CFG, "/home/owner/other/studio-ui.json") }], { tz: LA, now, configFile: CFG }), []);
  assert.deepEqual(retimes([{ ...post, specYaml: skillPost.replaceAll(CFG, `${CFG}.bak`) }], { tz: LA, now, configFile: CFG }), [], "a longer path that starts the same");
});

test("retimes: after a restart the front page keeps 07:00 in its own reminder's --tz, in the skill's real words, when the owner zone differs", () => {
  // The reminder says New York; the Studio's owner zone is now Chicago. 07:00 New York is 12:00Z; an hour out, it goes back to 12:00Z, not 13:00Z.
  const front = job({ jobId: "wd-f", specYaml: skillFront("America/New_York"), lastEvaluationAt: "2026-12-19T12:00:00Z", intervalSeconds: 90000 });
  assert.deepEqual(retimes([front], { tz: "America/Chicago", now: Date.parse("2026-12-19T12:10:00Z"), configFile: CFG }).map((x) => [x.jobId, x.at]), [["wd-f", "2026-12-20T12:00:00.000Z"]]);
});
