// The morning page carries work a team finished after its evening post: the front page's draft gathers each posting team's work since
// the end of its last daily post, from the team's own records, and a page with such work is never "quiet". Checked with Studio's own Press
// module (OPENRIG_STUDIO_UI_DIR; skipped without it) and the script itself against a fake `rig`. Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { loadPress, fileNext, renderPost, draftFrontPage, figuresOf, recordDaily, unpostedSince, band, FRONT_WORDS } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/press-pieces.mjs";
import { draftTeam, postingPods, postingTeams, unpostedWork, rigRunWith, RigReadError, causeOf, teamOfSpec, sameTeam, teamIdOf, teamFlags, reminder, podReminders, teamWords, WHOLE_RIG, WHOLE_RIG_LINES } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";

const STUDIO_DIR = process.env.OPENRIG_STUDIO_UI_DIR || fileURLToPath(new URL("..", import.meta.url));
const press = await loadPress(STUDIO_DIR);
const skip = press ? false : "needs OPENRIG_STUDIO_UI_DIR with server/places/lib/press.mjs";
const script = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url));
const run$ = promisify(execFile);
const H = 3600000;
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "morning-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const iso = (ms) => new Date(ms).toISOString();
const dayOf = (ms) => iso(ms).slice(0, 10);   // the tests run in UTC
/** Every file under a folder, dot-files included (what a file tree could show). */
const filesUnder = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name))).sort();

/** A post in the Press, written at `at`; `daily` ({ since, until }) keeps the daily post's record in `records`, as write post does. */
function post(dir, { slug, at, author = "shop-lead@demo", lines = [{ what: "Did it.", links: [] }], daily = null, records = null }) {
  const date = dayOf(at);
  const got = fileNext(dir, { kind: "post", date, slug }, renderPost({ kind: "post", id: slug, date, team: slug, author, title: `${slug} at ${iso(at)}`, summary: "Done.",
    lines: lines.map((l) => ({ who: author, ...l })) }, { press, at: new Date(at) }), press);
  assert.ok(got.file, JSON.stringify(got));
  if (daily) assert.ok(recordDaily(records, got.rel, { team: slug, since: iso(daily.since), until: iso(daily.until) }));
  return got;
}
const pr = (n) => ({ kind: "url", target: `https://github.com/demo/app/pull/${n}`, text: "The change" });
const row = (id, at, o = {}) => ({ qitemId: id, destinationSession: "builder@demo", state: "done", summary: `Work ${id}`, tags: [], tsUpdated: iso(at), ...o });
const postJob = (pod, o = {}) => ({ jobId: `post-${pod}`, policy: "periodic-reminder", state: "active", targetSession: `${pod}-lead@demo`, intervalSeconds: 86400,
  specYaml: `policy: periodic-reminder\nmessage: "Write today's post for ${pod} in the Press (digests skill): node /s/digests.mjs draft post --pod ${pod}, write each line's sentence."\n`, ...o });
const NODES = [{ logicalId: "office.top", canonicalSessionName: "top-lead@demo" }, { logicalId: "shop.lead", canonicalSessionName: "shop-lead@demo" },
  { logicalId: "shop.builder", canonicalSessionName: "builder@demo" }, { logicalId: "keeper.sweep", canonicalSessionName: "keeper@demo" }];

/** The same fixture, as a function for in-process calls and as a `rig` on disk for the script. Every call is logged. */
const fakeRun = (fx, calls = []) => (args) => {
  calls.push(args.join(" "));
  const val = (k) => args[args.indexOf(k) + 1], all = Object.values(fx.rows ?? {}).flat();
  if (args[0] === "whoami") return fx.whoami;
  // Like Core: --rig answers that rig's seats only (a seat's rig is its address after "@"); a fixture whose seats are in no rig it names
  // stands for that rig (older fixtures name a rig that their seats' addresses don't).
  if (args[0] === "ps") { const r = fx.nodes.filter((n) => args.includes("--rig") && String(n.canonicalSessionName).endsWith(`@${val("--rig")}`)); return { entries: r.length ? r : fx.nodes }; }
  if (args[0] === "watchdog" && args[1] === "list") { if (fx.jobs instanceof Error) throw fx.jobs; return fx.jobs ?? []; }
  // The read of a window across every rig (-A): answered only by a fixture that offers it (batch), else refused, so a draft falls back
  // to its reads per seat, as with a Core that can't answer it.
  if (args[0] === "queue" && args[1] === "list" && args.includes("-A")) { if (!fx.batch) throw new Error("no cross-rig read here"); return Object.values(fx.rows ?? {}).filter(Array.isArray).flat(); }
  if (args[0] === "queue" && args[1] === "list") { const r = fx.rows?.[val("--destination")]; if (r instanceof Error) throw r; return r ?? []; }
  if (args[0] === "queue" && args[1] === "show") return all.find((r) => r.qitemId === args[2]) ?? {};
  if (args[0] === "queue" && args[1] === "transitions") return [];
  throw new Error(`unexpected ${args.join(" ")}`);
};
function rigOnDisk(dir, fx) {
  const data = path.join(dir, "rig.json"), log = path.join(dir, "rig.log"), rig = path.join(dir, "rig.mjs");
  fs.writeFileSync(data, JSON.stringify(fx));
  fs.writeFileSync(rig, `#!${process.execPath}
import fs from "node:fs";
const a = process.argv.slice(2), fx = JSON.parse(fs.readFileSync(process.env.TEST_RIG, "utf8")), val = (k) => a[a.indexOf(k) + 1];
fs.appendFileSync(process.env.TEST_RIG_LOG, a.join(" ") + "\\n");
const all = Object.values(fx.rows ?? {}).flat();
let out;
if (a[0] === "whoami") out = fx.whoami;
else if (a[0] === "ps") out = ((r) => ({ entries: r.length ? r : fx.nodes }))(fx.nodes.filter((n) => a.includes("--rig") && String(n.canonicalSessionName).endsWith("@" + val("--rig"))));
else if (a[0] === "watchdog" && a[1] === "list") out = fx.jobs ?? [];
else if (a[0] === "queue" && a[1] === "list" && a.includes("-A")) { const tries = fs.readFileSync(process.env.TEST_RIG_LOG, "utf8").split("\\n").filter((l) => l.startsWith("queue list") && l.includes(" -A")).length;
  if (!fx.batch || (fx.batch === "flaky" && tries <= 1)) { process.stderr.write("no cross-rig read here"); process.exit(1); } out = all; }
else if (a[0] === "queue" && a[1] === "list") out = fx.rows?.[val("--destination")] ?? [];
else if (a[0] === "queue" && a[1] === "show") { if (fx.shown?.[a[2]] === "fail") { process.stderr.write("no such row"); process.exit(1); } out = fx.shown?.[a[2]] ?? all.find((r) => r.qitemId === a[2]) ?? {}; }
else if (a[0] === "queue" && a[1] === "transitions") out = [];
else if (a[0] === "network" && a[1] === "status" && fx.network) out = { bindings: [{ id: "b1", state: "active" }] };
else if (a[0] === "network" && a[1] === "peers" && fx.network) out = { team: { you: { defaultAdvisor: true } } };
else { process.stderr.write("unexpected " + a.join(" ")); process.exit(1); }
console.log(JSON.stringify(out));
`, { mode: 0o700 });
  return { env: { ...process.env, RIG_BIN: rig, TEST_RIG: data, TEST_RIG_LOG: log, HOME: dir, OPENRIG_PORT: "1" }, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
}
/** Studio's Needs you, answering that nothing is waiting, so a page's quietness rests on the Press and the teams' work alone. */
async function needsServer(t) {
  const srv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ items: [] })); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  return srv.address().port;
}

