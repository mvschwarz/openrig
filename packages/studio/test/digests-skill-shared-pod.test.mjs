// Two rigs on one machine whose teams have the same pod name: each team keeps its own post, window and line on the front page. Checked
// with Studio's own Press module and the script itself against a fake `rig`. Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { loadPress, fileNext, readDay, unpostedSince, recordDaily, keepDraft, keptDraft } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs";

const STUDIO_DIR = process.env.OPENRIG_STUDIO_UI_DIR || fileURLToPath(new URL("..", import.meta.url));
const press = await loadPress(STUDIO_DIR);
const skip = press ? false : "needs OPENRIG_STUDIO_UI_DIR with server/places/lib/press.mjs";
import { teamIdOf, legacyOf } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";
const script = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url));
const run$ = promisify(execFile);
const D0 = "2030-01-14", D1 = "2030-01-15";

const node = (rig) => ({ logicalId: "dev.lead", canonicalSessionName: `dev-lead@${rig}`, rigId: `r-${rig}` });
const reminder = (rig) => ({ jobId: `post-${rig}`, policy: "periodic-reminder", state: "active", targetSession: `dev-lead@${rig}`, intervalSeconds: 86400,
  specYaml: "message: \"Write today's post for dev: node /s/digests.mjs draft post --pod dev, write each line's sentence.\"" });
const row = (rig, id, at) => ({ qitemId: id, destinationSession: `dev-lead@${rig}`, sourceSession: `dev-lead@${rig}`, state: "done", closureReason: "no-follow-on", summary: `Work ${id}`, tags: [], tsUpdated: at });

/** A fake `rig` on disk; TEST_SEAT_RIG says whose seat is calling. */
function world(t, { rigs = ["starter", "build"], jobs, rows = [], noData = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-pod-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, "rig.json"), bin = path.join(dir, "rig.mjs"), pressDir = path.join(dir, "press"), cfg = path.join(dir, "studio.json");
  const fx = { nodes: rigs.map(node), rows, jobs: jobs ?? rigs.map(reminder) };
  const save = () => fs.writeFileSync(data, JSON.stringify(fx));
  save();
  fs.writeFileSync(bin, `#!${process.execPath}
import fs from "node:fs";
const a = process.argv.slice(2), fx = JSON.parse(fs.readFileSync(process.env.TEST_RIG, "utf8")), val = (k) => a[a.indexOf(k) + 1];
const mine = process.env.TEST_SEAT_RIG;
const since = a.includes("--updated-since") ? Date.parse(val("--updated-since")) : -Infinity;
const rows = fx.rows.filter((r) => Date.parse(r.tsUpdated) > since);
let out;
if (a[0] === "whoami") out = { identity: { sessionName: "dev-lead@" + mine, rigName: mine, logicalId: "dev.lead", podNamespace: "dev" } };
else if (a[0] === "ps") { const rig = a.includes("--rig") ? val("--rig") : null; out = { entries: fx.nodes.filter((n) => !rig || n.canonicalSessionName.endsWith("@" + rig)) }; }
else if (a[0] === "watchdog" && a[1] === "list" && fx.jobs === "unreadable") { process.stderr.write("watchdog list failed"); process.exit(1); }
else if (a[0] === "watchdog" && a[1] === "list") out = fx.jobs;
else if (a[0] === "watchdog") out = { ok: true, jobId: "new" };
else if (a[0] === "queue" && a[1] === "list" && a.includes("-A")) out = rows;
else if (a[0] === "queue" && a[1] === "list") out = rows.filter((r) => r.destinationSession === val("--destination"));
else if (a[0] === "queue" && a[1] === "show") out = fx.rows.find((r) => r.qitemId === a[2]) ?? {};
else if (a[0] === "queue" && a[1] === "transitions") out = [];
else if (a[0] === "config") out = "1";
else { process.stderr.write("unexpected " + a.join(" ")); process.exit(1); }
console.log(JSON.stringify(out));
`, { mode: 0o700 });
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, ...(noData ? {} : { dataDir: path.join(dir, "data") }), pressDuties: false }));
  const where = ["--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--folder", path.join(dir, "editions"), "--tz", "UTC"];
  const env = (rig, now) => ({ ...process.env, RIG_BIN: bin, TEST_RIG: data, TEST_SEAT_RIG: rig, HOME: dir, OPENRIG_PORT: "1", OPENRIG_DIGESTS_NOW: now });
  const out = path.join(dir, "draft.json");
  const draft = async (rig, now, kind = "post") => {
    await run$(process.execPath, [script, "draft", kind, ...(kind === "post" ? ["--pod", "dev"] : []), ...where, "--out", out], { env: env(rig, now) });
    return JSON.parse(fs.readFileSync(out, "utf8"));
  };
  const write = async (rig, d, now) => {
    fs.writeFileSync(out, JSON.stringify(d));
    await run$(process.execPath, [script, "write", "post", out, ...where], { env: env(rig, now) });
  };
  const post = async (rig, now) => {
    const d = await draft(rig, now);
    await write(rig, { ...d, title: `${rig} news`, summary: "Done.", lines: [{ who: `dev-lead@${rig}`, what: `The ${rig} team finished work.`, links: [] }] }, now);
    return d;
  };
  /** A post as the earlier skill filed it: under the bare pod name, with its daily record. */
  const oldPost = (rig, date, since, until) => {
    const text = `---\nkind: post\ndate: ${date}\nauthor: dev-lead@${rig}\ntitle: ${rig} old news\nsummary: Done.\nat: ${until}\n---\nThe ${rig} team.\n`;
    const got = fileNext(pressDir, { kind: "post", date, slug: "dev" }, text, press);
    const rel = got.rel, file = path.join(dir, "data", "press-daily", "dev.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
    fs.writeFileSync(file, JSON.stringify([{ team: "dev", post: rel, since, until }, ...before]));
    return rel;
  };
  const posts = (date) => { const d = path.join(pressDir, date, "posts"); return fs.existsSync(d) ? fs.readdirSync(d).sort() : []; };
  return { dir, fx, save, draft, write, post, oldPost, posts, pressDir, bin, where, env, out };
}

