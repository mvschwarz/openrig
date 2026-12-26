// Every team's front page is a default duty with no extra setup step. The skill installs and keeps it: due at the next 07:00
// in the owner's time zone, settled to a day once it has fired, never doubled; draft post (every team's daily reminder) makes sure of it;
// draft front-page writes a short page on a quiet night, refuses a second page for the day, and says when something couldn't be read.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reminder, zoneWords, secondsToFront, secondsToLocal, frontPageReminders, ensureFrontPage, settleFrontPage, settlePost, postFrontPage, registrarEnv, DUTY_WORDS, REZONE_WORDS, POST_AT, JOURNAL_AT, journalDue, settleJournal } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";
import { loadPress, fileNext, filePage, renderPost, draftFrontPage, needsOf, FRONT_WORDS, QUIET_WORDS, postsInWindow } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs";

const STUDIO_DIR = process.env.OPENRIG_STUDIO_UI_DIR || fileURLToPath(new URL("..", import.meta.url));
const press = await loadPress(STUDIO_DIR);
const skip = press ? false : "needs OPENRIG_STUDIO_UI_DIR with server/places/lib/press.mjs";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "front-duty-"));
const LA = "America/Los_Angeles";
const job = (o) => ({ jobId: "j1", policy: "periodic-reminder", state: "active", targetSession: "lead@team", intervalSeconds: 86400, lastFireAt: null, specYaml: "message: \"… node /s/digests.mjs draft front-page --tz America/Los_Angeles …\"", ...o });
const runWith = (jobs) => (args) => { if (args[0] === "watchdog" && args[1] === "list") return jobs; throw new Error(`unexpected ${args.join(" ")}`); };

test("the clock: due at the next 07:00 in the owner's zone; a time zone said as a person says it", () => {
  // 02:00 Pacific -> 07:00 the same morning; 07:30 Pacific -> 07:00 tomorrow; within a minute of 07:00 -> tomorrow.
  assert.equal(secondsToFront(LA, Date.parse("2026-12-07T10:00:00Z")), 5 * 3600);
  assert.equal(secondsToFront(LA, Date.parse("2026-12-07T15:30:00Z")), 23.5 * 3600);
  assert.equal(secondsToFront(LA, Date.parse("2026-12-07T14:59:30Z")), 24 * 3600 + 30);
  // Summer time: 07:00 PDT is 14:00Z.
  assert.equal(secondsToFront(LA, Date.parse("2026-07-01T12:00:00Z")), 2 * 3600);
  assert.equal(zoneWords(LA), "Pacific Time");
  assert.equal(DUTY_WORDS(LA), "Your team's daily front page is now set up: the reminder comes at 07:00 Pacific Time each morning.");
});