// ---- the front page's draft ------------------------------------------------------------------------------------------------------
test("the front page with work finished since a team's last post isn't quiet; with none and no pieces it is; a team that couldn't be read isn't", { skip }, (t) => {
  const dir = tmp(t), D = "2030-01-14", base = { date: D, author: "top-lead@demo", timeZone: "UTC" };
  const line = { who: "builder@demo", at: `${D}T02:00:00Z`, what: "", links: [{ kind: "work", target: "/work/item/row-9", text: "The work item" }], facts: { item: "row-9", state: "done" } };
  const busy = draftFrontPage(dir, { ...base, sinceLastPost: [{ team: "shop", label: "The shop", since: `${D}T00:00:00Z`, lines: [line] }] }, press);
  assert.equal(busy.quiet, undefined, "work no post tells yet is news");
  assert.deepEqual(busy.sinceLastPost.map((x) => [x.team, x.label, x.lines.length]), [["shop", "The shop", 1]]);
  assert.ok(busy.note.includes(FRONT_WORDS.sinceLastPost), "the note says how to write it");
  assert.match(FRONT_WORDS.sinceLastPost, /under the team's name/); assert.match(FRONT_WORDS.sinceLastPost, /linked down to the work/);
  const none = draftFrontPage(dir, { ...base, sinceLastPost: [{ team: "shop", since: `${D}T00:00:00Z`, lines: [] }] }, press);
  assert.equal(none.quiet, FRONT_WORDS.quiet(none.band.fromWords, none.band.toWords));
  assert.equal(none.sinceLastPost, undefined, "a team with no lines is left out");
  assert.ok(!none.note.includes(FRONT_WORDS.sinceLastPost));
  const unread = draftFrontPage(dir, { ...base, teamsUnread: ["the work of shop since its last post"] }, press);
  assert.equal(unread.quiet, undefined, "a run that couldn't read a team is never quiet");
  assert.match(unread.couldntRead, /^Couldn't read the work of shop since its last post\. That doesn't mean the day was quiet/);
});

test("work a post in the band already links is left out of sinceLastPost (told once, from that post); a shared decision link doesn't count", { skip }, (t) => {
  const dir = tmp(t), D = "2030-01-14";
  post(dir, { slug: "review-pack", author: "advisor@demo", at: Date.parse(`${D}T03:00:00Z`), lines: [{ what: "Shipped [the pack](mention:1).", links: [pr(12)] }] });
  const l = (id, links) => ({ who: "builder@demo", at: `${D}T02:00:00Z`, what: "", links, facts: { item: id } });
  const decision = { kind: "decision", target: "/work/decision/decision-20300101-0000-price", text: "Decision: price" };
  const lines = [l("row-told", [pr(12)]), l("row-new", [pr(13), decision]), l("row-item", [{ kind: "work", target: "/work/item/row-item", text: "The work item" }])];
  const fp = draftFrontPage(dir, { date: D, author: "top-lead@demo", timeZone: "UTC", sinceLastPost: [{ team: "shop", since: `${D}T00:00:00Z`, lines }] }, press);
  assert.deepEqual(fp.sinceLastPost[0].lines.map((x) => x.facts.item), ["row-new", "row-item"]);
  // A post that links the Work item itself tells it too.
  post(dir, { slug: "notes", author: "advisor@demo", at: Date.parse(`${D}T04:00:00Z`), lines: [{ what: "Built [it](mention:1).", links: [{ kind: "work", target: "/work/item/row-item", text: "The work item" }] }] });
  const again = draftFrontPage(dir, { date: D, author: "top-lead@demo", timeZone: "UTC", sinceLastPost: [{ team: "shop", since: `${D}T00:00:00Z`, lines }] }, press);
  assert.deepEqual(again.sinceLastPost[0].lines.map((x) => x.facts.item), ["row-new"]);
});

// ---- a team's window -------------------------------------------------------------------------------------------------------------
test("a second post on the same day corrects the day's post: its window starts where the team's earlier day ended, never at this day's own post", { skip }, (t) => {
  const dir = tmp(t), records = path.join(tmp(t), "press-daily"), at = (s) => Date.parse(`2030-01-${s}Z`);
  const since = (n, date) => unpostedSince(dir, { team: "shop", now: n, timeZone: "UTC", records, date }, press);
  // Yesterday's daily post covered to 13:00 on the 14th; today's (the 15th) covered 13:00 to 13:00.
  post(dir, { slug: "shop", at: at("14T13:05:00"), daily: { since: at("13T13:00:00"), until: at("14T13:00:00") }, records });
  post(dir, { slug: "shop", at: at("15T13:05:00"), daily: { since: at("14T13:00:00"), until: at("15T13:00:00") }, records });
  // A hand run the same evening, filed as today's .r2: it covers the whole day again, not "since this morning".
  assert.deepEqual(since(at("15T23:00:00"), "2030-01-15"), { since: at("14T13:00:00"), post: path.join("2030-01-14", "posts", "shop.md"), from: "daily" });
  // Its own record (the .r2) changes nothing for a third run that day.
  post(dir, { slug: "shop", at: at("15T23:05:00"), daily: { since: at("14T13:00:00"), until: at("15T23:00:00") }, records });
  assert.equal(since(at("15T23:30:00"), "2030-01-15").since, at("14T13:00:00"));
  // The next day's post starts where today's last one ended, as before.
  assert.equal(since(at("16T13:00:00"), "2030-01-16").since, at("15T23:00:00"));
  // No earlier day: the correction starts where this day's own post started.
  const fresh = tmp(t), rec2 = path.join(tmp(t), "press-daily");
  post(fresh, { slug: "shop", at: at("15T13:05:00"), daily: { since: at("14T13:00:00"), until: at("15T13:00:00") }, records: rec2 });
  assert.equal(unpostedSince(fresh, { team: "shop", now: at("15T23:00:00"), timeZone: "UTC", records: rec2, date: "2030-01-15" }, press).since, at("14T13:00:00"));
  // Without a date (an older caller), the old rule: the end of the last daily post.
  assert.equal(unpostedSince(dir, { team: "shop", now: at("15T23:30:00"), timeZone: "UTC", records }, press).since, at("15T23:00:00"));
});

test("a team's window starts at the end of its last DAILY post: its recorded edge, not its write time; a later post doesn't move it; else 24 hours", { skip }, (t) => {
  const dir = tmp(t), records = path.join(tmp(t), "press-daily"), now = Date.parse("2030-01-15T12:00:00Z"), at = (s) => Date.parse(`2030-01-${s}Z`);
  const since = (team, n = now) => unpostedSince(dir, { team, now: n, timeZone: "UTC", records }, press);
  // Nothing posted: the last 24 hours.
  assert.deepEqual(since("shop"), { since: now - 24 * H, post: null, from: "day" });
  // A post from before daily posts were recorded counts by when it was written.
  post(dir, { slug: "shop", at: at("13T22:00:00") });
  assert.equal(since("shop").since, at("13T22:00:00"));
  // The daily post: its draft gathered work to 22:00 and it was written at 22:10; the window it covered ends at 22:00.
  const inPress = filesUnder(dir);
  post(dir, { slug: "shop", at: at("14T22:10:00"), daily: { since: at("13T22:00:00"), until: at("14T22:00:00") }, records });
  // Its record is in the records folder; the Press gained the post and nothing else.
  assert.deepEqual(fs.readdirSync(records), ["shop.json"]);
  assert.deepEqual(filesUnder(dir), [...inPress, path.join("2030-01-14", "posts", "shop.md")].sort());
  // Later posts: the team's own (a new version of its post, no record) and another agent's. Neither is a daily post.
  post(dir, { slug: "shop", at: at("15T02:00:00") });
  post(dir, { slug: "review-pack", author: "advisor@demo", at: at("15T03:00:00") });
  const got = since("shop");
  assert.deepEqual(got, { since: at("14T22:00:00"), post: path.join("2030-01-14", "posts", "shop.md"), from: "daily" });
  // Another team's daily record is its own.
  assert.equal(since("other").from, "day");
  // Over 7 days old: the last 24 hours again.
  assert.equal(since("shop", now + 8 * 24 * H).since, now + 7 * 24 * H);
  // Without the records folder there is no record: the team's last post by when it was written.
  assert.deepEqual(unpostedSince(dir, { team: "shop", now, timeZone: "UTC" }, press).from, "post");
  // An old-style record beside a post in the Press is ignored.
  fs.writeFileSync(path.join(dir, "2030-01-15", "posts", ".shop.md.daily.json"), JSON.stringify({ team: "shop", post: "2030-01-15/posts/shop.md", since: iso(at("14T22:00:00")), until: iso(at("15T01:00:00")) }));
  assert.equal(since("shop").since, at("14T22:00:00"));
  // An unreadable record file is no record.
  const kept = fs.readFileSync(path.join(records, "shop.json"), "utf8");
  fs.writeFileSync(path.join(records, "shop.json"), "{not json");
  assert.equal(since("shop").from, "post");
  fs.writeFileSync(path.join(records, "shop.json"), kept);
  // A record whose post is gone isn't a daily post.
  fs.rmSync(path.join(dir, "2030-01-14", "posts", "shop.md"));
  assert.notEqual(since("shop").from, "daily");
  // A record needs a real window, a records folder and a team name that is a file name.
  assert.equal(recordDaily(records, "x", { team: "shop", since: "soon", until: iso(now) }), null);
  assert.equal(recordDaily(null, "x", { team: "shop", since: iso(now - H), until: iso(now) }), null);
  assert.equal(recordDaily(records, "x", { team: "../shop", since: iso(now - H), until: iso(now) }), null);
});

test("a team's records keep the last few weeks, newest first, and a rewrite of one post replaces its record", () => {
  const records = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "morning-")), "press-daily"), D = 24 * H, end = Date.parse("2030-03-01T22:00:00Z");
  try {
    for (let i = 40; i >= 0; i--) recordDaily(records, `day-${i}.md`, { team: "shop", since: iso(end - (i + 1) * D), until: iso(end - i * D) });
    recordDaily(records, "day-0.md", { team: "shop", since: iso(end - D), until: iso(end + H) });
    const kept = JSON.parse(fs.readFileSync(path.join(records, "shop.json"), "utf8"));
    assert.equal(kept[0].post, "day-0.md"); assert.equal(kept[0].until, iso(end + H));
    assert.equal(kept.filter((r) => r.post === "day-0.md").length, 1);
    assert.ok(kept.length >= 21 && kept.length <= 28, `${kept.length} kept`);
    assert.deepEqual(kept.map((r) => r.until), kept.map((r) => r.until).sort().reverse());
    assert.deepEqual(fs.readdirSync(records), ["shop.json"], "no temporary file left behind");
  } finally { fs.rmSync(path.dirname(records), { recursive: true, force: true }); }
});

test("the teams are the pods with an active post reminder, whoever it reminds; an unreadable list is unknown, never none", () => {
  const jobs = [postJob("shop"), postJob("garden", { targetSession: "someone@demo" }), postJob("keeper", { state: "stopped" }),
    { jobId: "f", policy: "periodic-reminder", state: "active", targetSession: "top-lead@demo", specYaml: "node /s/digests.mjs draft front-page --tz UTC" },
    postJob("old", { specYaml: "node /s/digests.mjs draft team --pod old" })];
  assert.deepEqual(postingPods(fakeRun({ jobs })), ["garden", "shop"]);
  assert.equal(postingPods(fakeRun({ jobs: new Error("down") })), null);
});

test("any other post gives its words only: it's today's, by the seat writing it, named after its title; a second one is its own post", { skip }, async (t) => {
  // An Advisor's post right after finishing what the person asked: it carries a real date and a seat as its author.
  const dir = tmp(t), pressDir = path.join(dir, "press"), today = new Date().toISOString().slice(0, 10);
  const fx = { whoami: { identity: { podNamespace: "advisor", sessionName: "advisor-lead@kernel" } }, nodes: NODES, jobs: [] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json");
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
  const where = ["--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--folder", path.join(dir, "editions"), "--tz", "UTC"];
  const write = async (/** @type {string} */ title) => {
    const f = path.join(dir, `${title.length}.json`);
    fs.writeFileSync(f, JSON.stringify({ title, summary: "Ready to use.", lines: [{ what: "Prepared it for the person.", links: [] }] }));
    await run$(process.execPath, [script, "write", "post", f, ...where], { env: rig.env });
  };
  await write("The launch QA notes");
  await write("The habit tracker's first build");
  const posts = fs.readdirSync(path.join(pressDir, today, "posts")).sort();
  assert.deepEqual(posts, ["the-habit-tracker-s-first-build.md", "the-launch-qa-notes.md"], "two posts of their own, named after their titles");
  const head = fs.readFileSync(path.join(pressDir, today, "posts", "the-launch-qa-notes.md"), "utf8");
  assert.match(head, new RegExp(`^date: ${today}$`, "m")); assert.match(head, /^author: advisor-lead@kernel$/m);
});

test("draft post covers the work since the end of the team's last daily post; write post records the new edge; a later post doesn't cut it short", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), records = path.join(dir, "data", "press-daily"), now = Date.now();
  // The last daily post is from an earlier day than this draft's: a second post on the same day corrects that day's post, and starts where it
  // started (the test above), so this one's edge is at least ten minutes before today's midnight, whatever time the test runs.
  const edge = Math.min(now - 3 * H, Date.parse(`${dayOf(now)}T00:00:00Z`) - 10 * 60000);
  // The last daily post gathered work to `edge` and was written five minutes later; an hour ago someone wrote a new version of it.
  post(pressDir, { slug: "shop", at: edge + 5 * 60000, daily: { since: edge - 24 * H, until: edge }, records });
  post(pressDir, { slug: "shop", at: now - H, author: "advisor@demo" });
  const fx = { whoami: { identity: { podNamespace: "office", sessionName: "top-lead@demo" } }, nodes: NODES, jobs: [postJob("shop")],
    rows: { "builder@demo": [row("row-before", edge - H), row("row-between", edge + 60000), row("row-after", now - 30 * 60000)] } };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "draft.json");
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
  const where = ["--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--folder", path.join(dir, "editions"), "--tz", "UTC"];
  await run$(process.execPath, [script, "draft", "post", "--pod", "shop", ...where, "--out", out], { env: rig.env });
  const d = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(d.since, iso(edge), "from the recorded edge, not the post's write time or the later version");
  assert.equal(d.daily.since, iso(edge)); assert.ok(Math.abs(Date.parse(d.daily.until) - now) < 60000, "to when the draft gathered the work");
  assert.deepEqual(d.lines.map((l) => l.facts.item), ["row-between", "row-after"]);
  // The lead finishes it and writes it: the window it covered is recorded in Studio's data folder, so the next window starts there.
  const inPress = filesUnder(pressDir);
  fs.writeFileSync(out, JSON.stringify({ ...d, title: "Two things shipped", summary: "The shop finished two things.", lines: d.lines.map((l) => ({ ...l, what: "Finished [it](mention:1)." })) }));
  await run$(process.execPath, [script, "write", "post", out, ...where], { env: rig.env });
  const next = unpostedSince(pressDir, { team: "shop", now: Date.now(), timeZone: "UTC", records }, press);
  assert.deepEqual([next.since, next.from], [Date.parse(d.daily.until), "daily"]);
  const kept = JSON.parse(fs.readFileSync(path.join(records, "shop.json"), "utf8"));
  assert.deepEqual([kept[0].team, kept[0].post, kept[0].until], ["shop", next.post, d.daily.until], "newest first, in the data folder");
  // The Press gained the post and nothing else: no record where Files could show it.
  assert.deepEqual(filesUnder(pressDir).filter((f) => !inPress.includes(f)), [next.post]);
  // Another agent's post (no daily mark) records nothing.
  const other = path.join(dir, "other.json");
  fs.writeFileSync(other, JSON.stringify({ kind: "post", id: "review-pack", date: d.date, team: "review-pack", author: "advisor@demo", title: "The pack", summary: "Done.", lines: [{ who: "advisor@demo", what: "Shipped it.", links: [] }] }));
  await run$(process.execPath, [script, "write", "post", other, ...where], { env: rig.env });
  assert.deepEqual(fs.readdirSync(records), ["shop.json"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(records, "shop.json"), "utf8")), kept);
  assert.ok(!filesUnder(pressDir).some((f) => path.basename(f).startsWith(".")), "nothing hidden in the Press");
});