test("when the reminders can't be read, two same-named teams still post under their own names, from their own last posts", { skip }, async (t) => {
  const w = world(t, { jobs: "unreadable" });
  w.oldPost("starter", "2030-01-13", "2030-01-12T05:00:00.000Z", "2030-01-13T05:00:00.000Z");
  w.oldPost("build", D0, "2030-01-13T06:00:00.000Z", `${D0}T06:00:00.000Z`);
  const a = await w.post("starter", `${D1}T07:00:00Z`), b = await w.post("build", `${D1}T07:01:00Z`);
  assert.deepEqual([a.id, b.id], ["starter--dev", "build--dev"]);
  assert.deepEqual([a.since, b.since], ["2030-01-13T05:00:00.000Z", `${D0}T06:00:00.000Z`]);
  assert.deepEqual(w.posts(D1), ["build--dev.md", "starter--dev.md"]);
  // Every team is named by its rig, so an unread reminder list changes nothing about the ids or the windows.
});

test("two rigs' teams with the same pod name post side by side, each under its rig", { skip }, async (t) => {
  const w = world(t);
  const a = await w.post("starter", `${D0}T05:00:00Z`), b = await w.post("build", `${D0}T05:01:00Z`);
  assert.deepEqual([a.id, b.id], ["starter--dev", "build--dev"]);
  assert.deepEqual(w.posts(D0), ["build--dev.md", "starter--dev.md"]);
});

test("after posts under the bare pod name, each team's window starts at its own last post, and the old files stay as they are", { skip }, async (t) => {
  const w = world(t);
  w.oldPost("starter", D0, "2030-01-13T05:00:00.000Z", `${D0}T05:00:00.000Z`);
  w.oldPost("build", D0, "2030-01-13T05:02:00.000Z", `${D0}T05:02:00.000Z`);   // the correction slot: it hides starter's
  const before = w.posts(D0).map((n) => fs.readFileSync(path.join(w.pressDir, D0, "posts", n), "utf8"));
  const a = await w.draft("starter", `${D1}T05:00:00Z`), b = await w.draft("build", `${D1}T05:01:00Z`);
  assert.equal(a.since, `${D0}T05:00:00.000Z`, "starter's own, though its post is hidden behind build's");
  assert.equal(b.since, `${D0}T05:02:00.000Z`);
  assert.deepEqual([a.id, b.id], ["starter--dev", "build--dev"]);
  assert.ok(!(b.otherPosts ?? []).some((p) => p.author === "dev-lead@build"), "a team's own old post isn't another agent's");
  assert.deepEqual(w.posts(D0).map((n) => fs.readFileSync(path.join(w.pressDir, D0, "posts", n), "utf8")), before);
});