test("the reminder's words, and its first interval", () => {
  const r = reminder({ kind: "front-page", name: LA, lead: "lead@team", me: "lead@team", specDir: "/tmp/s", interval: 16200 });
  assert.match(r.yaml, /Write today's front page in the Press \(digests skill\)\. Run node .*digests\.mjs draft front-page --tz America\/Los_Angeles, then write the page in your own words from the draft: the 24 hours since yesterday morning, 07:00 to 07:00 Pacific Time, up to when you run it\. If the draft says nothing happened, write the short quiet-day page \(the skill says how\): a morning with no page reads as broken\./);
  assert.equal(r.args[r.args.indexOf("--interval-seconds") + 1], "16200");
});

test("the first 07:00 uses the offset after a daylight-saving change", () => {
  for (const [now, due] of [
    ["2026-03-08T08:00:00Z", "2026-03-08T14:00:00Z"],
    ["2026-11-01T07:00:00Z", "2026-11-01T15:00:00Z"],
  ]) {
    const at = Date.parse(now);
    assert.equal(at + secondsToFront(LA, at) * 1000, Date.parse(due));
  }
});

test("after each firing the interval keeps 07:00 across daylight-saving changes", () => {
  for (const [lastFireAt, intervalSeconds, expected] of [
    ["2026-03-07T15:00:00Z", 86400, 82800],
    ["2026-03-08T14:00:00Z", 82800, 86400],
    ["2026-10-31T14:00:00Z", 86400, 90000],
    ["2026-11-01T15:00:00Z", 90000, 86400],
    ["2026-12-07T05:45:00Z", 120, 33300],
  ]) {
    const updates = [];
    settleFrontPage({ run: runWith([job({ lastFireAt, intervalSeconds })]), update: (id, seconds) => updates.push({ id, seconds }), lead: "lead@team", tz: LA });
    assert.deepEqual(updates, [{ id: "j1", seconds: expected }]);
  }
});

test("one front page per location: an active reminder (whoever it targets) is kept; none registers one due at 07:00; an unreadable list registers nothing", () => {
  const registered = [];
  const register = (args) => { registered.push(args); return { jobId: "new1" }; };
  const specDir = tmp();
  assert.deepEqual(ensureFrontPage({ run: runWith([job({ targetSession: "other-lead@team" })]), register, lead: "lead@team", tz: LA, specDir }), { kept: ["j1"] });
  assert.deepEqual(ensureFrontPage({ run: runWith([job({ state: "stopped" }), job({ jobId: "p1", specYaml: "draft post --pod team" })]), register, lead: "lead@team", tz: LA, specDir, now: Date.parse("2026-12-07T10:00:00Z") }),
    { added: "new1", words: DUTY_WORDS(LA) });
  assert.equal(registered.length, 1);
  assert.equal(registered[0][registered[0].indexOf("--interval-seconds") + 1], String(5 * 3600), "due at 07:00 Pacific");
  assert.ok(fs.readFileSync(path.join(specDir, "front-page-America-Los_Angeles.yaml"), "utf8").includes("draft front-page"));
  assert.deepEqual(ensureFrontPage({ run: () => { throw new Error("down"); }, register, lead: "lead@team", tz: LA, specDir }), { unread: true });
  assert.equal(registered.length, 1, "nothing more registered");
  assert.deepEqual(frontPageReminders(runWith([job({ specYaml: "draft front-pages --x" })])), [], "only the front page's own command");
});

test("settling: once it has fired, a job still on its first interval becomes a day; never before it fires, never another lead's", () => {
  const updated = [];
  const update = (id) => updated.push(id);
  assert.deepEqual(settleFrontPage({ run: runWith([job({ intervalSeconds: 16200, lastFireAt: null })]), update, lead: "lead@team", tz: LA }), []);
  assert.deepEqual(settleFrontPage({ run: runWith([job({ intervalSeconds: 16200, lastFireAt: "2026-12-07T15:00:00Z", targetSession: "other@team" })]), update, lead: "lead@team", tz: LA }), []);
  assert.deepEqual(settleFrontPage({ run: runWith([job({ intervalSeconds: 86400, lastFireAt: "2026-12-07T15:00:00Z" })]), update, lead: "lead@team", tz: LA }), []);
  assert.deepEqual(settleFrontPage({ run: runWith([job({ intervalSeconds: 16200, lastFireAt: "2026-12-07T15:00:00Z" })]), update, lead: "lead@team", tz: LA }), ["j1"]);
  assert.deepEqual(updated, ["j1"]);
});

test("draft post makes sure of it: only the pod's lead, only with the Press, only when missing; never a stop", () => {
  const registered = [], register = (a) => { registered.push(a); return { jobId: "n" }; };
  const pod = { pod: "team", seats: ["team-lead@r", "builder@r"], me: "team-lead@r" };
  const base = { register, tz: LA, specDir: tmp() };
  assert.equal(postFrontPage({ ...base, press: true, pod, run: runWith([]) }), DUTY_WORDS(LA));
  assert.equal(postFrontPage({ ...base, press: true, pod, run: runWith([job()]) }), null, "already there");
  assert.equal(postFrontPage({ ...base, press: true, pod: { ...pod, me: "builder@r" }, run: runWith([]) }), null, "not the lead");
  assert.equal(postFrontPage({ ...base, press: false, pod, run: runWith([]) }), null, "an older Studio version without the Press");
  assert.equal(postFrontPage({ ...base, press: true, pod, run: () => { throw new Error("down"); } }), null, "a failure never stops the post");
  assert.equal(registered.length, 1);
});

test("a missing front page belongs to whoever owns the team's standing post: the installer's survives a lead handover", () => {
  const pod = { pod: "team", seats: ["team-lead@r", "builder@r"], me: "team-lead@r" };
  const post = (o) => ({ jobId: "p1", policy: "periodic-reminder", state: "active", targetSession: "team-lead@r", intervalSeconds: 86400,
    specYaml: 'message: "node /s/digests.mjs draft post --pod team, then write post."', ...o });
  const go = (jobs) => {
    const as = [], plain = [];
    const words = postFrontPage({ press: true, pod, run: runWith(jobs), register: (a) => { plain.push(a); return { jobId: "n" }; },
      registerAs: (who, a) => { as.push({ who, a }); return { jobId: "n" }; }, tz: LA, specDir: tmp() });
    return { words, as, plain };
  };
  const by = (a) => a[a.indexOf("--registered-by") + 1];
  // The post is the installer's (no occupant generation): the front page is registered as the installer, through its own identity.
  const inst = go([post({ registeredBySession: "openrig-studio", registeredByGeneration: null })]);
  assert.equal(inst.words, DUTY_WORDS(LA));
  assert.deepEqual([inst.as.length, inst.plain.length, inst.as[0].who, by(inst.as[0].a)], [1, 0, "openrig-studio", "openrig-studio"]);
  // A team that set its own Press up (the post is the lead's, with a generation), another pod's post, or no post: the lead, as before.
  for (const jobs of [[post({ registeredBySession: "team-lead@r", registeredByGeneration: "g1" })],
    [post({ registeredBySession: "openrig-studio", registeredByGeneration: null, specYaml: 'message: "node /s/digests.mjs draft post --pod team-x"' })], []]) {
    const r = go(jobs);
    assert.deepEqual([r.as.length, r.plain.length, by(r.plain[0])], [0, 1, "team-lead@r"], JSON.stringify(jobs));
  }
  // The list leaves the owner out: it's read from the job itself; unreadable means the lead.
  const runShow = (args) => args[1] === "list" ? [post({})] : { job: post({ registeredBySession: "openrig-studio", registeredByGeneration: null }) };
  const shown = []; postFrontPage({ press: true, pod, run: runShow, register: () => { throw new Error("never"); }, registerAs: (who) => { shown.push(who); return {}; }, tz: LA, specDir: tmp() });
  assert.deepEqual(shown, ["openrig-studio"]);
  const showDown = (a) => { if (a[1] === "list") return [post({})]; throw new Error("show down"); };
  const lead = []; postFrontPage({ press: true, pod, run: showDown, register: (a) => { lead.push(by(a)); return {}; }, registerAs: () => { throw new Error("never"); }, tz: LA, specDir: tmp() });
  assert.deepEqual(lead, ["team-lead@r"]);
});

test("the registrar's environment: Core's caller is the registrar, never the calling seat", () => {
  const env = registrarEnv("openrig-studio", { PATH: "/bin", OPENRIG_SESSION_NAME: "team-lead@r", OPENRIG_NODE_ID: "n1", RIGGED_NODE_ID: "n1", RIGGED_SESSION_NAME: "team-lead@r", OPENRIG_OCCUPANT_GENERATION: "g1" });
  assert.deepEqual(env, { PATH: "/bin", OPENRIG_SESSION_NAME: "openrig-studio" });
});

test("waiting items carry when they were asked (Needs you's createdAt, else updatedAt)", () => {
  const p = { NEED_REF: /^[A-Z]{2,4}-\d{1,6}$/ };
  const got = needsOf({ items: [{ reference: { ref: "GEN-0003" }, title: "T", createdAt: "2026-12-07T09:00:00Z" }, { reference: { ref: "GEN-0004" }, title: "U", updatedAt: "2026-12-06T09:00:00Z" }] }, p);
  assert.deepEqual(got.map((n) => n.asked), ["2026-12-07T09:00:00Z", "2026-12-06T09:00:00Z"]);
});

test("the front page's three answers: today's already written; a quiet night writes the short quiet-day page; a failed read isn't quiet", { skip }, () => {
  const D = "2030-01-14", night = { at: new Date(`${D}T05:00:00Z`) };   // within the band (to 07:00 Pacific, 15:00Z)
  // A quiet night: no pieces, nothing new waiting (an old ask doesn't count).
  const quiet = tmp();
  const q = draftFrontPage(quiet, { date: D, author: "lead@t", timeZone: LA, open: [{ ref: "GEN-0001", asked: "2029-12-01T00:00:00Z" }] }, press);
  assert.equal(q.quiet, FRONT_WORDS.quiet("Sun 07:00", "Mon 07:00"));
  assert.match(q.quiet, /^Nothing happened since yesterday morning \(no posts, journals, work finished since a team's last post or new waiting items between Sun 07:00 and Mon 07:00\)\. Write the short quiet-day page: "A quiet day: nothing new since yesterday\."/);
  assert.doesNotMatch(q.quiet, /Write no front page/, "a quiet morning still gets its page");
  assert.deepEqual(q.needs.map((n) => n.link), ["/needs?ref=GEN-0001"], "the decision still waiting is there to link");
  assert.equal(q.already, undefined);
  // A new ask in the night is news: not quiet.
  assert.equal(draftFrontPage(quiet, { date: D, author: "lead@t", timeZone: LA, open: [{ ref: "GEN-0002", asked: `${D}T04:00:00Z` }] }, press).quiet, undefined);
  // Needs you couldn't be read: not quiet, and said.
  const u = draftFrontPage(quiet, { date: D, author: "lead@t", timeZone: LA, open: [], needsUnread: "Studio's port isn't known." }, press);
  assert.equal(u.quiet, undefined, "a failed read is never a quiet day");
  assert.equal(u.couldntRead, "Couldn't read what's waiting on people in Needs you. That doesn't mean the day was quiet: write what you can, and say near the top, in the person's words, what they should check (for Needs you: \"Needs you wasn't checked for this page: open Needs you to see what's waiting on you.\").");
  // A night with a post: notes, not "nothing".
  const busy = tmp();
  fileNext(busy, { kind: "post", date: D, slug: "team" }, renderPost({ kind: "post", id: "team", date: D, team: "team", author: "lead@t", title: "Shipped", summary: "It shipped.", lines: [{ who: "lead@t", what: "Shipped it.", links: [] }] }, { press, ...night }), press);
  const b = draftFrontPage(busy, { date: D, author: "lead@t", timeZone: LA }, press);
  assert.equal(b.quiet, undefined); assert.equal(b.otherPosts.length, 1);
  // Today's page already written: the answer says so (a correction keeps the earlier version).
  fs.mkdirSync(path.join(busy, D), { recursive: true }); fs.writeFileSync(path.join(busy, D, "front-page.html"), "<!doctype html><p>x</p>");
  assert.equal(draftFrontPage(busy, { date: D, author: "lead@t", timeZone: LA }, press).already, FRONT_WORDS.already);
});

// The team's saved zone: an owner's deliberate change, applied on this machine, moves the ONE reminder in place.
test("a saved zone change re-times the one reminder to the next 07:00 there and names the new zone; never a second job", () => {
  const dir = tmp(), registered = [], updates = [];
  const register = (args) => { registered.push(args); return { jobId: "new1" }; };
  const update = (id, secs, spec) => updates.push({ id, secs, spec: fs.readFileSync(spec, "utf8") });
  const UTC_JOB = job({ specYaml: "message: \"Run node /s/digests.mjs draft front-page --tz UTC, then write the page\"", lastEvaluationAt: "2026-12-07T06:30:00Z", registeredAt: "2026-12-06T10:00:00Z", lastFireAt: "2026-12-07T06:30:00Z" });
  // UTC -> Pacific at 10:00Z: the next 07:00 Pacific is 15:00Z today, 8.5 h after the last evaluation (the base rig watchdog update uses).
  const got = ensureFrontPage({ run: runWith([UTC_JOB]), register, update, lead: "lead@team", me: "lead@team", tz: LA, specDir: dir, now: Date.parse("2026-12-07T10:00:00Z") });
  assert.deepEqual([got.kept, got.rezoned, got.words], [["j1"], ["j1"], REZONE_WORDS(LA)]);
  assert.equal(REZONE_WORDS(LA), "Your team's daily front page now starts at 07:00 Pacific Time each morning.");
  assert.equal(registered.length, 0, "never a second job");
  assert.equal(updates.length, 1); assert.equal(updates[0].secs, 8.5 * 3600);
  assert.match(updates[0].spec, /draft front-page --tz America\/Los_Angeles/); assert.match(updates[0].spec, /to 07:00 Pacific Time/);
  assert.match(updates[0].spec, /session: lead@team/, "the same target: rig refuses a change of target");
  // Never fired: measured from its registration.
  updates.length = 0;
  ensureFrontPage({ run: runWith([{ ...UTC_JOB, lastEvaluationAt: null, lastFireAt: null }]), register, update, lead: "lead@team", tz: LA, specDir: dir, now: Date.parse("2026-12-07T10:00:00Z") });
  assert.equal(updates[0].secs, Date.parse("2026-12-07T15:00:00Z") / 1000 - Date.parse("2026-12-06T10:00:00Z") / 1000);
});

test("CONTROL: the same zone, a reminder with no zone of its own (registered by hand), or no update function: nothing moves", () => {
  const dir = tmp(), updates = [], register = () => { throw new Error("never"); };
  const update = (id, secs) => updates.push({ id, secs });
  const at = { lastEvaluationAt: "2026-12-07T06:30:00Z", now: Date.parse("2026-12-07T10:00:00Z") };
  for (const [j, tz, upd] of [
    [job({ lastEvaluationAt: at.lastEvaluationAt }), LA, update],                                               // already Pacific
    [job({ specYaml: "message: \"node /x/digests.mjs draft front-page, then write it\"", lastEvaluationAt: at.lastEvaluationAt }), LA, update],   // one registered by hand
    [job({ specYaml: "message: \"node /s/digests.mjs draft front-page --tz UTC\"", lastEvaluationAt: at.lastEvaluationAt }), LA, null],   // a caller without update
  ]) {
    const got = ensureFrontPage({ run: runWith([j]), register, update: upd, lead: "lead@team", tz, specDir: dir, now: at.now });
    assert.deepEqual(got, { kept: ["j1"] });
  }
  assert.equal(updates.length, 0);
});

test("draft post says the move in one line, and the front page's spec zone follows it", () => {
  const dir = tmp(), updates = [];
  const pod = { me: "lead@team", seats: ["lead@team"], lead: "lead@team" };
  const UTC_JOB = job({ specYaml: "message: \"node /s/digests.mjs draft front-page --tz UTC\"", lastEvaluationAt: "2026-12-07T06:30:00Z" });
  const words = postFrontPage({ press: true, pod, run: runWith([UTC_JOB]), register: () => ({}), update: (id, secs, spec) => updates.push(id), tz: LA, saved: LA, specDir: dir, now: Date.parse("2026-12-07T10:00:00Z") });
  // With no saved zone, never re-timed to the machine's own zone.
  assert.equal(postFrontPage({ press: true, pod, run: runWith([UTC_JOB]), register: () => ({}), update: () => { throw new Error("never"); }, tz: LA, specDir: dir, now: Date.parse("2026-12-07T10:00:00Z") }), null);
  assert.equal(words, REZONE_WORDS(LA)); assert.deepEqual(updates, ["j1"]);
  assert.equal(postFrontPage({ press: true, pod, run: runWith([job({ lastEvaluationAt: "2026-12-07T14:30:00Z" })]), register: () => ({}), update: () => { throw new Error("never"); }, tz: LA, specDir: dir }), null, "nothing to say when nothing moved");
});

// A machine that runs more than one Studio: the front page that draft post registers, or moves to a new zone, names the same Studio
// config as the post it came from, so it reaches that Studio when it fires.
test("draft post's front page keeps its Studio config: a reminder it registers or moves names the same --config", () => {
  const pod = { me: "lead@team", seats: ["lead@team"], lead: "lead@team" }, cfg = "/s/second/studio-ui.json";
  const added = [];
  const words = postFrontPage({ press: true, pod, run: runWith([]), register: (a) => { added.push(fs.readFileSync(a[a.indexOf("--spec") + 1], "utf8")); return { jobId: "n" }; },
    tz: LA, specDir: tmp(), config: cfg, now: Date.parse("2026-12-07T10:00:00Z") });
  assert.equal(words, DUTY_WORDS(LA));
  assert.match(added[0], /draft front-page --tz America\/Los_Angeles --config \/s\/second\/studio-ui\.json,/);
  assert.match(added[0], /write front-page <your page> --config \/s\/second\/studio-ui\.json\./);
  const moved = [];
  const UTC_JOB = job({ specYaml: "message: \"node /s/digests.mjs draft front-page --tz UTC --config /s/second/studio-ui.json\"", lastEvaluationAt: "2026-12-07T06:30:00Z" });
  assert.equal(postFrontPage({ press: true, pod, run: runWith([UTC_JOB]), register: () => { throw new Error("never"); }, update: (id, secs, spec) => moved.push(fs.readFileSync(spec, "utf8")),
    tz: LA, saved: LA, specDir: tmp(), config: cfg, now: Date.parse("2026-12-07T10:00:00Z") }), REZONE_WORDS(LA));
  assert.match(moved[0], /draft front-page --tz America\/Los_Angeles --config \/s\/second\/studio-ui\.json,/, "a zone change keeps the config");
});

// The next day is the next calendar date. 23:30 Pacific on the eve of spring-forward: the next 07:00 is that same next
// morning (14:00Z, 6.5 hours), never a day later (now + 24 h lands past it, on 9 March).
test("the next local time steps the calendar date, never now + 24 h, through spring-forward and fall-back", () => {
  assert.equal(secondsToFront(LA, Date.parse("2026-03-08T07:30:00Z")), 6.5 * 3600);
  assert.equal(secondsToFront(LA, Date.parse("2026-11-01T06:30:00Z")), 8.5 * 3600, "23:30 PDT on fall-back eve: 07:00 PST is 8.5 h later");
  assert.equal(secondsToLocal(LA, Date.parse("2026-12-07T21:00:00Z"), 22, 0), 9 * 3600, "13:00 PST -> 22:00 PST");
});

// The team's post at 05:00 owner time: it tells the night, and the 07:00 front page reads it.
test("a post reminder from install time (14:00) moves to 05:00 on its next post; other pods' and leads' reminders, and an aligned one, stay", () => {
  assert.deepEqual(POST_AT, { hh: 5, mm: 0 });
  const post = (o) => ({ jobId: "p1", policy: "periodic-reminder", state: "active", targetSession: "lead@team", intervalSeconds: 86400,
    lastEvaluationAt: "2026-12-07T22:00:00Z", specYaml: "message: \"Write today's post: node /s/digests.mjs draft post --pod team, then write post.\"", ...o });
  const jobs = [post({}), post({ jobId: "other-pod", specYaml: "message: \"node /s/digests.mjs draft post --pod team-b\"" }), post({ jobId: "other-lead", targetSession: "x@team" }),
    post({ jobId: "aligned", lastEvaluationAt: "2026-12-07T13:00:00Z", intervalSeconds: 86400 })];
  const updates = [];
  // The 14:00 PST post fired (22:00Z); a minute later its draft runs: the next 05:00 PST is 13:00Z tomorrow, 15 h after that firing.
  const got = settlePost({ run: runWith(jobs), update: (id, secs) => updates.push([id, secs]), pod: "team", lead: "lead@team", tz: LA, now: Date.parse("2026-12-07T22:01:00Z") });
  assert.deepEqual(updates, [["p1", 15 * 3600]]); assert.deepEqual(got, ["p1"]);
});

test("a post drafted just before the new 05:00 after a zone change keeps a daily reminder, measured from each job's base", () => {
  const post = (o) => job({ jobId: "p1", lastEvaluationAt: "2026-12-07T11:00:00Z", lastFireAt: "2026-12-07T11:00:00Z",
    registeredAt: "2026-12-06T22:00:00Z", specYaml: "message: \"node /s/digests.mjs draft post --pod team\"", ...o });
  const jobs = [post({}), post({ jobId: "registered", lastEvaluationAt: null, lastFireAt: null, registeredAt: "2026-12-07T11:00:00Z" }),
    post({ jobId: "aligned", lastEvaluationAt: "2026-12-06T13:00:00Z", lastFireAt: "2026-12-06T13:00:00Z" }),
    post({ jobId: "near", intervalSeconds: 26 * 3600 - 59 })];
  const updates = [];
  // The owner moved from Central to Pacific: 05:00 CST was 11:00Z; the draft runs at 04:30 PST, before the new 05:00 (13:00Z).
  // Today's post is already drafted. Tomorrow's 05:00 is 26 h from the old firing, so the reminder must not repeat every 2 h.
  const got = settlePost({ run: runWith(jobs), update: (id, secs) => updates.push([id, secs]), pod: "team", lead: "lead@team", tz: LA, now: Date.parse("2026-12-07T12:30:00Z") });
  assert.deepEqual(updates, [["p1", 26 * 3600], ["registered", 26 * 3600]]); assert.deepEqual(got, ["p1", "registered"]);
});

test("a post first delivered late in the evening keeps tomorrow's 05:00, not the day after", () => {
  const jobs = [job({ lastEvaluationAt: "2026-12-08T04:00:00Z", lastFireAt: "2026-12-08T04:00:00Z",
    specYaml: "message: \"node /s/digests.mjs draft post --pod team\"" })];
  const updates = [];
  // The 05:00 PST reminder was first delivered at 20:00 PST (04:00Z); its draft runs at 20:05.
  // Tomorrow's 05:00 is 9 h from that firing and must not be skipped.
  const got = settlePost({ run: runWith(jobs), update: (id, secs) => updates.push([id, secs]), pod: "team", lead: "lead@team", tz: LA, now: Date.parse("2026-12-08T04:05:00Z") });
  assert.deepEqual(updates, [["j1", 9 * 3600]]); assert.deepEqual(got, ["j1"]);
});

// A workstream's journal at 06:00 owner time: after the 05:00 posts, before the 07:00 front page.
test("a journal reminder is first due at the next 06:00 and is kept there after each firing; other workstreams' and leads' stay", () => {
  assert.deepEqual(JOURNAL_AT, { hh: 6, mm: 0 });
  assert.equal(journalDue(LA, Date.parse("2026-12-16T21:00:00Z")), Date.parse("2026-12-17T14:00:00Z") / 1000 - Date.parse("2026-12-16T21:00:00Z") / 1000, "13:00 PST -> 06:00 PST tomorrow");
  const j = (o) => ({ jobId: "j1", policy: "periodic-reminder", state: "active", targetSession: "pay-lead@yard", intervalSeconds: 62100,
    lastEvaluationAt: "2026-12-17T14:00:00Z", specYaml: "message: \"Write today's payments journal: node /s/digests.mjs draft journal payments --config /c.json\"", ...o });
  const jobs = [j({}), j({ jobId: "other-ws", specYaml: "message: \"node /s/digests.mjs draft journal payments-2\"" }), j({ jobId: "other-lead", targetSession: "x@yard" }),
    j({ jobId: "aligned", lastEvaluationAt: "2026-12-17T14:00:00Z", intervalSeconds: 86400 })];
  const updates = [];
  // It fired at 06:00 PST (14:00Z); its draft runs a minute later: the next 06:00 PST is a day after that firing.
  const got = settleJournal({ run: runWith(jobs), update: (id, secs) => updates.push([id, secs]), workstream: "payments", lead: "pay-lead@yard", tz: LA, now: Date.parse("2026-12-17T14:01:00Z") });
  assert.deepEqual(updates, [["j1", 86400]]); assert.deepEqual(got, ["j1"]);
  assert.match(reminder({ kind: "journal", name: "payments", lead: "pay-lead@yard", me: "openrig-studio", specDir: "/s", interval: 3600, config: "/c.json" }).args.join(" "), /--interval-seconds 3600/);
});

test("a journal drafted just before the new 06:00 after a zone change keeps a daily reminder, measured from each job's base", () => {
  const j = (o) => job({ targetSession: "pay-lead@yard", lastEvaluationAt: "2026-12-17T12:00:00Z", lastFireAt: "2026-12-17T12:00:00Z",
    registeredAt: "2026-12-16T21:00:00Z", specYaml: "message: \"node /s/digests.mjs draft journal payments --config /c.json\"", ...o });
  const jobs = [j({}), j({ jobId: "registered", lastEvaluationAt: null, lastFireAt: null, registeredAt: "2026-12-17T12:00:00Z" }),
    j({ jobId: "aligned", lastEvaluationAt: "2026-12-16T14:00:00Z", lastFireAt: "2026-12-16T14:00:00Z" }),
    j({ jobId: "near", intervalSeconds: 26 * 3600 - 59 })];
  const updates = [];
  // 06:00 CST was 12:00Z; after moving to Pacific the draft runs at 05:30 PST, before the new 06:00 (14:00Z).
  // Tomorrow's 06:00 is 26 h from that firing, rather than a 2 h interval that repeats through the day.
  const got = settleJournal({ run: runWith(jobs), update: (id, secs) => updates.push([id, secs]), workstream: "payments", lead: "pay-lead@yard", tz: LA, now: Date.parse("2026-12-17T13:30:00Z") });
  assert.deepEqual(updates, [["j1", 26 * 3600], ["registered", 26 * 3600]]); assert.deepEqual(got, ["j1", "registered"]);
});

test("post and journal reminders skip to the following local day across daylight-saving changes", () => {
  for (const [settle, scope, command, lastEvaluationAt, now, hours] of [
    [settlePost, { pod: "team" }, "post --pod team", "2026-03-07T11:00:00Z", "2026-03-07T12:30:00Z", 25],
    [settlePost, { pod: "team" }, "post --pod team", "2026-10-31T10:00:00Z", "2026-10-31T11:30:00Z", 27],
    [settleJournal, { workstream: "payments" }, "journal payments", "2026-03-07T12:00:00Z", "2026-03-07T13:30:00Z", 25],
    [settleJournal, { workstream: "payments" }, "journal payments", "2026-10-31T11:00:00Z", "2026-10-31T12:30:00Z", 27],
  ]) {
    const updates = [];
    const got = settle({ run: runWith([job({ lastEvaluationAt, specYaml: `message: \"node /s/digests.mjs draft ${command}\"` })]),
      update: (id, secs) => updates.push([id, secs]), ...scope, lead: "lead@team", tz: LA, now: Date.parse(now) });
    assert.deepEqual(updates, [["j1", hours * 3600]], `${command} from ${lastEvaluationAt}`); assert.deepEqual(got, ["j1"]);
  }
});

test("the daily post's window: posts other agents wrote in the day are in it (to link), the team's own previous post bounds it", { skip }, () => {
  const dir = tmp(), D = "2026-12-07";
  const file = (slug, author, at, date = D) => fileNext(dir, { kind: "post", date, slug }, renderPost({ kind: "post", id: slug, date, team: slug, author, title: `${slug} at ${at}`,
    summary: "Done.", lines: [{ who: author, what: "Did it.", links: [] }] }, { press, at: new Date(at) }), press);
  file("team", "lead@team", "2026-12-07T06:00:00Z", "2026-12-06");   // yesterday's 22:00 PST team post
  file("design", "helper@team", "2026-12-07T22:00:00Z");   // 14:00 PST: a daytime post by another agent
  const until = Date.parse("2026-12-08T06:00:00Z"), since = Date.parse("2026-12-07T06:00:00Z");
  const w = postsInWindow(dir, { since: until - 7 * 86400000, until, timeZone: LA }, press);
  assert.deepEqual(w.pieces.map((x) => x.slug), ["team", "design"]);
  assert.deepEqual(postsInWindow(dir, { since, until, timeZone: LA }, press).pieces.map((x) => x.slug), ["design"], "after the previous post: the daytime post only");
  // The next morning's front page reads the 24 hours since yesterday morning, so the daytime post itself is in it.
  assert.equal(draftFrontPage(dir, { date: "2026-12-08", author: "lead@team", timeZone: LA }, press).otherPosts.some((x) => x.id === "design"), true);
});

test("a quiet day's words: one line, the waiting decisions only if any, never a new question", () => {
  assert.equal(QUIET_WORDS.head, "A quiet day: nothing new since yesterday.");
  assert.equal(QUIET_WORDS.waiting(2), "2 decisions are waiting on you:"); assert.equal(QUIET_WORDS.waiting(1), "1 decision is waiting on you:");
  assert.match(QUIET_WORDS.howTo, /only if any decisions wait/); assert.match(QUIET_WORDS.howTo, /no new question/);
  const src = fs.readFileSync(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /no post to write/, "a quiet day never skips its post");
  assert.match(src, /waitingOnYou: \(waiting\.needs \?\? \[\]\)/, "every decision waiting on the person, not only this team's");
});

test("every Press command is one plain command: a draft goes to --out, never a cd or a shell redirect (a nightly post would stall on 'cd with output redirection')", () => {
  const skill = fs.readFileSync(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/SKILL.md", import.meta.url), "utf8");
  const commands = skill.split("\n").filter((l) => /^node <this skill's folder>\/scripts\/digests\.mjs /.test(l));
  assert.ok(commands.length >= 5, "the skill's commands were found");
  for (const c of commands) { assert.doesNotMatch(c, /(^|\s)(>|\||&&|cd\s)/, c); }
  assert.ok(commands.filter((c) => / draft /.test(c)).every((c) => /--out <absolute path>\//.test(c)), "every draft names its --out");
  assert.match(skill, /Never `cd` first, and never a shell redirect/);
  const src = fs.readFileSync(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(typeof o !== "string" && flags\.out\) \{ fs\.writeFileSync\(flags\.out,/);
});

// A machine that runs more than one Studio: setup names the one to use (--config), and every command a reminder names carries it, so
// the reminder reaches that Studio when it fires, with nothing in the seat's environment.
test("a reminder set up with --config names it in every command it gives, and reads back as the same team and zone", async () => {
  const { teamOfSpec, sameTeam, WHOLE_RIG } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs");
  const cfg = "/Users/x/second-studio/studio-ui.json";
  const post = reminder({ kind: "post", name: WHOLE_RIG, team: { pod: WHOLE_RIG, rig: "yard", host: null }, lead: "writer@press", me: "registrar", specDir: "/s", config: cfg });
  assert.match(post.yaml, /draft post --pod @rig --rig yard --config \/Users\/x\/second-studio\/studio-ui\.json,/);
  assert.match(post.yaml, /write post <your draft> --config \/Users\/x\/second-studio\/studio-ui\.json\./);
  assert.ok(sameTeam(teamOfSpec(/message: (".*")/.exec(post.yaml)?.[1] ?? ""), { pod: WHOLE_RIG, rig: "yard" }), "still the same team");
  const front = reminder({ kind: "front-page", name: LA, lead: "writer@press", me: "registrar", specDir: "/s", config: cfg });
  assert.match(front.yaml, /draft front-page --tz America\/Los_Angeles --config \/Users\/x\/second-studio\/studio-ui\.json\b/);
  assert.match(front.yaml, /write front-page <your page> --config /);
  // Read back as this location's front page, its zone intact.
  const listed = frontPageReminders(() => [{ jobId: "f1", policy: "periodic-reminder", state: "active", targetSession: "writer@press", specYaml: front.yaml }]);
  assert.deepEqual(listed.map((h) => [h.jobId, h.zone]), [["f1", LA]]);
  // ensureFrontPage registers it with the config too.
  const specDir = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-")), seen = [];
  ensureFrontPage({ run: () => [], register: (args) => { seen.push(fs.readFileSync(args[args.indexOf("--spec") + 1], "utf8")); return { jobId: "n1" }; }, lead: "writer@press", me: "registrar", tz: LA, specDir, config: cfg });
  assert.match(seen[0], /draft front-page --tz America\/Los_Angeles --config /);
  // A path a shell would split is quoted; with no config, nothing is added.
  assert.match(reminder({ kind: "journal", name: "launch", lead: "l@r", me: "m", specDir: "/s", config: "/a b/studio-ui.json" }).yaml, /draft journal launch --config '\/a b\/studio-ui\.json'/);
  assert.doesNotMatch(reminder({ kind: "journal", name: "launch", lead: "l@r", me: "m", specDir: "/s" }).yaml, /--config/);
});
