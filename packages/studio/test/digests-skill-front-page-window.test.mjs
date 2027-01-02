// The morning front page covers a window that has ended, every morning, after an evening install or restart too. A reminder that comes
// before 07:00 (delivered late after a restart) writes the page whose 24 hours are complete, never this morning's early; a page written
// before its window ended never stops the 07:00 run from writing the whole page. Checked with a simulated clock (OPENRIG_DIGESTS_NOW), with
// Studio's own Press module and the script itself against a fake `rig` and a fake Needs you. Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { loadPress, fileNext, draftFrontPage, frontPageDay, frontWaitMs, readDay, FRONT_WORDS, FRONT_WAIT_MS } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs";

const STUDIO_DIR = process.env.OPENRIG_STUDIO_UI_DIR || fileURLToPath(new URL("..", import.meta.url));
const press = await loadPress(STUDIO_DIR);
const skip = press ? false : "needs OPENRIG_STUDIO_UI_DIR with server/places/lib/press.mjs";
const script = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url));
const run$ = promisify(execFile);
const LA = "America/Los_Angeles";
const Z = (s) => Date.parse(s);
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "front-window-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
// Friday 18 and Saturday 19 December, Pacific Time (UTC-8): 07:00 there is 15:00Z.
const FRI = "2026-12-18", SAT = "2026-12-19";
const RESTART = Z("2026-12-19T08:44:00Z");      // Sat 00:44 PT: an evening restart's late reminder
const MORNING = Z("2026-12-19T15:00:20Z");      // Sat 07:00 PT: the scheduled run

// ---- which page a run writes --------------------------------------------------------------------------------------------------------
test("a run before this morning's time writes the page whose 24 hours have ended; from the time on, today's up to now", () => {
  assert.deepEqual(frontPageDay(LA, RESTART), { date: FRI, until: null, early: true }, "00:44: Friday's page, to Friday 07:00");
  assert.deepEqual(frontPageDay(LA, Z("2026-12-18T07:30:00Z")), { date: "2026-12-17", until: Z("2026-12-18T07:30:00Z"), early: false }, "Thursday 23:30 (before midnight): Thursday's own page, late, up to now");
  assert.deepEqual(frontPageDay(LA, MORNING), { date: SAT, until: MORNING, early: false });
  assert.deepEqual(frontPageDay(LA, Z("2026-12-19T21:10:00Z")), { date: SAT, until: Z("2026-12-19T21:10:00Z"), early: false }, "a late run misses nothing");
  // Before the time, however close, it's the page whose 24 hours have ended: never this morning's, unfinished (06:58, a minute before).
  assert.deepEqual(frontPageDay(LA, Z("2026-12-19T14:58:00Z")), { date: FRI, until: null, early: true });
  assert.deepEqual(frontPageDay(LA, Z("2026-12-19T14:59:59Z")), { date: FRI, until: null, early: true });
  // The daily reminder that fires a moment before its minute waits for it (at most FRONT_WAIT_MS), then writes the morning's whole page.
  assert.equal(FRONT_WAIT_MS, 90_000);
  assert.equal(frontWaitMs(LA, Z("2026-12-19T14:59:30Z")), 30_000);
  assert.equal(frontWaitMs(LA, Z("2026-12-19T15:00:00Z") - FRONT_WAIT_MS), FRONT_WAIT_MS);
  assert.equal(frontWaitMs(LA, Z("2026-12-19T14:58:00Z")), 0, "two minutes early: no wait, the page before (a late reminder after a restart)");
  assert.equal(frontWaitMs(LA, MORNING), 0, "at or after the time: no wait");
  assert.equal(frontWaitMs(LA, Z("2026-12-19T14:59:30Z"), { throughNow: true }), 0, "a person's own choice never waits");
  assert.equal(frontWaitMs(LA, Z("2026-12-19T14:59:30Z"), { date: SAT }), 0);
  // A person's explicit choice is kept, and the band then says where it ends.
  assert.deepEqual(frontPageDay(LA, RESTART, { throughNow: true }), { date: SAT, until: RESTART, early: false });
  assert.deepEqual(frontPageDay(LA, RESTART, { date: "2026-12-10" }), { date: "2026-12-10", until: null, early: false });
});