test("a same-day correction stays in the team's visible post; a team hidden that day gets its own", { skip }, async (t) => {
  const w = world(t);
  w.oldPost("starter", D0, "2030-01-13T05:00:00.000Z", `${D0}T05:00:00.000Z`);
  w.oldPost("build", D0, "2030-01-13T05:02:00.000Z", `${D0}T05:02:00.000Z`);
  assert.equal((await w.draft("build", `${D0}T09:00:00Z`)).id, "dev", "build's is the one shown: correct it in place, never a second copy");
  const a = await w.draft("starter", `${D0}T09:00:00Z`);
  assert.deepEqual([a.id, a.since], ["starter--dev", "2030-01-13T05:00:00.000Z"]);
});

test("a team keeps its rig-named post after the other rig stops posting", { skip }, async (t) => {
  const w = world(t);
  await w.post("starter", `${D0}T05:00:00Z`);
  w.fx.jobs = [reminder("starter")]; w.save();
  const a = await w.draft("starter", `${D1}T05:00:00Z`);
  assert.deepEqual([a.id, a.since], ["starter--dev", `${D0}T05:00:00.000Z`]);
});

test("one rig's team is named by its rig too, and keeps that id and its window from day to day", { skip }, async (t) => {
  const w = world(t, { jobs: [reminder("starter")] });
  const a = await w.post("starter", `${D0}T05:00:00Z`);
  const next = await w.draft("starter", `${D1}T05:00:00Z`);
  assert.deepEqual([a.id, next.id, next.since], ["starter--dev", "starter--dev", `${D0}T05:00:00.000Z`]);
});

test("the front page tells each same-named team's later work under its own name, from its own last post", { skip }, async (t) => {
  const w = world(t, { rows: [row("starter", "s1", `${D0}T05:30:00Z`), row("build", "b1", `${D0}T05:30:00Z`)] });
  w.oldPost("starter", D0, "2030-01-13T05:00:00.000Z", `${D0}T05:00:00.000Z`);
  w.oldPost("build", D0, "2030-01-13T06:00:00.000Z", `${D0}T06:00:00.000Z`);   // after s1 and b1: it told build's, never starter's
  const fp = await w.draft("starter", `${D0}T07:00:00Z`, "front-page");
  assert.deepEqual((fp.sinceLastPost ?? []).map((x) => [x.team, x.since]), [["starter--dev", `${D0}T05:00:00.000Z`]]);
  assert.match(fp.sinceLastPost[0].label, /starter/);
  assert.doesNotMatch(JSON.stringify(fp), /next daily post/, "neither team's reminder is missing");
});

test("a rig-named team whose reminder stops is still named as not posting", { skip }, async (t) => {
  const w = world(t);
  await w.post("starter", `${D0}T05:00:00Z`);
  w.fx.jobs = [reminder("build")]; w.save();
  const fp = await w.draft("starter", `${D0}T07:00:00Z`, "front-page");
  assert.match(JSON.stringify(fp), /dev's next daily post \(its reminder isn't running\)/);
});


test("a rig-named id never lands on a pod whose own name reads the same", { skip }, (t) => {
  const w = world(t);
  const a = teamIdOf({ pod: "dev", rig: "build" }), b = teamIdOf({ pod: "build-dev", rig: "build" });
  for (const [slug, who] of [[a, "dev-lead"], [b, "build-dev-lead"]])
    fileNext(w.pressDir, { kind: "post", date: D0, slug }, `---\nkind: post\ndate: ${D0}\nauthor: ${who}@build\ntitle: News\nsummary: Done.\n---\nWork.\n`, press);
  assert.equal(readDay(w.pressDir, D0, "posts", press).pieces.length, 2, `${a} and ${b} are two posts`);
});