test("draft post run with --config registers the location's front page with that --config in every command it gives", { skip }, async (t) => {
  const dir = tmp(t), fx = { whoami: { identity: { podNamespace: "shop", sessionName: "shop-lead@demo" } }, nodes: NODES, jobs: [] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "draft.json"), registered = path.join(dir, "registered.yaml");
  // This rig also takes a registration, and keeps the spec it was given.
  fs.writeFileSync(rig.env.RIG_BIN, fs.readFileSync(rig.env.RIG_BIN, "utf8").replace('else if (a[0] === "watchdog" && a[1] === "list")',
    `else if (a[0] === "watchdog" && a[1] === "register") { fs.writeFileSync(${JSON.stringify(registered)}, fs.readFileSync(val("--spec"), "utf8")); out = { jobId: "front-1" }; }\nelse if (a[0] === "watchdog" && a[1] === "list")`));
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
  await run$(process.execPath, [script, "draft", "post", "--pod", "shop", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", path.join(dir, "press"),
    "--folder", path.join(dir, "editions"), "--tz", "UTC", "--spec-dir", path.join(dir, "specs"), "--out", out], { env: rig.env });
  assert.match(JSON.parse(fs.readFileSync(out, "utf8")).frontPage ?? "", /daily front page is now set up/);
  const spec = fs.readFileSync(registered, "utf8");
  assert.ok(spec.includes(`draft front-page --tz UTC --config ${cfg},`), spec);
  assert.ok(spec.includes(`write front-page <your page> --config ${cfg}.`), spec);
});

test("draft post on a Studio with pressDuties: false registers no front page", { skip }, async (t) => {
  const dir = tmp(t), fx = { whoami: { identity: { podNamespace: "shop", sessionName: "shop-lead@demo" } }, nodes: NODES, jobs: [] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "draft.json"), registered = path.join(dir, "registered.yaml");
  fs.writeFileSync(rig.env.RIG_BIN, fs.readFileSync(rig.env.RIG_BIN, "utf8").replace('else if (a[0] === "watchdog" && a[1] === "list")',
    `else if (a[0] === "watchdog" && a[1] === "register") { fs.writeFileSync(${JSON.stringify(registered)}, "registered"); out = { jobId: "front-1" }; }\nelse if (a[0] === "watchdog" && a[1] === "list")`));
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data"), pressDuties: false }));
  await run$(process.execPath, [script, "draft", "post", "--pod", "shop", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", path.join(dir, "press"),
    "--folder", path.join(dir, "editions"), "--tz", "UTC", "--spec-dir", path.join(dir, "specs"), "--out", out], { env: rig.env });
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).frontPage, undefined);
  assert.equal(fs.existsSync(registered), false, "nothing registered");
});

// ---- the proof: draft front-page at 07:00 --------------------------------------------------------------------------------------
// The band's list names who answered a network request: the list read carries no closing note, so the draft reads that row on its own
// (only the network answers the page shows); a row it can't read is listed with no name, never the daemon's.
test("the front page's list credits a network answer to who answered it, read from its own row; unreadable, no name", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), D = "2026-12-08", Z = (s) => Date.parse(`${s}Z`);
  post(pressDir, { slug: "shop", at: Z("2026-12-07T22:00:00"), daily: { since: Z("2026-12-06T22:00:00"), until: Z("2026-12-07T22:00:00") }, records: path.join(dir, "data", "press-daily") });
  const answered = (id, h, words) => row(id, Z(`2026-12-07T${h}:00:00`), { destinationSession: "daemon@kernel", summary: `Answered: To requester of qitem-9 via network hub: ${words}` });
  const rows = { "daemon@kernel": [answered("n1", "09", "Check the oven timer"), answered("n2", "10", "Price the new loaf")],
    "builder@demo": [row("r1", Z("2026-12-07T11:00:00"), { summary: "Bake the rye" })] };
  const shown = { n1: { ...rows["daemon@kernel"][0], closingTransition: { transitionNote: "Answered by baker@shop via network hub https://hub.example (hub item qitem-h1)." } }, n2: "fail" };
  const fx = { whoami: { identity: { podNamespace: "office", sessionName: "top-lead@demo" } }, nodes: NODES, rows, shown, batch: true, jobs: [postJob("shop")] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "front.json");
  fs.writeFileSync(cfg, JSON.stringify({ port: await needsServer(t), roots: { work: dir }, dataDir: path.join(dir, "data") }));
  await run$(process.execPath, [script, "draft", "front-page", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--date", D, "--tz", "UTC", "--out", out], { env: rig.env });
  const fp = JSON.parse(fs.readFileSync(out, "utf8"));
  const byWhat = Object.fromEntries(fp.figures.list.map((x) => [x.what, x.who]));
  assert.equal(byWhat["Check the oven timer"], "baker", "the answerer, from the row's own closing note");
  assert.equal(byWhat["Price the new loaf"], null, "unreadable: no name, and the work is still listed");
  assert.equal(byWhat["Bake the rye"], "builder");
  assert.ok(!Object.values(byWhat).includes("daemon"), JSON.stringify(byWhat));
  const shows = rig.calls().filter((c) => c.startsWith("queue show"));
  assert.ok(shows.some((c) => c.includes(" n1 ")) && shows.some((c) => c.includes(" n2 ")), shows.join(" | "));
  // A local row keeps its seat with no read of its own for the band (the team's work since its post reads closed rows once, for its lines).
  assert.ok(shows.filter((c) => c.includes(" r1 ")).length <= 1, `a local row isn't read again for the band: ${shows.join(" | ")}`);
});

test("the proof: work finished at 23:30, after the team's last post (22:00), is on the 07:00 front page; work in the post isn't repeated; the edge lands once", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), D = "2026-12-08", Z = (s) => Date.parse(`${s}Z`);
  const evening = Z("2026-12-07T22:00:00");
  // The team's 22:00 post: it gathered (yesterday 22:00, 22:00] and links the 21:00 change.
  post(pressDir, { slug: "shop", at: evening, daily: { since: Z("2026-12-06T22:00:00"), until: evening }, records: path.join(dir, "data", "press-daily"), lines: [{ what: "Merged [the change](mention:1).", links: [pr(10)] }] });
  // At 02:00 the advisor posted a story about one finished piece (the 01:00 change).
  post(pressDir, { slug: "review-pack", author: "advisor@demo", at: Z("2026-12-08T02:00:00"), lines: [{ what: "Shipped [the review pack](mention:1).", links: [pr(12)] }] });
  const rows = { "builder@demo": [row("row-2100", Z("2026-12-07T21:00:00"), { resolution: "Merged https://github.com/demo/app/pull/10" }),
    row("row-edge", evening, { resolution: "Merged https://github.com/demo/app/pull/11" }),
    row("row-2330", Z("2026-12-07T23:30:00")),
    row("row-0100", Z("2026-12-08T01:00:00"), { resolution: "Shipped https://github.com/demo/app/pull/12" })],
    "keeper@demo": [row("row-sweep", Z("2026-12-07T23:00:00"), { destinationSession: "keeper@demo" })] };
  const fx = { whoami: { identity: { podNamespace: "office", sessionName: "top-lead@demo", rigName: "demo" } }, nodes: NODES, rows,
    jobs: [postJob("shop"), postJob("keeper", { state: "stopped" }), { jobId: "f", policy: "periodic-reminder", state: "active", targetSession: "top-lead@demo", specYaml: "node /s/digests.mjs draft front-page --tz UTC" }] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "front.json");
  fs.writeFileSync(cfg, JSON.stringify({ port: await needsServer(t), roots: { work: dir }, dataDir: path.join(dir, "data") }));
  await run$(process.execPath, [script, "draft", "front-page", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--date", D, "--tz", "UTC", "--out", out], { env: rig.env });
  const fp = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(fp.band.to, "2026-12-08T07:00:00.000Z");
  assert.equal(fp.couldntRead, undefined, fp.couldntRead);
  // shop since its 22:00 post; keeper (its post reminder stopped) for the band, as a team with no daily post.
  assert.deepEqual(fp.sinceLastPost.map((x) => [x.team, x.since, !!x.noPost]), [["demo--shop", iso(evening), false], ["demo--keeper", "2026-12-07T07:00:00.000Z", true]]);
  assert.deepEqual(fp.sinceLastPost[0].lines.map((l) => l.facts.item), ["row-2330"], "23:30 is on the page; 21:00 and the edge are in the post; 01:00 is the advisor's story");
  assert.deepEqual(fp.sinceLastPost[0].lines[0].links.map((l) => l.target), ["/work/item/row-2330"], "it links down to the work");
  assert.equal(fp.quiet, undefined);
  assert.ok(fp.note.includes(FRONT_WORDS.sinceLastPost));
  // The housekeeping pod has seats and work but no running post reminder: its work in the band is still on the page.
  assert.deepEqual(fp.sinceLastPost[1].lines.map((l) => l.facts.item), ["row-sweep"]);
  // The edge lands in exactly one place: the post's window (its since, its until] holds it, the page's (until, 07:00] doesn't.
  const inPost = draftTeam(fakeRun(fx), { pod: "shop", since: Z("2026-12-06T22:00:00"), until: evening, seats: ["shop-lead@demo", "builder@demo"] });
  assert.deepEqual(inPost.lines.map((l) => l.facts.item), ["row-2100", "row-edge"]);
});