test("the early run's notes: Friday's band, complete; with Friday's page written, nothing to write now", { skip }, (t) => {
  const dir = tmp(t);
  const d = draftFrontPage(dir, { date: FRI, author: "advisor-lead@kernel", timeZone: LA, now: RESTART, early: true }, press);
  assert.equal(d.band.words, "SINCE YESTERDAY MORNING · 24 hours · Thu 07:00 to Fri 07:00");
  assert.equal(d.early, FRONT_WORDS.early("Fri 07:00")); assert.equal(d.already, undefined); assert.ok(d.page, "the page to write");
  assert.match(d.header, /"date":"2026-12-18"/, "it files under Friday");
  fs.mkdirSync(path.join(dir, FRI)); fs.writeFileSync(path.join(dir, FRI, "front-page.html"), "<p>Friday</p>");
  fs.utimesSync(path.join(dir, FRI, "front-page.html"), new Date("2026-12-18T15:01:00Z"), new Date("2026-12-18T15:01:00Z"));
  const again = draftFrontPage(dir, { date: FRI, author: "advisor-lead@kernel", timeZone: LA, now: RESTART, early: true }, press);
  assert.equal(again.already, FRONT_WORDS.notYet("Fri 07:00")); assert.equal(again.page, undefined); assert.equal(again.early, undefined);
  assert.match(again.already, /Nothing to write now: this morning's page is written at its own time\./);
});

test("a page written before its window ended (00:44) doesn't stop the 07:00 run: it's told to write the whole page; one written after it is kept", { skip }, (t) => {
  const dir = tmp(t);
  const early = `<script type="${press.MEDIA_TYPE}">${JSON.stringify({ kind: "front-page", date: SAT, author: "advisor-lead@kernel", title: "A quiet day", summary: "Nothing new.", drewOn: [], at: "2026-12-19T08:44:00Z" })}</script><p data-band>SINCE YESTERDAY MORNING</p><p data-quiet>A quiet day: nothing new since yesterday.</p>`;
  assert.ok(fileNext(dir, { kind: "front-page", date: SAT, slug: null }, early, press).file);
  const d = draftFrontPage(dir, { date: SAT, author: "advisor-lead@kernel", timeZone: LA, until: MORNING, now: MORNING }, press);
  assert.equal(d.already, undefined, "never 'already written' for an early page");
  assert.equal(d.earlier, FRONT_WORDS.earlier("Sat 00:44")); assert.ok(d.page);
  assert.equal(d.band.words, "SINCE YESTERDAY MORNING · 24 hours · Fri 07:00 to Sat 07:00");
  // A page written two minutes before its time (06:58) told part of the window too: the 07:00 run writes the whole page.
  const near = early.replace('"2026-12-19T08:44:00Z"', '"2026-12-19T14:58:00Z"');
  const nearDir = tmp(t);
  assert.ok(fileNext(nearDir, { kind: "front-page", date: SAT, slug: null }, near, press).file);
  const n = draftFrontPage(nearDir, { date: SAT, author: "advisor-lead@kernel", timeZone: LA, until: MORNING, now: MORNING }, press);
  assert.equal(n.already, undefined, "a 06:58 page never stands as the 07:00 edition"); assert.ok(n.earlier); assert.ok(n.page);
  // The same early page, read before the morning's time (another early run): not replaced yet.
  assert.ok(draftFrontPage(dir, { date: SAT, author: "a@k", timeZone: LA, now: Z("2026-12-19T10:00:00Z") }, press).already);
  // The whole page, written at 07:01, is the day's: a later reminder or a restart finds it written.
  const full = early.replace('"2026-12-19T08:44:00Z"', '"2026-12-19T15:01:00Z"');
  assert.match(fileNext(dir, { kind: "front-page", date: SAT, slug: null }, full, press).file, /front-page\.r2\.html$/);
  assert.equal(draftFrontPage(dir, { date: SAT, author: "a@k", timeZone: LA, until: MORNING + 3600000, now: MORNING + 3600000 }, press).already, FRONT_WORDS.already);
});

// The page's own record of what it covers: a page drafted by hand before the time (its band ends then) but filed after it is still a
// part-day page, whenever its file was written. Its header carries the band's end, so the 07:00 run writes the whole page.
test("a page drafted before its time but filed after it doesn't stand as the day's page: its header says where its band ends", { skip }, (t) => {
  const dir = tmp(t);
  const handRun = Z("2026-12-19T14:50:00Z");   // Sat 06:50 PT
  const d = draftFrontPage(dir, { date: SAT, author: "advisor-lead@kernel", timeZone: LA, until: handRun, now: handRun }, press);
  const page = `${d.header.replace('"title":""', '"title":"A quiet day"')}<p data-band>SINCE YESTERDAY MORNING</p><p data-quiet>A quiet day: nothing new since yesterday.</p>`;
  const filed = fileNext(dir, { kind: "front-page", date: SAT, slug: null }, page, press).file;
  const late = new Date(Z("2026-12-19T15:05:00Z"));   // filed at 07:05 PT
  fs.utimesSync(filed, late, late);
  const n = draftFrontPage(dir, { date: SAT, author: "advisor-lead@kernel", timeZone: LA, until: Z("2026-12-19T15:10:00Z"), now: Z("2026-12-19T15:10:00Z") }, press);
  assert.equal(n.already, undefined, "a 06:50 band filed at 07:05 isn't the 07:00 edition");
  assert.ok(n.earlier); assert.ok(n.page);
});

// ---- the whole night, through the script, on a simulated clock ---------------------------------------------------------------------
const NODES = [{ logicalId: "advisor.lead", canonicalSessionName: "advisor-lead@kernel", rigId: "r-kernel" }, { logicalId: "operator.agent", canonicalSessionName: "operator-agent@kernel", rigId: "r-kernel" },
  { logicalId: "crew.planner", canonicalSessionName: "planner@orchard", rigId: "r-orchard" }];
const row = (id, dest, at, o = {}) => ({ qitemId: id, destinationSession: dest, sourceSession: "advisor-lead@kernel", state: "done", closureReason: "no-follow-on", summary: `Work ${id}`, tags: [], tsUpdated: new Date(at).toISOString(), ...o });
const ROWS = [
  row("first-pass", "operator-agent@kernel", Z("2026-12-19T07:30:00Z")),          // Fri 23:30 PT, before the restart
  row("orchard-plan", "planner@orchard", Z("2026-12-19T10:00:00Z")),              // Sat 02:00 PT, after it
  row("roster-note", "advisor-lead@kernel", Z("2026-12-19T09:00:00Z"), { sourceSession: "daemon@kernel" }),   // OpenRig's own notice: not work
];
const JOBS = [{ jobId: "front", policy: "periodic-reminder", state: "active", targetSession: "advisor-lead@kernel", intervalSeconds: 86400,
  specYaml: "message: \"Write today's front page … node /s/digests.mjs draft front-page --tz America/Los_Angeles …\"" },
{ jobId: "post-advisor", policy: "periodic-reminder", state: "active", targetSession: "advisor-lead@kernel", intervalSeconds: 86400,
  specYaml: "message: \"Write today's post for advisor in the Press (digests skill): node /s/digests.mjs draft post --pod advisor, write each line's sentence.\"" }];
// What Studio's Needs you lists in Current: a numbered card, one in a workstream that has no code yet (no ref), and a team's condition.
const NEEDS = { items: [
  { id: "q-delete", title: "Which photos does deleting an album remove?", layer: "current", open: true, workstream: null, reference: { ref: "GEN-0004" }, from: { kind: "agent", address: "planner@orchard" }, createdAt: "2026-12-18T20:00:00Z" },
  { id: "q-order", title: "Which order should shared photos show in?", layer: "current", open: true, workstream: "orchard", reference: null, from: { kind: "agent", address: "planner@orchard" }, createdAt: "2026-12-19T09:30:00Z" },
  { id: "recovery:signin:here:codex", kind: "signin", agents: ["planner"], where: "this computer" }] };

/** A fake `rig` on disk, answering from a fixture, as Core would for these reads. */
function rigOnDisk(dir, fx) {
  const data = path.join(dir, "rig.json"), rig = path.join(dir, "rig.mjs");
  fs.writeFileSync(data, JSON.stringify(fx));
  fs.writeFileSync(rig, `#!${process.execPath}
import fs from "node:fs";
const a = process.argv.slice(2), fx = JSON.parse(fs.readFileSync(process.env.TEST_RIG, "utf8")), val = (k) => a[a.indexOf(k) + 1];
if (process.env.TEST_RIG_LOG) fs.appendFileSync(process.env.TEST_RIG_LOG, a[0] + "\\n");
const since = a.includes("--updated-since") ? Date.parse(val("--updated-since")) : -Infinity;
const rows = fx.rows.filter((r) => Date.parse(r.tsUpdated) > since);
let out;
if (a[0] === "whoami") out = fx.whoami;
else if (a[0] === "ps") out = { entries: fx.nodes.filter((n) => !a.includes("--rig") || n.canonicalSessionName.endsWith("@" + val("--rig"))) };
else if (a[0] === "watchdog" && a[1] === "list") out = fx.jobs;
else if (a[0] === "watchdog" && a[1] === "update") out = { ok: true };
else if (a[0] === "queue" && a[1] === "list" && a.includes("-A")) out = rows;
else if (a[0] === "queue" && a[1] === "list") out = rows.filter((r) => r.destinationSession === val("--destination"));
else if (a[0] === "queue" && a[1] === "show") out = fx.rows.find((r) => r.qitemId === a[2]) ?? {};
else if (a[0] === "queue" && a[1] === "transitions") out = [];
else if (a[0] === "config") out = "1";
else { process.stderr.write("unexpected " + a.join(" ")); process.exit(1); }
console.log(JSON.stringify(out));
`, { mode: 0o700 });
  return { ...process.env, RIG_BIN: rig, TEST_RIG: data, HOME: dir, OPENRIG_PORT: "1" };
}
async function needsServer(t, body) {
  const srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  return srv.address().port;
}
/** A Studio whose Needs you answer can change while a run waits: `live.body` is served, or a 500 while `live.fail` is set. */
async function liveNeedsServer(t, live) {
  const srv = http.createServer((req, res) => {
    if (live.fail) { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); return; }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(live.body));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  return srv.address().port;
}
/** A finished page from a draft: its header with a title and summary, its band, and its stories (or its quiet line). */
const pageOf = (fp, stories) => `${fp.header.replace('"title":""', '"title":"The night"').replace('"summary":""', '"summary":"What finished overnight."')}
<p data-band>${fp.band.words}</p>${stories.length ? stories.map((s) => `<article data-story data-title="${s}" data-summary="${s}."><p>${s}.</p></article>`).join("") : "<p data-quiet>A quiet day: nothing new since yesterday.</p>"}`;

test("the whole night: an evening restart writes Friday's page; the 07:00 run writes Saturday's whole page, counting the night and listing Needs you", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), cfg = path.join(dir, "studio.json");
  const env = rigOnDisk(dir, { whoami: { identity: { podNamespace: "advisor", sessionName: "advisor-lead@kernel", rigName: "kernel" } }, nodes: NODES, jobs: JOBS, rows: ROWS });
  fs.writeFileSync(cfg, JSON.stringify({ port: await needsServer(t, NEEDS), roots: { work: dir }, dataDir: path.join(dir, "data") }));
  const at = (now) => ({ env: { ...env, OPENRIG_DIGESTS_NOW: new Date(now).toISOString() } });
  const where = ["--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--tz", LA];
  const draft = async (now, name) => { const out = path.join(dir, `${name}.json`); await run$(process.execPath, [script, "draft", "front-page", ...where, "--out", out], at(now)); return JSON.parse(fs.readFileSync(out, "utf8")); };
  const write = async (now, name, html) => { const f = path.join(dir, `${name}.html`); fs.writeFileSync(f, html); const r = await run$(process.execPath, [script, "write", "front-page", f, ...where], at(now)); return r.stdout; };

  // 00:44: the restart's late reminder. Friday's page (Thu 07:00 to Fri 07:00), which nothing had written: quiet, and written.
  const night = await draft(RESTART, "night");
  assert.equal(night.date, FRI); assert.equal(night.band.words, "SINCE YESTERDAY MORNING · 24 hours · Thu 07:00 to Fri 07:00");
  assert.match(night.early, /isn't due yet/); assert.ok(night.quiet, "nothing finished in Friday's window");
  assert.match(await write(RESTART, "night", pageOf(night, [])), /press\/2026-12-18\/front-page\.html/);
  fs.utimesSync(path.join(pressDir, FRI, "front-page.html"), new Date(RESTART), new Date(RESTART));
  assert.ok(!fs.existsSync(path.join(pressDir, SAT)), "no page for Saturday before its 24 hours end");
  // 00:50, another late try: Friday's is written, so nothing to write.
  const again = await draft(RESTART + 6 * 60000, "again");
  assert.equal(again.already, FRONT_WORDS.notYet("Fri 07:00")); assert.equal(again.page, undefined);

  // 06:59:30: the daily reminder fired a moment early. It waits for 07:00 (a pinned clock moves on by the wait) and drafts Saturday's whole
  // page, never Friday's again and never Saturday's with half a minute still to run.
  const early = await draft(Z("2026-12-19T14:59:30Z"), "a-moment-early");
  assert.equal(early.date, SAT); assert.equal(early.early, undefined); assert.equal(early.already, undefined);
  assert.equal(early.band.words, "SINCE YESTERDAY MORNING · 24 hours · Fri 07:00 to Sat 07:00");
  // 07:00: Saturday's page, Fri 07:00 to Sat 07:00, never "already written".
  const morning = await draft(MORNING, "morning");
  assert.equal(morning.date, SAT); assert.equal(morning.already, undefined); assert.equal(morning.early, undefined);
  assert.equal(morning.band.words, "SINCE YESTERDAY MORNING · 24 hours · Fri 07:00 to Sat 07:00");
  // It counts what finished in its window: the first pass (before the restart) and the other rig's plan (after it); OpenRig's own notice isn't work.
  assert.equal(morning.figures.finished, 2); assert.equal(morning.quiet, undefined);
  assert.deepEqual(morning.sinceLastPost.map((x) => [x.team, x.lines.map((l) => l.facts.item)]), [["kernel--operator", ["first-pass"]], ["orchard--crew", ["orchard-plan"]]]);
  // Its waiting list is Needs you's Current: every card, numbered or not.
  assert.deepEqual(morning.needs.map((n) => n.link), ["/needs?ref=GEN-0004", "/needs?open=q-order", "/needs?open=recovery%3Asignin%3Ahere%3Acodex"]);
  assert.deepEqual(morning.needs.map((n) => n.title), ["Which photos does deleting an album remove?", "Which order should shared photos show in?", "A sign-in is waiting"], "an untitled card in words, never its raw kind");
  assert.ok(morning.needs.every((n) => !("kind" in n)), "no raw card kind reaches the Advisor");
  assert.equal(morning.figures.waiting, 3);
  assert.match(await write(MORNING, "morning", pageOf(morning, ["The first pass is done", "The orchard plan is ready"])), /press\/2026-12-19\/front-page\.html/);
  fs.utimesSync(path.join(pressDir, SAT, "front-page.html"), new Date(MORNING), new Date(MORNING));
  // 07:30, a re-fired reminder: today's whole page is written.
  assert.equal((await draft(MORNING + 30 * 60000, "refire")).already, FRONT_WORDS.already);
});