test("another rig's view of a same-named team uses the same id, and still counts what was filed for it before", { skip }, (t) => {
  const w = world(t), records = path.join(w.dir, "data", "press-daily");
  // The rig's own writer and another rig's writer (--rig build) name the team alike; the other's old id (<rig>-<pod>) is still its.
  const own = { id: teamIdOf({ pod: "dev", rig: "build" }), legacy: legacyOf({ pod: "dev", rig: "build" }, true) };
  const seen = { id: teamIdOf({ pod: "dev", rig: "build", host: null }), legacy: legacyOf({ pod: "dev", rig: "build" }, false) };
  assert.equal(seen.id, own.id);
  const { rel } = fileNext(w.pressDir, { kind: "post", date: D0, slug: "build-dev" }, `---\nkind: post\ndate: ${D0}\nauthor: dev-lead@starter\ntitle: News\nsummary: Done.\n---\nWork.\n`, press);
  recordDaily(records, rel, { team: "build-dev", since: "2030-01-13T05:00:00.000Z", until: `${D0}T05:00:00.000Z` });
  const u = unpostedSince(w.pressDir, { team: seen.id, legacy: seen.legacy, now: Date.parse(`${D1}T05:00:00Z`), timeZone: "UTC", records }, press);
  assert.equal(u.since, Date.parse(`${D0}T05:00:00Z`));
});

test("with no daily records, a team's window starts a day before its own post hidden behind the other's", { skip }, async (t) => {
  const w = world(t);
  w.oldPost("starter", D0, "2030-01-13T05:00:00.000Z", `${D0}T05:00:00.000Z`);
  w.oldPost("build", D0, "2030-01-13T06:00:00.000Z", `${D0}T06:00:00.000Z`);
  fs.rmSync(path.join(w.dir, "data", "press-daily"), { recursive: true });
  const a = await w.draft("starter", `${D1}T07:00:00Z`);
  assert.equal(a.since, "2030-01-13T05:00:00.000Z");
});

test("rig names that shorten or fold to the same words still get ids of their own", { skip }, () => {
  const long = "r".repeat(31);
  for (const [a, b] of [[`${long}-east`, `${long}-west`], ["my_rig", "my-rig"], ["Build", "build"], ["x".repeat(80) + "-east", "x".repeat(80) + "-west"]]) {
    const ids = [a, b].map((rig) => teamIdOf({ pod: "dev", rig }));
    assert.notEqual(ids[0], ids[1], `${a} and ${b}`);
    for (const id of ids) assert.match(id, press.SLUG);
  }
});

test("no two teams get one id, even when names are built from other teams' ids", { skip }, () => {
  const idOf = (rig, pod) => teamIdOf({ pod, rig });
  const names = ["dev", "build", "Build", "starter", "_", "__", "a--b", "a-b", "a_b", "a", "b", "x-", "r".repeat(24) + "-east",
    "r".repeat(31) + "-west", "z".repeat(80), "dev-b96c42bf"];
  // Feed the first round's ids, and their own pieces, back in as rig and pod names.
  const first = [idOf("Build", "dev"), idOf("build", "dev"), idOf("_", "a--b"), idOf("z".repeat(80), "dev")];
  const all = [...new Set([...names, ...first, ...first.flatMap((id) => id.split("--")), ...first.map((id) => id.slice(id.indexOf("--") + 2))])];
  const seen = new Map();
  const claim = (id, team) => {
    assert.equal(seen.get(id) ?? team, team, `${seen.get(id)} and ${team} share ${id}`);
    seen.set(id, team);
    assert.match(id, press.SLUG, team);
  };
  assert.notEqual(idOf("Build", "dev"), idOf("build", "dev-b96c42bf"));
  // Every team with a rig (an empty rig is none: such a team keeps its bare pod id from before, the known fallback).
  for (const rig of all.filter(Boolean)) for (const pod of all) claim(idOf(rig, pod), JSON.stringify([rig, pod]));
  // A pod filed under its bare name never reads as a rig-named id.
  for (const pod of all) assert.ok(!(teamIdOf({ pod }) ?? "").includes("--"), pod);
});