test("the front page's band is counted from this machine's records: one read of the 24 hours, its figures in the draft and on the starter page", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), D = "2026-12-08", Z = (s) => Date.parse(`${s}Z`);
  post(pressDir, { slug: "shop", at: Z("2026-12-07T22:00:00"), daily: { since: Z("2026-12-06T22:00:00"), until: Z("2026-12-07T22:00:00") }, records: path.join(dir, "data", "press-daily") });
  const rows = { "builder@demo": [row("r1", Z("2026-12-07T09:00:00"), { resolution: "Merged https://github.com/demo/app/pull/21" }), row("r2", Z("2026-12-07T23:30:00")),
    row("r-old", Z("2026-12-06T23:00:00")), row("r-cancel", Z("2026-12-07T12:00:00"), { closureReason: "canceled" })],
    "keeper@demo": [row("r3", Z("2026-12-08T01:00:00"), { destinationSession: "keeper@demo" })] };
  const fx = { whoami: { identity: { podNamespace: "office", sessionName: "top-lead@demo" } }, nodes: NODES, rows, batch: true, jobs: [postJob("shop")] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "front.json");
  fs.writeFileSync(cfg, JSON.stringify({ port: await needsServer(t), roots: { work: dir }, dataDir: path.join(dir, "data") }));
  await run$(process.execPath, [script, "draft", "front-page", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--date", D, "--tz", "UTC", "--out", out], { env: rig.env });
  const fp = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual({ finished: fp.figures.finished, agents: fp.figures.agents, rigs: fp.figures.rigs, pullRequests: fp.figures.pullRequests, waiting: fp.figures.waiting },
    { finished: 3, agents: 2, rigs: 1, pullRequests: ["https://github.com/demo/app/pull/21"], waiting: 0 }, "the band's 24 hours only, nothing canceled");
  assert.match(fp.page, /<ul class="figures" data-figures>[^]*<b>3<\/b>things finished[^]*<\/ul>/, "on the starter page's band");
  assert.ok(!fp.page.includes("<!--figures-->"));
  // The line under the figures names the band's own hours, the same number as the band's words (a late page's longer window included).
  const said = /for these (\d+) hours\./.exec(fp.page)?.[1];
  assert.ok(said, "the caption names its hours"); assert.equal(said, /· (\d+) hours ·/.exec(fp.band.words)?.[1]);
  // The same machine with no cross-rig read (an older daemon): no figures at all, never made-up ones; the page still drafts.
  const sub = path.join(dir, "no-batch"); fs.mkdirSync(sub);
  const rig2 = rigOnDisk(sub, { ...fx, batch: false }), out2 = path.join(sub, "front.json");
  await run$(process.execPath, [script, "draft", "front-page", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--date", D, "--tz", "UTC", "--out", out2], { env: rig2.env });
  const fp2 = JSON.parse(fs.readFileSync(out2, "utf8"));
  assert.equal(fp2.figures, undefined); assert.ok(!fp2.page.includes("data-figures") && !fp2.page.includes("<!--figures-->"));
});

test("quiet only when truly quiet: a night with no pieces but a team's unposted work isn't quiet; without it, it is; a team whose reminder stopped isn't", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), D = "2026-12-08", Z = (s) => Date.parse(`${s}Z`);
  // The team's last daily post was two evenings ago, before this page's band: no piece in the band at all.
  post(pressDir, { slug: "shop", at: Z("2026-12-06T22:00:00"), daily: { since: Z("2026-12-05T22:00:00"), until: Z("2026-12-06T22:00:00") }, records: path.join(dir, "data", "press-daily") });
  const fx = (rows, jobs = [postJob("shop")]) => ({ whoami: { identity: { podNamespace: "office", sessionName: "top-lead@demo", rigName: "demo" } }, nodes: NODES, jobs, rows: { "builder@demo": rows } });
  const cfg = path.join(dir, "studio.json"), port = await needsServer(t);
  fs.writeFileSync(cfg, JSON.stringify({ port, roots: { work: dir }, dataDir: path.join(dir, "data") }));
  const draft = async (f, name) => {
    const sub = path.join(dir, name); fs.mkdirSync(sub); const rig = rigOnDisk(sub, f), out = path.join(sub, "front.json");
    await run$(process.execPath, [script, "draft", "front-page", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--date", D, "--tz", "UTC", "--out", out], { env: rig.env });
    return JSON.parse(fs.readFileSync(out, "utf8"));
  };
  // Yesterday morning's page told the work before its cutoff (07:00 the day before); this page starts at its own band's start.
  const busy = await draft(fx([row("row-told-yesterday", Z("2026-12-07T05:00:00")), row("row-night", Z("2026-12-07T23:30:00"))]), "busy");
  assert.equal(busy.quiet, undefined);
  assert.deepEqual(busy.sinceLastPost.map((x) => [x.since, x.lines.map((l) => l.facts.item)]), [["2026-12-07T07:00:00.000Z", ["row-night"]]]);
  const quiet = await draft(fx([row("row-told-yesterday", Z("2026-12-07T05:00:00"))]), "quiet");
  assert.equal(quiet.sinceLastPost, undefined); assert.match(quiet.quiet, /^Nothing happened since yesterday morning/);
  // The team posted daily this week, but its reminder isn't running now: its post won't come, so the night isn't quiet.
  const stopped = await draft(fx([], [postJob("shop", { state: "stopped" })]), "stopped");
  assert.equal(stopped.quiet, undefined);
  assert.match(stopped.couldntRead, /^Couldn't read shop's next daily post \(its reminder isn't running\)\./);
});

// A failed rig read keeps its cause: the command, its exit and stderr's first line, or that stdout wasn't JSON. Nothing else.
test("a failed rig read says why in one line, and echoes no environment or later stderr lines", { skip }, (t) => {
  const dir = tmp(t), bin = path.join(dir, "fake-rig");
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = ps ]; then echo "daemon not reachable at 127.0.0.1:7433" >&2; echo "SECRET_LINE $OPENRIG_TOKEN" >&2; exit 3; fi\necho "<html>not json at all</html>"\n`, { mode: 0o700 });
  const run = rigRunWith(bin), env = { ...process.env, OPENRIG_TOKEN: "tok-123" };
  assert.throws(() => run(["ps", "--nodes", "--json"], env), (e) => e instanceof RigReadError
    && e.message === "rig ps --nodes --json exited 3: daemon not reachable at 127.0.0.1:7433" && !/tok-123|SECRET/.test(e.message));
  assert.throws(() => run(["whoami", "--json"], env), (e) => e.message === `rig whoami --json printed output that wasn't JSON: "<html>not json at all</html>\\n"`);
  assert.equal(causeOf(new Error("down\nsecond")), "down");
  // The first 80 bytes of UTF-8, as it says, cut at a character's edge: 60 two-byte characters show 40 of them (80 bytes), never 60.
  const wide = path.join(dir, "fake-rig-wide");
  fs.writeFileSync(wide, `#!/bin/sh\nprintf '${"é".repeat(60)}'\n`, { mode: 0o700 });
  assert.throws(() => rigRunWith(wide)(["whoami", "--json"], env), (e) => e.message === `rig whoami --json printed output that wasn't JSON: ${JSON.stringify("é".repeat(40))}`);
  // A three-byte character that would straddle byte 80 is left out whole, not cut in half.
  const three = path.join(dir, "fake-rig-three");
  fs.writeFileSync(three, `#!/bin/sh\nprintf 'a${"€".repeat(30)}'\n`, { mode: 0o700 });
  assert.throws(() => rigRunWith(three)(["whoami", "--json"], env), (e) => e.message === `rig whoami --json printed output that wasn't JSON: ${JSON.stringify("a" + "€".repeat(26))}`);
});

// A bare carriage return ends a line too: a terminal draws what follows it over the start, so the cause keeps only the first.
test("a failed rig read's cause stops at a bare carriage return, as at a newline", { skip }, (t) => {
  const dir = tmp(t), bin = path.join(dir, "fake-rig-cr");
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '\\rdaemon not reachable\\rSECRET_LINE\\r\\n' >&2; exit 2\n`, { mode: 0o700 });
  assert.throws(() => rigRunWith(bin)(["ps", "--nodes", "--json"]), (e) => e.message === "rig ps --nodes --json exited 2: daemon not reachable");
  assert.equal(causeOf(new Error("down\rsecond")), "down");
});

test("unpostedWork: a team whose seats can't be read is named with why", { skip }, async (t) => {
  const dir = tmp(t), until = Date.parse("2026-12-08T06:30:00Z");
  const failing = (args) => { if (args[0] === "ps") throw new RigReadError(args, "exited 1: timed out"); return fakeRun({ nodes: NODES, jobs: [postJob("shop")] })(args); };
  const got = await unpostedWork(failing, { pressDir: dir, press, from: until - 24 * H, until, timeZone: "UTC" });
  assert.deepEqual(got.couldnt, ["the work of shop since its last post (rig ps --nodes --json --rig demo exited 1: timed out)"]);
});

// More work changed than one read holds: the band's figures can count rigs the page can't find, so the page names them as unread.
test("unpostedWork: when the machine's work fills a whole read, the work in other rigs is named as unread", { skip }, async (t) => {
  const dir = tmp(t), until = Date.parse("2026-12-08T06:30:00Z");
  const many = Array.from({ length: 5000 }, (_, i) => row(`row-${i}`, until - H, { destinationSession: "crew-lead@far" }));
  const fx = { nodes: NODES, jobs: [postJob("shop")], batch: true, rows: { "builder@demo": [row("row-1", until - H)], "crew-lead@far": many } };
  const got = await unpostedWork(fakeRun(fx), { pressDir: dir, press, from: until - 24 * H, until, timeZone: "UTC", label: async () => null });
  assert.ok(got.couldnt.includes("the work in other rigs on this machine"), JSON.stringify(got.couldnt));
});

// The machine's work read failed (not a whole page): unpostedWork says so, and the front page names it only when the band's figures were read.
test("unpostedWork: a failed read of the machine's work is reported as sharedUnread, a whole page isn't", { skip }, async (t) => {
  const dir = tmp(t), until = Date.parse("2026-12-08T06:30:00Z");
  const fx = { nodes: NODES, jobs: [postJob("shop")], rows: { "builder@demo": [row("row-1", until - H)] } };
  const got = await unpostedWork(fakeRun(fx), { pressDir: dir, press, from: until - 24 * H, until, timeZone: "UTC", label: async () => null });
  assert.equal(got.sharedUnread, true);
  assert.ok(!got.couldnt.includes("the work in other rigs on this machine"), "said by the front page, beside its figures");
});

test("the front page names other rigs' work as unread when that read failed but the band's figures were read", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), D = "2026-12-08", Z = (s) => Date.parse(`${s}Z`);
  const rows = { "builder@demo": [row("row-a", Z("2026-12-07T23:30:00"))], "crew-lead@far": [row("row-b", Z("2026-12-07T23:40:00"), { destinationSession: "crew-lead@far" })] };
  const fx = { batch: "flaky", whoami: { identity: { podNamespace: "office", sessionName: "top-lead@demo" } }, nodes: NODES, rows,
    jobs: [postJob("shop"), { jobId: "f", policy: "periodic-reminder", state: "active", targetSession: "top-lead@demo", specYaml: "node /s/digests.mjs draft front-page --tz UTC" }] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "front.json");
  fs.writeFileSync(cfg, JSON.stringify({ port: await needsServer(t), roots: { work: dir }, dataDir: path.join(dir, "data") }));
  await run$(process.execPath, [script, "draft", "front-page", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--date", D, "--tz", "UTC", "--out", out], { env: rig.env });
  const fp = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.ok(fp.figures, "the figures read answered");
  assert.match(String(fp.couldntRead), /the work in other rigs on this machine/);
});

test("unpostedWork: a team whose records can't be read is named, never quiet; the others are still gathered", { skip }, async (t) => {
  const dir = tmp(t), until = Date.parse("2026-12-08T06:30:00Z");
  const fx = { nodes: [...NODES, { logicalId: "garden.lead", canonicalSessionName: "garden-lead@demo" }], jobs: [postJob("shop"), postJob("garden"), postJob("gone")],
    rows: { "builder@demo": [row("row-1", until - H)], "garden-lead@demo": new Error("unavailable") } };
  const got = await unpostedWork(fakeRun(fx), { pressDir: dir, press, from: until - 24 * H, until, timeZone: "UTC", label: async (_r, pod) => (pod === "shop" ? "The shop" : null) });
  assert.deepEqual(got.sinceLastPost.map((x) => [x.team, x.label, x.lines.length]), [["demo--shop", "The shop", 1]]);
  assert.deepEqual(got.couldnt, ["the work of garden since its last post", "the work of gone (no seats found)"]);
  assert.deepEqual((await unpostedWork(fakeRun({ jobs: new Error("down") }), { pressDir: dir, press, from: until - 24 * H, until, timeZone: "UTC" })).couldnt, ["which teams write a daily post (their reminders)"]);
});

// A team with no post yet starts at the band's start, even on a 25-hour day (the autumn clock change): its first hour is counted.
test("unpostedWork: a team with no previous post is read from the band's start on a 25-hour day", { skip }, async (t) => {
  const dir = tmp(t), b = band("2026-11-01", "America/Los_Angeles"), from = Date.parse(b.from), until = Date.parse(b.to);
  assert.equal(until - from, 25 * H, "the band holds the autumn clock change");
  const fx = { nodes: NODES, jobs: [postJob("shop")], rows: { "builder@demo": [row("row-first-hour", from + H / 2), row("row-later", from + 3 * H)] } };
  const got = await unpostedWork(fakeRun(fx), { pressDir: dir, press, from, until, timeZone: "America/Los_Angeles", label: async () => null });
  assert.deepEqual(got.sinceLastPost.map((x) => [x.team, x.since, x.lines.map((l) => l.facts.item)]), [["demo--shop", b.from, ["row-first-hour", "row-later"]]]);
});

test("same-named pods in two rigs: each team's daily post has its own id and window (#5194)", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), records = path.join(dir, "data", "press-daily"), now = Date.now();
  // draft post from each rig's shop lead: the rig is in the id, so neither post is filed as a correction of the other.
  const ids = [];
  for (const r of ["demo", "yard"]) {
    const sub = path.join(dir, r); fs.mkdirSync(sub);
    const fx = { whoami: { identity: { podNamespace: "shop", sessionName: `shop-lead@${r}`, rigName: r } }, jobs: [],
      nodes: [{ logicalId: "shop.lead", canonicalSessionName: `shop-lead@${r}` }], rows: { [`shop-lead@${r}`]: [row(`row-${r}`, now - H, { destinationSession: `shop-lead@${r}` })] } };
    const rig = rigOnDisk(sub, fx), cfg = path.join(sub, "studio.json"), out = path.join(sub, "draft.json");
    fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
    await run$(process.execPath, [script, "draft", "post", "--pod", "shop", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--folder", path.join(dir, "editions"), "--tz", "UTC", "--out", out], { env: rig.env });
    ids.push(JSON.parse(fs.readFileSync(out, "utf8")).id);
  }
  assert.deepEqual(ids, ["demo--shop", "yard--shop"]);
  // The front page reads demo's shop from its own record, never from a bare "shop" record another rig wrote later; and that bare
  // record (the old id) isn't taken for a team whose reminder stopped.
  const until = Date.parse("2026-12-08T06:30:00Z");
  post(pressDir, { slug: "demo--shop", at: until - 20 * H, daily: { since: until - 44 * H, until: until - 20 * H }, records });
  post(pressDir, { slug: "shop", at: until - 10 * H, author: "shop-lead@yard", daily: { since: until - 34 * H, until: until - 10 * H }, records });
  const fx = { whoami: { identity: { podNamespace: "office", sessionName: "top-lead@demo", rigName: "demo" } }, nodes: NODES, jobs: [postJob("shop")],
    rows: { "builder@demo": [row("row-between", until - 15 * H), row("row-after", until - 5 * H)] } };
  const got = await unpostedWork(fakeRun(fx), { pressDir, press, from: until - 24 * H, until, timeZone: "UTC", records });
  assert.deepEqual(got.sinceLastPost.map((x) => [x.since, x.lines.map((l) => l.facts.item).sort()]), [[iso(until - 20 * H), ["row-after", "row-between"]]]);
  assert.deepEqual(got.couldnt, []);
});

// ---- another rig's team, here or on another machine ------------------------------------------------------------------------------
test("draft post for another rig's team (--rig), on another machine (--host): its reads go there, the writer stays itself, its post names its rig", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), now = Date.now();
  const fx = { whoami: { identity: { podNamespace: "press", sessionName: "writer-lead@press", rigName: "press" } }, nodes: NODES, jobs: [],
    rows: { "builder@demo": [row("row-remote", now - H, { evidenceRef: path.join(dir, "out.md") })] } };
  fs.writeFileSync(path.join(dir, "out.md"), "a file here at the same path");
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "draft.json");
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
  const where = ["--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--folder", path.join(dir, "editions"), "--tz", "UTC"];
  await run$(process.execPath, [script, "draft", "post", "--pod", "shop", "--rig", "far-rig", "--host", "far-vm", ...where, "--out", out], { env: rig.env });
  const d = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual([d.id, d.rig, d.host, d.label], ["far-vm--far-rig--shop", "far-rig", "far-vm", "shop (far-rig)"]);
  assert.deepEqual(d.lines.map((l) => l.facts.item), ["row-remote"]);
  // Its items and files aren't this Studio's: no link into this Studio (a Work item or a file here at the same path), and no workstream.
  assert.deepEqual(d.lines.flatMap((l) => l.links), [], JSON.stringify(d.lines));
  assert.equal(d.lines[0].workstream, null);
  assert.equal(d.frontPage, undefined, "another rig's team never registers this location's reminders");
  const calls = rig.calls();
  assert.ok(calls.some((c) => c.startsWith("whoami") && !c.includes("--host")), "who's writing is this machine's own");
  assert.ok(calls.some((c) => c === "ps --nodes --json --rig far-rig --host far-vm"), calls.join("\n"));
  assert.ok(calls.filter((c) => c.startsWith("queue ")).every((c) => c.endsWith("--host far-vm")), "every read of the team goes where it is");
  assert.ok(!calls.some((c) => /^watchdog (register|stop)/.test(c)), "no reminder is set for it");
  assert.ok(!calls.some((c) => c.startsWith("watchdog") && c.includes("--host")), "the writer's own reminders are read here, never on the team's machine");
  // Another rig on this machine: its pods by --rig, read here.
  fs.rmSync(path.join(dir, "rig.log"), { force: true });
  await run$(process.execPath, [script, "draft", "post", "--pod", "shop", "--rig", "yard", ...where, "--out", out], { env: rig.env });
  const l = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual([l.id, l.rig, l.host], ["yard--shop", "yard", undefined]);
  assert.ok(rig.calls().includes("ps --nodes --json --rig yard")); assert.ok(!rig.calls().some((c) => c.includes("--host")));
  assert.ok(l.lines[0].links.some((x) => String(x.target).startsWith("/work/item/") || x.kind === "file"), "the same machine: its Studio holds the item");
  // --rig naming the writer's own rig: its own team, with its one id and window.
  await run$(process.execPath, [script, "draft", "post", "--pod", "shop", "--rig", "press", ...where, "--out", out], { env: rig.env });
  const own = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual([own.id, own.rig], ["press--shop", undefined]);
  // A machine without its rig and pod, or a rig without its pod: said, nothing drafted.
  for (const [args, why] of [[["--host", "far-vm", "--pod", "shop"], /with --host, name the team's rig and pod/], [["--rig", "yard"], /with --rig, name the team's pod/], [["--host", "bad host", "--rig", "x", "--pod", "y"], /--host takes a machine's id/]]) {
    await assert.rejects(run$(process.execPath, [script, "draft", "post", ...args, ...where, "--out", out], { env: rig.env }), (e) => why.test(String(e.stderr)) && e.code === 2);
  }
});

// ---- a team is its pod, and its rig and machine when it isn't the writer's own ------------------------------------------------------
test("a team in a reminder: its pod, rig and machine read back as written; another flag is passed over; same-named pods stay apart", () => {
  assert.deepEqual(teamOfSpec('message: "Write: node /s/digests.mjs draft post --pod shop --folder /x/y, write it"'), { kind: "post", pod: "shop", rig: null, host: null });
  assert.deepEqual(teamOfSpec("node /s/digests.mjs draft post --pod crew --rig far --host vm1 --folder /x, then"), { kind: "post", pod: "crew", rig: "far", host: "vm1" });
  assert.deepEqual(teamOfSpec("node /s/digests.mjs draft team --pod shop-x"), { kind: "team", pod: "shop-x", rig: null, host: null });
  assert.equal(teamOfSpec("node /s/digests.mjs draft front-page --tz UTC"), null);
  assert.ok(sameTeam(teamOfSpec("digests.mjs draft post --pod shop,"), { pod: "shop" }));
  assert.ok(!sameTeam(teamOfSpec("digests.mjs draft post --pod shop-x,"), { pod: "shop" }), "a longer pod name is another team");
  assert.ok(!sameTeam(teamOfSpec("digests.mjs draft post --pod shop --rig yard,"), { pod: "shop" }), "another rig's shop is another team");
  assert.deepEqual([teamIdOf({ pod: "shop" }), teamIdOf({ pod: "shop", rig: "yard" }), teamIdOf({ pod: "crew", rig: "far", host: "vm1" })], ["shop", "yard--shop", "vm1--far--crew"]);
  assert.notEqual(reminder({ kind: "post", name: "shop", lead: "shop-lead@yard", specDir: "/specs" }).spec, reminder({ kind: "post", name: "shop", lead: "shop-lead@demo", specDir: "/specs" }).spec, "same-named pods in two rigs keep their own spec files");
  assert.equal(teamFlags({ pod: "crew", rig: "far", host: "vm1" }), "--pod crew --rig far --host vm1");
  // Its reminder names it whole, in its own spec file; a team of the writer's own rig is as before.
  const r = reminder({ kind: "post", name: "crew", team: { pod: "crew", rig: "far", host: "vm1" }, lead: "writer@press", me: "installer", specDir: "/specs" });
  assert.match(r.yaml, /draft post --pod crew --rig far --host vm1, write each line/); assert.match(r.yaml, /Write today's post for crew \(far\) in the Press/);
  assert.equal(r.spec, "/specs/post-vm1--far--crew.yaml");
  const own = reminder({ kind: "post", name: "shop", lead: "shop-lead@demo", me: "installer", specDir: "/specs" });
  assert.match(own.yaml, /draft post --pod shop, write each line/); assert.equal(own.spec, "/specs/post-demo--shop.yaml");
  // A team's reminders are its own: the writer's reminder for another rig's shop isn't this rig's shop's.
  const jobs = [postJob("shop", { jobId: "own", targetSession: "writer@press" }),
    postJob("shop", { jobId: "theirs", targetSession: "writer@press", specYaml: 'message: "node /s/digests.mjs draft post --pod shop --rig yard, write"' })];
  assert.deepEqual(podReminders(fakeRun({ jobs }), { pod: "shop", lead: "writer@press" }).post, ["own"]);
  assert.deepEqual(podReminders(fakeRun({ jobs }), { pod: "shop", lead: "writer@press", rig: "yard" }).post, ["theirs"]);
  // Where each is read: the rig its reminder names, else its reminded seat's own (writer@press: press).
  assert.deepEqual(postingTeams(fakeRun({ jobs })), [{ pod: "shop", rig: "yard", host: null, readRig: "yard" }, { pod: "shop", rig: null, host: null, readRig: "press" }].sort((a, b) => teamIdOf(a).localeCompare(teamIdOf(b))));
  assert.deepEqual(postingPods(fakeRun({ jobs })), ["shop"]);
});

test("a team's draft asks only for its window's rows; a seat whose list can't be read is said, and the draft is never a quiet day", () => {
  const calls = [], since = Date.parse("2030-01-14T22:00:00Z"), until = since + 24 * H;
  const fx = { rows: { "builder@demo": new Error("timed out"), "shop-lead@demo": [] } };
  const d = draftTeam(fakeRun(fx, calls), { pod: "shop", since, until, seats: ["shop-lead@demo", "builder@demo"], author: "shop-lead@demo" });
  assert.ok(calls.filter((c) => c.startsWith("queue list")).every((c) => c.includes(`--updated-since ${new Date(since).toISOString()}`)), calls.join("\n"));
  assert.deepEqual(d.unread, ["builder@demo"]);
  assert.equal(d.empty, undefined, "not a quiet day: part of the team's work wasn't read");
  assert.match(d.notes.join(" "), /Couldn't read the work of builder@demo just now/);
  // A full read that fails keeps the row's compact record, never drops it.
  const fx2 = { rows: { "builder@demo": [row("row-5", since + H)] } };
  const run2 = (args) => { if (args[0] === "queue" && args[1] === "show") throw new Error("no answer"); return fakeRun(fx2)(args); };
  assert.deepEqual(draftTeam(run2, { pod: "shop", since, until, seats: ["builder@demo"] }).lines.map((l) => l.facts.item), ["row-5"]);
});

test("the front page gathers another rig's team where it is: read on its machine, linked to nothing here, under its own id and name", { skip }, async (t) => {
  const dir = tmp(t), until = Date.parse("2026-12-08T06:30:00Z"), calls = [];
  const fx = { whoami: { identity: { rigName: "press", sessionName: "writer@press" } },
    nodes: [...NODES, { logicalId: "crew.lead", canonicalSessionName: "crew-lead@far" }, { logicalId: "press.writer", canonicalSessionName: "writer@press" }],
    jobs: [postJob("shop"), postJob("crew", { targetSession: "writer@press", specYaml: 'message: "node /s/digests.mjs draft post --pod crew --rig far --host vm1, write"' })],
    rows: { "builder@demo": [row("row-1", until - H)], "crew-lead@far": [row("row-r", until - H, { destinationSession: "crew-lead@far", evidenceRef: path.join(dir, "x.md") })] } };
  const got = await unpostedWork(fakeRun(fx, calls), { pressDir: dir, press, from: until - 24 * H, until, timeZone: "UTC", places: { roots: { work: dir } }, label: async (_r, pod) => (pod === "shop" ? "The shop" : null) });
  assert.deepEqual(got.sinceLastPost.map((x) => [x.team, x.label, x.lines.length]), [["demo--shop", "The shop", 1], ["vm1--far--crew", "crew (far)", 1]]);
  assert.deepEqual(got.sinceLastPost[1].lines[0].links, [], "nothing linked into this Studio for a team on another machine");
  assert.ok(calls.includes("ps --nodes --json --rig far --host vm1"), calls.join("\n"));
  assert.ok(calls.some((c) => c.startsWith("queue list") && c.includes("crew-lead@far") && c.endsWith("--host vm1")));
  assert.deepEqual(got.couldnt, []);
});

test("setup decides the team as the seat it reminds will: a lead inside the named rig posts for its own team; a writer elsewhere names it whole", { skip }, async (t) => {
  const dir = tmp(t);
  const fx = { whoami: { identity: { podNamespace: "press", sessionName: "writer@press", rigName: "press" } }, nodes: NODES, jobs: [] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json");
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
  const where = ["--studio", STUDIO_DIR, "--config", cfg, "--folder", path.join(dir, "editions"), "--tz", "UTC", "--spec-dir", path.join(dir, "specs")];
  const specOf = (out) => teamOfSpec(/message: (".*")/.exec(out)?.[1] ?? "");
  // No --lead: the pod's own lead (shop-lead@demo) is reminded; in its own rig it's its own team, as draft post will see it there.
  const own = (await run$(process.execPath, [script, "setup", "--rig", "demo", "--pod", "shop", ...where], { env: rig.env })).stdout;
  assert.match(own, /target:\n  session: shop-lead@demo/);
  assert.ok(sameTeam(specOf(own), { pod: "shop" }), own);
  // The writer from another rig: the team named whole, so its post has the team's own id and window.
  const other = (await run$(process.execPath, [script, "setup", "--rig", "demo", "--pod", "shop", "--lead", "writer@press", ...where], { env: rig.env })).stdout;
  assert.ok(sameTeam(specOf(other), { pod: "shop", rig: "demo" }), other);
  assert.match(other, /post-demo--shop\.yaml/);
});

test("a team whose seats can't be read just now is said plainly, as a try-again (exit 75), never a stack trace", { skip }, async (t) => {
  const dir = tmp(t), fx = { whoami: { identity: { rigName: "press", sessionName: "writer@press" } }, nodes: NODES, jobs: [] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json");
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
  // The fake rig refuses ps with --host: as the relay running out of time would. The read is tried three times (no wait here)
  // before the try-again exit.
  const env = { ...rig.env, TEST_RIG_FAIL_PS: "1", DIGESTS_SEAT_RETRY_DELAYS_MS: "0,0" };
  fs.writeFileSync(rig.env.RIG_BIN, fs.readFileSync(rig.env.RIG_BIN, "utf8").replace('else if (a[0] === "ps") out', 'else if (a[0] === "ps" && process.env.TEST_RIG_FAIL_PS) { process.stderr.write("timed out"); process.exit(1); }\nelse if (a[0] === "ps") out'));
  await assert.rejects(run$(process.execPath, [script, "draft", "post", "--host", "vm1", "--rig", "far", "--pod", "crew", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", path.join(dir, "press"), "--out", path.join(dir, "d.json")], { env }),
    (e) => e.code === 75 && /couldn't read the seats of crew in far on vm1 just now\. Run it again in a minute\./.test(String(e.stderr)) && !/\n\s+at /.test(String(e.stderr))
      // The second line says why, after the last retry: which command, its exit and the first line of its stderr.
      && /\ndigests: why: rig ps --nodes --json --rig far --host vm1 exited 1: timed out\n/.test(String(e.stderr)));
  assert.equal(rig.calls().filter((c) => c.startsWith("ps ")).length, 3, "the seat read was tried three times");
});

// A retried seat read can cross the owner's midnight: the post is dated by the clock read after the retries, the same one
// its window ends at, so a new day's window never goes under the day before's date (where that day's post reads as one to correct).
test("a post whose seat read is retried across midnight is dated the new day, as its window is", { skip }, async (t) => {
  const dir = tmp(t), fx = { whoami: { identity: { rigName: "press", sessionName: "writer@press" } }, nodes: NODES, jobs: [] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "d.json"), marker = path.join(dir, "first-read-failed");
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
  // The first seat read fails (and leaves a mark); the retry reads. The script's clock reads 23:59:50 until that mark, 00:00:20 after.
  fs.writeFileSync(rig.env.RIG_BIN, fs.readFileSync(rig.env.RIG_BIN, "utf8").replace('else if (a[0] === "ps") out',
    `else if (a[0] === "ps" && !fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, ""); process.stderr.write("timed out"); process.exit(1); }\nelse if (a[0] === "ps") out`));
  const clock = path.join(dir, "clock.mjs");
  fs.writeFileSync(clock, `import fs from "node:fs";\nDate.now = () => Date.parse(fs.existsSync(${JSON.stringify(marker)}) ? "2026-12-31T00:00:20Z" : "2026-12-30T23:59:50Z");\n`);
  const env = { ...rig.env, DIGESTS_SEAT_RETRY_DELAYS_MS: "0" };
  delete env.OPENRIG_DIGESTS_NOW;
  await run$(process.execPath, ["--import", clock, script, "draft", "post", "--host", "vm1", "--rig", "demo", "--pod", "shop", "--tz", "UTC", "--studio", STUDIO_DIR,
    "--config", cfg, "--press-folder", path.join(dir, "press"), "--out", out], { env });
  assert.equal(rig.calls().filter((call) => call.startsWith("ps ")).length, 2, "the seat read failed once, then read");
  const draft = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(draft.date, "2026-12-31", JSON.stringify({ date: draft.date, daily: draft.daily }));
});

// The front page runs as the kernel's Advisor; a team in another rig (starter's dev), set up by its own lead with a plain
// `draft post --pod dev`, is read in that team's rig, where its seats are, not in the Advisor's.
test("a team whose reminder names no rig is read in its reminded seat's rig, never the writer's; the writer's own rig is always named", { skip }, async (t) => {
  const dir = tmp(t), until = Date.parse("2026-12-17T14:30:00Z"), calls = [];
  const nodes = { kernel: [{ logicalId: "advisor.lead", canonicalSessionName: "advisor-lead@kernel" }, { logicalId: "operator.agent", canonicalSessionName: "operator-agent@kernel" }],
    starter: [{ logicalId: "dev.build", canonicalSessionName: "dev-build@starter" }, { logicalId: "dev.review", canonicalSessionName: "dev-review@starter" }] };
  const jobs = [postJob("advisor", { targetSession: "advisor-lead@kernel" }), postJob("dev", { targetSession: "dev-build@starter" })];
  const rows = { "dev-build@starter": [row("row-built", until - 3 * H, { destinationSession: "dev-build@starter" })], "dev-review@starter": [row("row-reviewed", until - 2 * H, { destinationSession: "dev-review@starter" })] };
  const run = (/** @type {string[]} */ args) => {
    calls.push(args.join(" "));
    const val = (/** @type {string} */ k) => args[args.indexOf(k) + 1];
    if (args[0] === "whoami") return { identity: { rigName: "kernel", sessionName: "advisor-lead@kernel" } };
    if (args[0] === "watchdog") return jobs;
    // As Core answers: a named rig's nodes; a bare call reads the calling seat's rig only.
    if (args[0] === "ps") return { entries: nodes[args.includes("--rig") ? val("--rig") : "kernel"] ?? [] };
    if (args[0] === "queue" && args[1] === "list" && args.includes("-A")) return Object.values(rows).flat();   // every rig's window, at once
    if (args[0] === "queue" && args[1] === "list") return rows[val("--destination")] ?? [];
    if (args[0] === "queue" && args[1] === "show") return Object.values(rows).flat().find((r) => r.qitemId === args[2]) ?? {};
    if (args[0] === "queue" && args[1] === "transitions") return [];
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const got = await unpostedWork(run, { pressDir: dir, press, from: until - 24 * H, until, timeZone: "UTC", label: async () => null });
  assert.deepEqual(got.couldnt, [], JSON.stringify(got.couldnt));
  const dev = got.sinceLastPost.find((x) => x.team === "starter--dev");
  assert.ok(dev, JSON.stringify(got.sinceLastPost));
  assert.deepEqual(dev.lines.map((l) => l.facts.item).sort(), ["row-built", "row-reviewed"], "the dev team's work since its last post reaches the morning page");
  assert.ok(calls.includes("ps --nodes --json --rig starter"), calls.join("\n"));
  assert.ok(!calls.some((c) => c === "ps --nodes --json"), "never a bare ps: outside a seat it has no target");
});

// ---- a whole rig as one team --------------------------------------------------------------------------------------------------
test("a whole rig is one team (--rig R --pod @rig): one id and name for the rig, every pod's work in one post", { skip }, async (t) => {
  // The helpers: its id and name are the rig's (with its machine when there is one); its reminder names it whole.
  const mill = { pod: WHOLE_RIG, rig: "mill", host: null };
  assert.deepEqual([teamIdOf(mill), teamIdOf({ ...mill, host: "vm1" }), teamWords(mill)], ["mill---rig", "vm1--mill---rig", "mill"]);
  // Never the id of a pod named like the rig: one id would share a daily window, and each post would stand for the other.
  assert.notEqual(teamIdOf(mill), teamIdOf({ pod: "mill" }));
  assert.equal(teamFlags(mill), "--pod @rig --rig mill");
  assert.ok(sameTeam(teamOfSpec('message: "node /s/digests.mjs draft post --pod @rig --rig mill, write"'), mill));
  const r = reminder({ kind: "post", name: WHOLE_RIG, team: mill, lead: "writer@press", me: "installer", specDir: "/specs" });
  assert.match(r.yaml, /Write today's post for mill in the Press/); assert.match(r.yaml, /draft post --pod @rig --rig mill,/); assert.equal(r.spec, "/specs/post-mill---rig.yaml");
  // draft post for the whole rig: every pod's seats are read, one post under the rig's id and name.
  const dir = tmp(t), now = Date.now();
  const fx = { whoami: { identity: { podNamespace: "press", sessionName: "writer@press", rigName: "press" } }, nodes: NODES, jobs: [],
    rows: { "builder@demo": [row("row-shop", now - 2 * H)], "keeper@demo": [row("row-keeper", now - H, { destinationSession: "keeper@demo" })] } };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "draft.json");
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
  const where = ["--studio", STUDIO_DIR, "--config", cfg, "--press-folder", path.join(dir, "press"), "--folder", path.join(dir, "editions"), "--tz", "UTC", "--spec-dir", path.join(dir, "specs")];
  await run$(process.execPath, [script, "draft", "post", "--rig", "demo", "--pod", "@rig", ...where, "--out", out], { env: rig.env });
  const d = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual([d.id, d.label, d.team, d.rig], ["demo---rig", "demo", "demo", "demo"]);
  assert.deepEqual(d.lines.map((l) => l.facts.item).sort(), ["row-keeper", "row-shop"], "work from two pods of the rig in one post");
  assert.ok(rig.calls().some((c) => c.startsWith("queue list") && c.includes("--destination top-lead@demo")), "every pod's seats are read");
  // @rig names a whole rig, so it needs the rig: said, nothing drafted.
  await assert.rejects(run$(process.execPath, [script, "draft", "post", "--pod", "@rig", ...where, "--out", out], { env: rig.env }), (e) => /--pod @rig is a whole rig: name it with --rig <rig>/.test(String(e.stderr)) && e.code === 2);
  // setup registers the rig's one reminder for the writer, named whole.
  const set = (await run$(process.execPath, [script, "setup", "--rig", "demo", "--pod", "@rig", "--lead", "writer@press", ...where], { env: rig.env })).stdout;
  assert.ok(sameTeam(teamOfSpec(/message: (".*")/.exec(set)?.[1] ?? ""), { pod: WHOLE_RIG, rig: "demo" }), set);
  assert.match(set, /post-demo---rig\.yaml/);
  // A whole rig has no lead of its own: setup names its writer, or refuses (never the first seat of its first pod).
  await assert.rejects(run$(process.execPath, [script, "setup", "--rig", "demo", "--pod", "@rig", ...where], { env: rig.env }), (e) => /--pod @rig is a whole rig: name it and its writer here: --rig <rig> --lead <seat>/.test(String(e.stderr)) && e.code === 2);
  await assert.rejects(run$(process.execPath, [script, "setup", "--pod", "@rig", "--lead", "writer@press", ...where], { env: rig.env }), (e) => /--pod @rig is a whole rig/.test(String(e.stderr)) && e.code === 2);
});

test("the front page gathers a whole rig's late work as one team, under the rig's name", { skip }, async (t) => {
  const dir = tmp(t), until = Date.parse("2026-12-17T14:30:00Z");
  const fx = { whoami: { identity: { rigName: "press", sessionName: "writer@press" } }, nodes: [...NODES, { logicalId: "press.writer", canonicalSessionName: "writer@press" }],
    jobs: [postJob("mill", { targetSession: "writer@press", specYaml: 'message: "node /s/digests.mjs draft post --pod @rig --rig demo, write"' })],
    rows: { "builder@demo": [row("row-a", until - 3 * H)], "keeper@demo": [row("row-b", until - 2 * H, { destinationSession: "keeper@demo" })] } };
  const got = await unpostedWork(fakeRun(fx), { pressDir: dir, press, from: until - 24 * H, until, timeZone: "UTC", label: async () => "never asked" });
  assert.deepEqual(got.couldnt, []);
  assert.deepEqual(got.sinceLastPost.map((x) => [x.team, x.label, x.lines.map((l) => l.facts.item).sort()]), [["demo---rig", "demo", ["row-a", "row-b"]]]);
});

test("the front page tells the work of a team with no daily post: the kernel's Operator, beside the Advisor who posts", async (t) => {
  // A night on the kernel: only the Advisor has a post reminder; the Operator's work never reached the page.
  const until = Date.parse("2026-12-16T14:30:00Z");
  const fx = { whoami: { identity: { rigName: "kernel", sessionName: "advisor-lead@kernel" } },
    nodes: [{ logicalId: "advisor.lead", canonicalSessionName: "advisor-lead@kernel" }, { logicalId: "operator.agent", canonicalSessionName: "operator-agent@kernel" }, { logicalId: "worker.queue", canonicalSessionName: "queue-worker@kernel" }],
    jobs: [postJob("advisor", { targetSession: "advisor-lead@kernel" })],
    rows: { "operator-agent@kernel": [row("row-pass", until - 20 * H, { destinationSession: "operator-agent@kernel", summary: "Run the first pass" })] } };
  const got = await unpostedWork(fakeRun(fx), { pressDir: tmp(t), press, from: until - 24 * H, until, timeZone: "UTC", label: async (_r, pod) => pod });
  assert.deepEqual(got.sinceLastPost.map((x) => [x.team, x.noPost, x.since, x.lines.map((l) => l.facts.item)]), [["kernel--operator", true, new Date(until - 24 * H).toISOString(), ["row-pass"]]],
    "the Operator's work in the band, as a team with no post; the worker had none, so it isn't there");
  assert.deepEqual(got.couldnt, []);
  // A whole-rig post for the writer's own rig covers every pod: none is gathered again.
  const whole = await unpostedWork(fakeRun({ ...fx, jobs: [postJob("kernel", { targetSession: "advisor-lead@kernel", specYaml: 'message: "node /s/digests.mjs draft post --pod @rig --rig kernel, write"' })] }), { pressDir: tmp(t), press, from: until - 24 * H, until, timeZone: "UTC", label: async () => null });
  assert.deepEqual(whole.sinceLastPost.map((x) => [x.team, !!x.noPost]), [["kernel---rig", false]]);
});

test("the front page tells every rig on this machine that finished work in the band: another rig with no daily post is told under its pod and rig", async (t) => {
  // The kernel (the Advisor posts) beside a second rig on the same machine with no post reminder at all: its finished work is in the
  // band's figures (one read across every rig), so it's told on the page too, never a "quiet day" beside "2 things finished".
  const until = Date.parse("2026-12-19T15:00:00Z");
  const fx = { whoami: { identity: { rigName: "kernel", sessionName: "advisor-lead@kernel" } }, batch: true,
    nodes: [{ logicalId: "advisor.lead", canonicalSessionName: "advisor-lead@kernel" }, { logicalId: "crew.planner", canonicalSessionName: "planner@orchard" },
      { logicalId: "crew.picker", canonicalSessionName: "picker@orchard" }, { logicalId: "keep.sweeper", canonicalSessionName: "sweeper@orchard" },
      { logicalId: "mill.lead", canonicalSessionName: "mill-lead@mill" }],
    jobs: [postJob("advisor", { targetSession: "advisor-lead@kernel" }), postJob("mill", { targetSession: "advisor-lead@kernel", specYaml: 'message: "node /s/digests.mjs draft post --pod @rig --rig mill, write"' })],
    rows: { "planner@orchard": [row("row-plan", until - 5 * H, { destinationSession: "planner@orchard" })],
      "picker@orchard": [row("row-old", until - 30 * H, { destinationSession: "picker@orchard" })],
      "mill-lead@mill": [row("row-mill", until - 2 * H, { destinationSession: "mill-lead@mill" })],
      // OpenRig's own notice to a seat in yet another rig: not work, so that rig isn't read at all.
      "keeper@quiet": [row("row-note", until - H, { destinationSession: "keeper@quiet", sourceSession: "daemon@quiet" })] } };
  const calls = [];
  const got = await unpostedWork(fakeRun(fx, calls), { pressDir: tmp(t), press, from: until - 24 * H, until, timeZone: "UTC", label: async () => null });
  assert.deepEqual(got.sinceLastPost.map((x) => [x.team, x.label, !!x.noPost, x.lines.map((l) => l.facts.item)]),
    [["mill---rig", "mill", false, ["row-mill"]], ["orchard--crew", "crew (orchard)", true, ["row-plan"]]],
    "the orchard crew's work in the band (its older work and its idle pod aren't), and the mill rig once, from its whole-rig post");
  assert.deepEqual(got.couldnt, []);
  assert.ok(!calls.some((c) => c.startsWith("ps") && c.includes("quiet")), "a rig with only OpenRig's own notices isn't read");
  // A rig whose seats can't be read is said, never quiet.
  const down = await unpostedWork((args) => { if (args[0] === "ps" && args.includes("orchard")) throw new Error("timed out"); return fakeRun(fx)(args); }, { pressDir: tmp(t), press, from: until - 24 * H, until, timeZone: "UTC", label: async () => null });
  assert.deepEqual(down.couldnt, ["the work in orchard"]);
});

test("the page is never quiet while the band counts finished work, and OpenRig's own notices aren't counted as finished work", { skip }, (t) => {
  const D = "2030-01-14", base = { date: D, author: "top-lead@demo", timeZone: "UTC" };
  const figures = (n) => ({ finished: n, agents: n ? 1 : 0, rigs: n ? 1 : 0, workstreams: null, pullRequests: [], releases: [] });
  assert.equal(draftFrontPage(tmp(t), { ...base, figures: figures(2) }, press).quiet, undefined, "2 things finished is never 'nothing new'");
  assert.match(draftFrontPage(tmp(t), { ...base, figures: figures(0) }, press).quiet, /^Nothing happened since yesterday morning/);
  const from = Date.parse(`${D}T00:00:00Z`), rows = [row("work", from + H), row("note", from + 2 * H, { sourceSession: "daemon@demo" })];
  assert.equal(figuresOf(rows, { from, until: from + 24 * H }).finished, 2);
  assert.equal(figuresOf(rows, { from, until: from + 24 * H, skip: (r) => String(r.sourceSession ?? "").startsWith("daemon@") }).finished, 1);
});

test("the front page reads this machine's window once for every team, and a rig whose seats miss one read is read again", async (t) => {
  const until = Date.parse("2026-12-17T14:30:00Z"), calls = [];
  const nodes = [{ logicalId: "shop.lead", canonicalSessionName: "shop-lead@demo" }, { logicalId: "shop.builder", canonicalSessionName: "builder@demo" },
    { logicalId: "mill.lead", canonicalSessionName: "mill-lead@mill" }, { logicalId: "press.writer", canonicalSessionName: "writer@press" }];
  const fx = { whoami: { identity: { rigName: "press", sessionName: "writer@press" } }, nodes, batch: true,
    jobs: [postJob("demo", { targetSession: "writer@press", specYaml: 'message: "node /s/digests.mjs draft post --pod @rig --rig demo, write"' }),
      postJob("mill", { targetSession: "writer@press", specYaml: 'message: "node /s/digests.mjs draft post --pod @rig --rig mill, write"' })],
    rows: { "builder@demo": [row("row-shop", until - 3 * H)], "mill-lead@mill": [row("row-mill", until - 2 * H, { destinationSession: "mill-lead@mill" })] } };
  // The mill rig's seats miss their first read.
  let missed = false;
  const base = fakeRun(fx, calls), run = (/** @type {string[]} */ args) => { if (args[0] === "ps" && args.includes("mill") && !missed) { missed = true; calls.push(args.join(" ")); throw new Error("timed out"); } return base(args); };
  const got = await unpostedWork(run, { pressDir: tmp(t), press, from: until - 24 * H, until, timeZone: "UTC", label: async () => null });
  assert.deepEqual(got.couldnt, [], "the mill rig, read again, isn't lost");
  assert.deepEqual(got.sinceLastPost.map((x) => [x.team, x.lines.map((l) => l.facts.item)]).sort(), [["demo---rig", ["row-shop"]], ["mill---rig", ["row-mill"]]]);
  assert.equal(calls.filter((c) => c.startsWith("queue list")).length, 1, `one window read for every team: ${calls.filter((c) => c.startsWith("queue list")).join(" | ")}`);
  assert.equal(calls.filter((c) => c.startsWith("ps") && c.includes("mill")).length, 2, "the mill rig read twice");
});

test("a brief draft (a whole rig) lists only the most telling items from their list rows, and counts every one", () => {
  const since = Date.parse("2030-01-14T22:00:00Z"), until = since + 24 * H, calls = [];
  // 50 items: 30 finished in a slice, 15 finished without one, 5 blocked; the shown ones are the finished slice work, newest first.
  const rowsOf = [...Array.from({ length: 30 }, (_, i) => row(`row-s${i}`, since + (i + 1) * 60000, { tags: ["slice:one"] })),
    ...Array.from({ length: 15 }, (_, i) => row(`row-u${i}`, since + (i + 1) * 60000)),
    ...Array.from({ length: 5 }, (_, i) => row(`row-b${i}`, since + (i + 1) * 60000, { state: "blocked" }))];
  const d = draftTeam(fakeRun({ rows: { "builder@demo": rowsOf } }, calls), { pod: "demo", since, until, seats: ["builder@demo"], brief: WHOLE_RIG_LINES });
  assert.equal(d.lines.length, WHOLE_RIG_LINES);
  assert.deepEqual([d.counts.total, d.counts.listed, d.counts.byState, d.counts.bySeat], [50, 40, { done: 45, blocked: 5 }, { "builder@demo": 50 }]);
  assert.ok(d.lines.filter((l) => l.facts.slice === "one").length === 30, "every finished slice item is listed first");
  assert.equal(calls.filter((c) => c.startsWith("queue show") || c.startsWith("queue transitions")).length, 0, "a brief draft reads no row again: its facts are the list's");
  assert.deepEqual(Object.keys(d.lines[0].facts).sort(), ["item", "said", "slice", "state", "summary"], "lean facts");
  assert.match(d.notes.join(" "), /Only the 40 most telling of the 50 items are listed/);
  // Without brief, nothing changes: every item, full facts, no counts.
  const full = draftTeam(fakeRun({ rows: { "builder@demo": rowsOf } }), { pod: "demo", since, until, seats: ["builder@demo"] });
  assert.equal(full.lines.length, 50, "every item, blocked work included"); assert.equal(full.counts, undefined); assert.ok("asked" in full.lines[0].facts);
});

test("a brief draft leaves out canceled work: neither counted nor taking a slot, and it says how many it listed", () => {
  const since = Date.parse("2030-01-14T22:00:00Z"), until = since + 24 * H;
  // 42 finished slice items, the two newest canceled: one says so on its list row, one only in its full read.
  const rowsOf = [...Array.from({ length: 40 }, (_, i) => row(`row-s${i}`, since + (i + 1) * 60000, { tags: ["slice:one"] })),
    row("row-listed-canceled", since + 50 * 60000, { tags: ["slice:one"], closureReason: "canceled" }),
    row("row-read-canceled", since + 51 * 60000, { tags: ["slice:one"], closingTransition: { closureReason: "canceled" } })];
  const d = draftTeam(fakeRun({ rows: { "builder@demo": rowsOf } }), { pod: "demo", since, until, seats: ["builder@demo"], brief: WHOLE_RIG_LINES });
  const ids = d.lines.map((l) => l.facts.item);
  assert.ok(!ids.includes("row-listed-canceled") && !ids.includes("row-read-canceled"));
  // The list row's closure drops it before counting; the full read's drops it from the lines, and listed says what was written.
  assert.deepEqual([d.counts.total, d.counts.listed, d.lines.length], [41, 39, 39]);
  assert.match(d.notes.join(" "), /Only the 39 most telling of the 41 items are listed/);
});

// A machine whose Advisor is its network's default Advisor writes no front page here, yet the network's check doesn't carry this
// machine's band: so the stand-down answer carries the draft, for the Advisor to write the network's page from.
test("a network's default Advisor gets the stand-down with this machine's draft, and its front-page reminder stays daily", { skip }, async (t) => {
  const dir = tmp(t), pressDir = path.join(dir, "press"), D = "2026-12-08", Z = (s) => Date.parse(`${s}Z`);
  const rows = { "builder@demo": [row("row-2330", Z("2026-12-07T23:30:00"))] };
  const fx = { network: true, whoami: { identity: { podNamespace: "office", sessionName: "top-lead@demo" } }, nodes: NODES, rows,
    jobs: [postJob("shop"), { jobId: "f", policy: "periodic-reminder", state: "active", targetSession: "top-lead@demo", intervalSeconds: 600, lastFireAt: "2026-12-08T07:00:00.000Z", specYaml: "node /s/digests.mjs draft front-page --tz UTC" }] };
  const rig = rigOnDisk(dir, fx), cfg = path.join(dir, "studio.json"), out = path.join(dir, "front.json");
  fs.writeFileSync(cfg, JSON.stringify({ port: await needsServer(t), roots: { work: dir }, dataDir: path.join(dir, "data") }));
  await run$(process.execPath, [script, "draft", "front-page", "--studio", STUDIO_DIR, "--config", cfg, "--press-folder", pressDir, "--date", D, "--tz", "UTC", "--out", out], { env: rig.env });
  const fp = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(fp.standDown, true); assert.match(fp.why, /network's daily check/);
  assert.equal(fp.band.to, "2026-12-08T07:00:00.000Z", "the band, as a local draft has it");
  assert.ok(typeof fp.page === "string" && fp.page.includes("data-band"), "the starter page");
  assert.ok(Array.isArray(fp.sinceLastPost), "the work since each team's last post");
  // Its reminder stays daily: each morning it brings this draft (a new reminder's first interval only reaches the first 07:00).
  const kept = rig.calls().find((c) => c.startsWith("watchdog update f "));
  const secs = Number(kept?.match(/--interval-seconds (\d+)/)?.[1]);
  assert.equal(secs, 24 * 3600, `the reminder kept to the next 07:00, a day on: ${kept}`);
  assert.equal(fs.existsSync(path.join(pressDir, D, "front-page.html")), false, "nothing written here");
});