test("an early page an older skill left for Saturday (00:44) is replaced by the 07:00 run's whole page, as its next version", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), cfg = path.join(dir, "studio.json");
  const env = rigOnDisk(dir, { whoami: { identity: { podNamespace: "advisor", sessionName: "advisor-lead@kernel", rigName: "kernel" } }, nodes: NODES, jobs: JOBS, rows: ROWS });
  fs.writeFileSync(cfg, JSON.stringify({ port: await needsServer(t, NEEDS), roots: { work: dir }, dataDir: path.join(dir, "data") }));
  const early = `<script type="${press.MEDIA_TYPE}">${JSON.stringify({ kind: "front-page", date: SAT, author: "advisor-lead@kernel", title: "A quiet day", summary: "Nothing new.", drewOn: [] })}</script><p data-band>SINCE YESTERDAY MORNING · 24 hours · Fri 07:00 to Sat 07:00</p><p data-quiet>A quiet day: nothing new since yesterday.</p>`;
  assert.ok(fileNext(pressDir, { kind: "front-page", date: SAT, slug: null }, early, press).file);
  fs.utimesSync(path.join(pressDir, SAT, "front-page.html"), new Date(RESTART), new Date(RESTART));
  const where = ["--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--tz", LA], opts = { env: { ...env, OPENRIG_DIGESTS_NOW: new Date(MORNING).toISOString() } };
  const out = path.join(dir, "morning.json");
  await run$(process.execPath, [script, "draft", "front-page", ...where, "--out", out], opts);
  const fp = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(fp.already, undefined); assert.equal(fp.earlier, FRONT_WORDS.earlier("Sat 00:44")); assert.equal(fp.figures.finished, 2);
  const f = path.join(dir, "morning.html"); fs.writeFileSync(f, pageOf(fp, ["The first pass is done"]));
  const r = await run$(process.execPath, [script, "write", "front-page", f, ...where], opts);
  assert.match(r.stdout, /press\/2026-12-19\/front-page\.r2\.html/);
  // What Studio shows for the day: the newest version, the whole page.
  const shown = readDay(pressDir, SAT, "", press).pieces.find((p) => p.kind === "front-page");
  assert.equal(shown.rev, 2); assert.equal(shown.title, "The night");
});