// A writer may rewrite the draft file and lose its `daily` block, then post hours later (it waited on a permission prompt).
const GATHERED = `${D0}T23:50:00.000Z`, WRITTEN = `${D1}T09:37:00Z`, NEXT = `${D1}T13:00:00Z`;
async function lostDaily(w, rig, drop = []) {
  const d = await w.draft(rig, GATHERED);
  for (const k of ["daily", "since", ...drop]) delete d[k];
  await w.write(rig, { ...d, title: `${rig} news`, summary: "Done.", lines: [{ who: `dev-lead@${rig}`, what: "Work finished.", links: [] }] }, WRITTEN);
}

for (const rigs of [["starter", "build"], ["starter"]]) {
  test(`a draft that lost "daily" still ends its window where the draft gathered the work (${rigs.length} rig)`, { skip }, async (t) => {
    const w = world(t, { rigs });
    await lostDaily(w, "starter");
    assert.equal((await w.draft("starter", NEXT)).since, GATHERED);
  });
}

test(`a draft that lost "daily", "id" and "date" still files in its team's slot and keeps its window`, { skip }, async (t) => {
  const w = world(t);
  await lostDaily(w, "starter", ["id", "date"]);
  await w.post("build", `${D1}T09:40:00Z`);
  assert.deepEqual(w.posts(D0), ["starter--dev.md"], "the draft's day and the team's id, not the writing day and the bare name");
  assert.equal((await w.draft("starter", NEXT)).since, GATHERED);
});

test("another post by the same writer is not taken for the daily post", { skip }, async (t) => {
  const w = world(t);
  await w.draft("starter", GATHERED);
  await w.write("starter", { title: "A story", summary: "Done.", lines: [{ who: "dev-lead@starter", what: "One piece finished.", links: [] }] }, WRITTEN);
  assert.deepEqual(w.posts(D1), ["a-story.md"]);
  assert.ok(!fs.existsSync(path.join(w.dir, "data", "press-daily", "starter--dev.json")));
});

test("a same-named team's post already filed with no record repeats a day rather than leave a gap", { skip }, async (t) => {
  const w = world(t);
  fileNext(w.pressDir, { kind: "post", date: D0, slug: "dev" }, `---\nkind: post\ndate: ${D0}\nauthor: dev-lead@starter\ntitle: starter news\nsummary: Done.\nat: ${D0}T22:47:00Z\n---\nThe starter team.\n`, press);
  const d = await w.draft("starter", `${D1}T13:00:00Z`);
  assert.equal(d.since, "2030-01-13T22:47:00.000Z");
});

test("posting the first of two same-day drafts without its daily block skips nothing", { skip }, async (t) => {
  const w = world(t);
  const first = await w.draft("starter", GATHERED);
  await w.draft("starter", `${D0}T23:55:00.000Z`);
  delete first.daily;
  await w.write("starter", { ...first, title: "starter news", summary: "Done.", lines: [{ who: "dev-lead@starter", what: "Work finished.", links: [] }] }, WRITTEN);
  assert.equal((await w.draft("starter", NEXT)).since, GATHERED);
});

for (const drop of [[], ["id", "date"]]) {
  test(`a next-day draft never drops the window of the unposted one before it (lost: daily ${drop.join(" ")})`, { skip }, async (t) => {
    const w = world(t);
    const old = await w.draft("starter", GATHERED);
    await w.draft("starter", `${D1}T05:00:00.000Z`);
    for (const k of ["daily", "since", ...drop]) delete old[k];
    await w.write("starter", { ...old, title: "starter news", summary: "Done.", lines: [{ who: "dev-lead@starter", what: "Work finished.", links: [] }] }, WRITTEN);
    assert.ok([D0, D1].some((d) => w.posts(d).includes("starter--dev.md")), "filed under the team's id");
    assert.equal((await w.draft("starter", `2030-01-16T05:00:00.000Z`)).since, GATHERED);
  });
}

test("writers whose addresses differ only in punctuation or case each keep their own draft window", { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kept-drafts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const records = path.join(dir, "press-daily"), authors = ["dev-a_b@starter", "dev-a-b@starter", "dev-a-B@starter", "dev-a@b-starter"];
  authors.forEach((author, i) => keepDraft(records, { team: "starter--dev", pod: "dev", date: D0, author, since: `${D0}T0${i}:00:00.000Z`, until: `${D0}T1${i}:00:00.000Z` }));
  const got = authors.map((author) => keptDraft(records, { id: "starter--dev", date: D0, author, now: Date.parse(`${D0}T20:00:00Z`) })?.until);
  assert.deepEqual(got, authors.map((_, i) => `${D0}T1${i}:00:00.000Z`));
  assert.equal(new Set(fs.readdirSync(`${records}-drafts`).map((n) => n.toLowerCase())).size, authors.length, "distinct even where file names ignore case");
});

test("a same-named team's draft whose seat read is retried across midnight is the new day's, with its own window", { skip }, async (t) => {
  const w = world(t), EDGE = `${D0}T05:00:00.000Z`, AFTER = `${D1}T00:00:20.000Z`;
  await w.post("starter", EDGE);
  await w.post("build", `${D0}T05:01:00.000Z`);
  // The first seat read fails and leaves a mark; the retry reads. The script's clock is 23:59:50 until that mark, 00:00:20 after.
  const marker = path.join(w.dir, "first-read-failed"), clock = path.join(w.dir, "clock.mjs");
  fs.writeFileSync(w.bin, fs.readFileSync(w.bin, "utf8").replace('else if (a[0] === "ps")',
    `else if (a[0] === "ps" && !fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, ""); process.stderr.write("timed out"); process.exit(1); }\nelse if (a[0] === "ps")`));
  fs.writeFileSync(clock, `import fs from "node:fs";\nDate.now = () => Date.parse(fs.existsSync(${JSON.stringify(marker)}) ? "${AFTER}" : "${D0}T23:59:50.000Z");\n`);
  const env = { ...w.env("starter", AFTER), DIGESTS_SEAT_RETRY_DELAYS_MS: "0" };
  delete env.OPENRIG_DIGESTS_NOW;
  await run$(process.execPath, ["--import", clock, script, "draft", "post", "--pod", "dev", ...w.where, "--out", w.out], { env });
  assert.ok(fs.existsSync(marker), "the first seat read failed");
  const d = JSON.parse(fs.readFileSync(w.out, "utf8"));
  assert.deepEqual([d.id, d.date, d.since, d.daily?.until], ["starter--dev", D1, EDGE, AFTER]);
  // Posted later without its daily block: the kept window is filed under the same new day.
  delete d.daily;
  delete d.since;
  await w.write("starter", { ...d, title: "starter news", summary: "Done.", lines: [{ who: "dev-lead@starter", what: "Work finished.", links: [] }] }, `${D1}T09:00:00.000Z`);
  assert.deepEqual(w.posts(D1), ["starter--dev.md"]);
  // The same day again corrects that post (its start stays); the next day starts where it ended.
  assert.equal((await w.draft("starter", `${D1}T13:00:00.000Z`)).since, EDGE);
  assert.equal((await w.draft("starter", `2030-01-16T05:00:00.000Z`)).since, AFTER);
});

test("with no data folder, a team that filed under its rig keeps that name after the other rig stops posting", { skip }, async (t) => {
  const w = world(t, { noData: true });
  await w.post("starter", `${D0}T05:00:00Z`);
  await w.post("build", `${D0}T05:01:00Z`);
  assert.deepEqual(w.posts(D0), ["build--dev.md", "starter--dev.md"]);
  w.fx.jobs = [reminder("starter")]; w.save();
  assert.equal((await w.draft("starter", `${D1}T06:00:00Z`)).id, "starter--dev");
});

test("a team that filed under its rig with no data folder keeps that name once one is set", { skip }, async (t) => {
  const w = world(t, { noData: true });
  await w.post("starter", `${D0}T05:00:00Z`);
  await w.post("build", `${D0}T05:01:00Z`);
  w.fx.jobs = [reminder("starter")]; w.save();
  fs.writeFileSync(path.join(w.dir, "studio.json"), JSON.stringify({ roots: { work: w.dir }, dataDir: path.join(w.dir, "data"), pressDuties: false }));
  assert.equal((await w.draft("starter", `${D1}T06:00:00Z`)).id, "starter--dev");
});