// The daily reminder that fires a moment early waits for 07:00, and what's waiting on people is read after that wait: a question asked or
// answered during it shows as it stands at 07:00, and a read that fails then says so. (The wait sleeps for real here, OPENRIG_DIGESTS_WAIT_REAL_MS,
// while the served list changes under it.)
test("a moment-early run reads Needs you after its wait: a question asked or answered meanwhile, or a read that then fails", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), cfg = path.join(dir, "studio.json");
  const env = rigOnDisk(dir, { whoami: { identity: { podNamespace: "advisor", sessionName: "advisor-lead@kernel", rigName: "kernel" } }, nodes: NODES, jobs: JOBS, rows: ROWS });
  const live = { body: { items: [NEEDS.items[0]] }, fail: false };
  fs.writeFileSync(cfg, JSON.stringify({ port: await liveNeedsServer(t, live), roots: { work: dir }, dataDir: path.join(dir, "data") }));
  const where = ["--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--tz", LA];
  // The change lands once the run has asked who it is, just before its wait: an event, never a guess at how long the script takes to start.
  const draftChanging = async (name, change) => {
    const out = path.join(dir, `${name}.json`), log = path.join(dir, `${name}.rig.log`);
    const running = run$(process.execPath, [script, "draft", "front-page", ...where, "--out", out],
      { env: { ...env, TEST_RIG_LOG: log, OPENRIG_DIGESTS_NOW: "2026-12-19T14:59:30Z", OPENRIG_DIGESTS_WAIT_REAL_MS: "1500" } });
    let done = false; running.then(() => { done = true; }, () => { done = true; });
    while (!done && !(fs.existsSync(log) && fs.readFileSync(log, "utf8").split("\n").includes("whoami"))) await new Promise((r) => setTimeout(r, 20));
    change();
    await running; return JSON.parse(fs.readFileSync(out, "utf8"));
  };
  // A question asked during the wait (06:59:45): on the 07:00 page.
  const added = await draftChanging("added", () => { live.body = { items: [NEEDS.items[0], NEEDS.items[1]] }; });
  assert.equal(added.date, SAT);
  assert.deepEqual(added.needs.map((n) => n.title), [NEEDS.items[0].title, NEEDS.items[1].title], "the question asked during the wait is on the page");
  assert.equal(added.figures.waiting, 2);
  // One answered during the wait: off the page.
  const answered = await draftChanging("answered", () => { live.body = { items: [NEEDS.items[1]] }; });
  assert.deepEqual(answered.needs.map((n) => n.title), [NEEDS.items[1].title], "the question answered during the wait isn't shown as waiting");
  assert.equal(answered.figures.waiting, 1);
  // The read after the wait fails: said, never the list from before the wait.
  const failed = await draftChanging("failed", () => { live.fail = true; });
  assert.deepEqual(failed.needs ?? [], [], "no list from before the wait");
  assert.ok((failed.notes ?? []).some((x) => /waiting on people/i.test(x)), JSON.stringify(failed.notes));
});