test("another rig's reminder for a same-named team doesn't hide that this rig's stopped", { skip }, async (t) => {
  const other = { ...reminder("build"), specYaml: reminder("build").specYaml.replace("--pod dev", "--pod dev --rig build") };
  const w = world(t, { jobs: [other] });
  w.oldPost("starter", D0, "2030-01-13T05:00:00.000Z", `${D0}T05:00:00.000Z`);
  const fp = await w.draft("starter", `${D0}T07:00:00Z`, "front-page");
  assert.match(JSON.stringify(fp), /dev's next daily post \(its reminder isn't running\)/);
});

test("a draft that lost its id never takes another rig's same-named draft window", { skip }, async (t) => {
  const w = world(t), records = path.join(w.dir, "data", "press-daily"), author = "dev-lead@starter";
  keepDraft(records, { team: "dev", pod: "dev", rig: "starter", date: D0, author, since: "2030-01-13T05:00:00.000Z", until: `${D0}T05:00:00.000Z` });
  await w.write("starter", { team: "dev", rig: "build", author, title: "Build news", summary: "Done.", lines: [{ who: "dev-lead@build", what: "Work finished.", links: [] }] }, `${D0}T09:00:00Z`);
  assert.ok(!fs.existsSync(path.join(records, "dev.json")), "starter's window isn't recorded as published");
  keepDraft(records, { team: "build--dev", pod: "dev", rig: "build", date: D0, author, since: "2030-01-13T06:00:00.000Z", until: `${D0}T06:00:00.000Z` });
  const now = Date.parse(`${D0}T20:00:00Z`);
  assert.equal(keptDraft(records, { pod: "dev", rig: "build", author, now })?.team, "build--dev");
  assert.equal(keptDraft(records, { pod: "dev", author, now }), null, "two teams fit the pod name");
});

test("an undated post after the day's draft was posted is a new post, not a correction of it", { skip }, async (t) => {
  const w = world(t, { rigs: ["starter"] });
  await w.post("starter", `${D0}T05:00:00Z`);
  const first = fs.readFileSync(path.join(w.pressDir, D0, "posts", "starter--dev.md"), "utf8");
  await w.write("starter", { id: "starter--dev", title: "Later news", summary: "Done.", lines: [{ who: "dev-lead@starter", what: "More work finished.", links: [] }] }, `${D1}T09:00:00Z`);
  assert.deepEqual([w.posts(D0), w.posts(D1)], [["starter--dev.md"], ["starter--dev.md"]]);
  assert.equal(fs.readFileSync(path.join(w.pressDir, D0, "posts", "starter--dev.md"), "utf8"), first);
});

test("a day's post drafted later with --date never takes that day's unwritten daily window, so the next post starts at the last one", { skip }, async (t) => {
  const w = world(t, { rigs: ["starter"] });
  await w.post("starter", "2030-01-13T05:00:00Z");
  // The day's 05:00 draft is gathered but never written; that night the day is written from a draft of its own day (--date).
  await w.draft("starter", `${D0}T05:00:00Z`);
  await run$(process.execPath, [script, "draft", "post", "--pod", "dev", "--date", D0, ...w.where, "--out", w.out], { env: w.env("starter", `${D1}T02:00:00Z`) });
  const day = JSON.parse(fs.readFileSync(w.out, "utf8"));
  await w.write("starter", { ...day, title: "starter news", summary: "Done.", lines: [{ who: "dev-lead@starter", what: "Work finished.", links: [] }] }, `${D1}T02:05:00Z`);
  assert.deepEqual(w.posts(D0), ["starter--dev.md"]);
  // That post told the day itself, not the window from the last post, so the next daily post still starts where the last one ended.
  assert.equal((await w.draft("starter", `${D1}T05:00:00Z`)).since, "2030-01-13T05:00:00.000Z");
});

test("another rig's running own-pod reminder doesn't hide that this rig's stopped, when its old post is under the bare name", { skip }, async (t) => {
  const w = world(t, { jobs: [reminder("build")] });
  w.oldPost("starter", D0, "2030-01-13T05:00:00.000Z", `${D0}T05:00:00.000Z`);
  const fp = await w.draft("starter", `${D0}T07:00:00Z`, "front-page");
  assert.match(JSON.stringify(fp), /dev's next daily post \(its reminder isn't running\)/);
});

test("another rig's old bare-name post, with no reminder running, isn't read as this rig's stopped reminder", { skip }, async (t) => {
  const w = world(t, { jobs: [] });
  w.oldPost("build", D0, "2030-01-13T05:00:00.000Z", `${D0}T05:00:00.000Z`);
  const fp = await w.draft("starter", `${D0}T07:00:00Z`, "front-page");
  assert.doesNotMatch(JSON.stringify(fp), /dev's next daily post \(its reminder isn't running\)/);
});

test("another rig's old bare-name post doesn't make this rig's running reminder look stopped", { skip }, async (t) => {
  const w = world(t, { jobs: [reminder("starter")] });
  w.oldPost("build", D0, "2030-01-13T05:00:00.000Z", `${D0}T05:00:00.000Z`);
  const fp = await w.draft("starter", `${D0}T07:00:00Z`, "front-page");
  assert.doesNotMatch(JSON.stringify(fp), /dev's next daily post \(its reminder isn't running\)/);
});

test("two drafts saved at once keep the earlier window, whichever is saved first", { skip }, (t) => {
  const w = world(t), author = "dev-lead@starter", since = "2030-01-13T05:00:00.000Z", early = `${D0}T05:00:00.000Z`, late = `${D0}T06:00:00.000Z`;
  for (const [i, [outer, inner]] of [[early, late], [late, early]].entries()) {
    const records = path.join(w.dir, `data${i}`, "press-daily");
    const draft = (until) => keepDraft(records, { team: "dev", pod: "dev", rig: "starter", date: D0, author, since, until });
    const write = fs.writeFileSync;
    // The second save lands after the first has looked for a kept draft and before it has saved its own.
    const mock = t.mock.method(fs, "writeFileSync", (...args) => { mock.mock.restore(); draft(inner); return write(...args); });
    draft(outer);
    assert.equal(keptDraft(records, { id: "dev", author, now: Date.parse(`${D0}T20:00:00Z`) })?.until, early);
  }
});

test("a draft save never rewrites the file another save wrote, and the day's earliest window is answered", { skip }, (t) => {
  const w = world(t), records = path.join(w.dir, "data", "press-daily"), drafts = `${records}-drafts`, author = "dev-lead@starter";
  const since = "2030-01-13T05:00:00.000Z", save = (hour) => keepDraft(records, { team: "dev", pod: "dev", rig: "starter", date: D0, author, since, until: `${D0}T${hour}:00:00.000Z` });
  const files = () => Object.fromEntries(fs.readdirSync(drafts).map((n) => [n, fs.readFileSync(path.join(drafts, n), "utf8")]));
  for (const hour of ["06", "05", "07"]) {
    const before = fs.existsSync(drafts) ? files() : {};
    save(hour);
    for (const [name, text] of Object.entries(before)) assert.equal(files()[name], text, `${name} after the ${hour}:00 save`);
  }
  assert.equal(keptDraft(records, { id: "dev", author, now: Date.parse(`${D0}T20:00:00Z`) })?.until, `${D0}T05:00:00.000Z`);
});

test(`a draft that lost "daily" and "id" is not given a pod's window when it could be the whole rig's`, { skip }, async (t) => {
  const w = world(t, { rigs: ["build"] });
  w.fx.nodes = [{ ...w.fx.nodes[0], logicalId: "build.lead" }];
  w.save();
  const gather = async (pod, now) => {
    await run$(process.execPath, [script, "draft", "post", "--rig", "build", "--pod", pod, ...w.where, "--out", w.out], { env: w.env("build", now) });
    return JSON.parse(fs.readFileSync(w.out, "utf8"));
  };
  const whole = await gather("@rig", `${D0}T05:00:00Z`), pod = await gather("build", `${D0}T06:00:00Z`);
  assert.notEqual(whole.id, pod.id);
  const lost = { ...whole, title: "Whole rig news", summary: "Done.", lines: [{ who: "dev-lead@build", what: "The rig finished work.", links: [] }] };
  delete lost.daily; delete lost.id;
  await w.write("build", lost, `${D0}T07:00:00Z`);
  assert.ok(!fs.existsSync(path.join(w.dir, "data", "press-daily", `${pod.id}.json`)), "the pod team's window didn't move");
});
