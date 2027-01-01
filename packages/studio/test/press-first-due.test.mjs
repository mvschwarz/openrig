// Before the Press's first piece, Home says when the team's first post and the first front page come (the
// Press sat empty with no word of when). From the registered duties alone: press-duties.mjs firstDue (a stubbed watchdog, never the
// real rig), Home's press route (firstDue in the owner's zone), the host's wiring, and the words on the page. Invented seats and times.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { pressDuties, nextDue, dueOf, DUE_FRESH_MS, DUE_REREAD_MS, REGISTRAR } from "../server/press-duties.mjs";
import { handle as homeRoute } from "../server/places/home.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { _resetPressCache } from "../server/places/lib/press-read.mjs";
import { createHost } from "../server/host.mjs";
import home, { PWORDS, dueWords, firstDueLine, _resetHome } from "../web/places/home/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

const PT = "America/Los_Angeles";
// 7 Dec, 5:21 PM Pacific (01:21Z on 8 Dec): the team got its duties then.
const T0 = Date.parse("2026-12-08T01:21:08Z");
const POST_AT = "2026-12-08T06:00:00.000Z", FRONT_AT = "2026-12-08T14:30:00.000Z";   // 10 PM tonight, 6:30 AM tomorrow (Pacific)
const sp = (/** @type {string} */ s) => s.replace(/\s/g, " ");   // ICU puts a narrow no-break space before AM/PM
const en = { locale: "en-US" };
const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); _resetPressCache(); _resetHome(); });
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

// ---- the words ----
test("the words: tonight / today / tomorrow / a later day, in the owner's zone, the time as Made by says it without :00 on the hour", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 }); // Keep the rendering clock in the fixture year.
  const w = (/** @type {string} */ at, now = T0) => sp(dueWords(at, PT, { now, ...en }));
  assert.equal(w(POST_AT), "tonight at 10 PM");
  assert.equal(w(FRONT_AT), "tomorrow at 6:30 AM");
  assert.equal(w(FRONT_AT, Date.parse("2026-12-08T09:00:00Z")), "today at 6:30 AM", "1 AM Pacific: the front page is today");
  assert.equal(w("2026-12-09T06:00:00Z"), "tomorrow at 10 PM", "the post due tomorrow rather than tonight");
  assert.equal(w("2026-12-10T14:30:00Z"), "on 10 Dec at 6:30 AM");
  assert.equal(sp(dueWords(POST_AT, "Europe/London", { now: T0, ...en })), "today at 6 AM", "another owner's zone, another day and time");
  assert.equal(dueWords("not a time", PT, { now: T0 }), "");
});

test("the line: both duties, only the post, only the front page, and none (Home keeps its line)", () => {
  const name = (/** @type {string} */ s) => (s === "dev-build@starter" ? "Dev Build" : s.split("@")[0]);
  const line = (/** @type {any} */ due, now = T0) => sp(firstDueLine(due, { name, now, ...en }));
  const post = { lead: "dev-build@starter", at: POST_AT }, front = { at: FRONT_AT };
  assert.equal(line({ post, front, tz: PT }), "Dev Build's first post comes tonight at 10 PM, and the first front page tomorrow at 6:30 AM.");
  assert.equal(line({ post: { ...post, at: "2026-12-09T06:00:00Z" }, front, tz: PT }, Date.parse("2026-12-08T07:30:00Z")),
    "Dev Build's first post comes tomorrow at 10 PM, and the first front page tomorrow at 6:30 AM.", "duties set up at 11:30 PM");
  // After midnight the next 06:30 is before tonight's post; nextDue names the one after it, so the line gets that.
  assert.equal(line({ post: { ...post, at: "2026-12-09T06:00:00Z" }, front: { at: "2026-12-09T14:30:00Z" }, tz: PT }, Date.parse("2026-12-08T09:00:00Z")),
    "Dev Build's first post comes tonight at 10 PM, and the first front page tomorrow at 6:30 AM.", "after midnight");
  assert.equal(line({ post, front: null, tz: PT }), "Dev Build's first post comes tonight at 10 PM.");
  assert.equal(line({ post: null, front, tz: PT }), "The first front page comes tomorrow at 6:30 AM.");
  assert.equal(line({ post: null, front: null, tz: PT }), "");
  assert.equal(line(null), "");
  assert.equal(line(undefined), "");
  assert.equal(sp(firstDueLine({ post: { lead: "booking-lead@shop", at: POST_AT }, front: null, tz: PT }, { now: T0, ...en })), "booking-lead's first post comes tonight at 10 PM.", "no name given: the seat's name");
  assert.equal(PWORDS.firstLine, "Your team's posts land here by day.", "today's line, unchanged");
});

// ---- the data: when a duty comes, from the watchdog's own record ----
const POST_SPEC = 'message: "node /x/digests.mjs draft post --pod dev"', FRONT_SPEC = 'message: "node /x/digests.mjs draft front-page --tz America/Los_Angeles"';
const job = (/** @type {any} */ x) => ({ policy: "periodic-reminder", state: "active", registeredAt: new Date(T0).toISOString(), lastEvaluationAt: null, registeredByGeneration: null, registeredBySession: REGISTRAR, ...x });
const DUTIES = () => [
  job({ jobId: "wd-1", specYaml: POST_SPEC, targetSession: "dev-build@starter", intervalSeconds: (Date.parse(POST_AT) - T0) / 1000 }),
  job({ jobId: "wd-2", specYaml: FRONT_SPEC, targetSession: "dev-build@starter", intervalSeconds: (Date.parse(FRONT_AT) - T0) / 1000 }),
];

test("nextDue: each duty's last evaluation (else its registration) plus its interval; the soonest ahead; one already due says nothing", () => {
  assert.deepEqual(nextDue(DUTIES(), T0), { post: { lead: "dev-build@starter", at: POST_AT }, front: { at: FRONT_AT, lead: "dev-build@starter" } });
  assert.equal(dueOf({ lastEvaluationAt: "2026-12-08T06:00:00Z", registeredAt: "2026-12-01T00:00:00Z", intervalSeconds: 86400 }), Date.parse("2026-12-09T06:00:00Z"));
  assert.equal(dueOf({ registeredAt: "x", intervalSeconds: 60 }), null);
  assert.equal(dueOf({ registeredAt: "2026-12-08T00:00:00Z", intervalSeconds: 0 }), null);
  assert.deepEqual(nextDue(DUTIES(), Date.parse(POST_AT)), { post: null, front: { at: FRONT_AT, lead: "dev-build@starter" } }, "the post is firing now: unknown, not a time in the past");
  const two = [...DUTIES(), job({ jobId: "wd-3", specYaml: 'message: "node /x/digests.mjs draft post --pod ops"', targetSession: "ops-lead@starter", intervalSeconds: 3600 })];
  assert.deepEqual(nextDue(two, T0).post, { lead: "ops-lead@starter", at: new Date(T0 + 3600_000).toISOString() }, "two teams: the soonest post");
  assert.deepEqual(nextDue([job({ jobId: "wd-4", specYaml: 'message: "node /x/digests.mjs draft team --pod dev"', targetSession: "dev-build@starter", intervalSeconds: 60 })], T0),
    { post: null, front: null }, "a pre-Press team reminder isn't a post");
});

function watchdog(jobs = DUTIES()) {
  const w = { jobs, lists: 0, fail: false, clock: T0 };
  /** @type {any} */
  const rig = async (/** @type {string[]} */ args) => {
    if (args[1] === "list") { w.lists++; return w.fail ? { code: 1, out: "", err: "down" } : { code: 0, out: JSON.stringify({ jobs: w.jobs.filter((j) => args.includes("--all") || j.state === "active") }), err: "" }; }
    return { code: 2, out: "", err: "not in this test" };
  };
  return { w, rig };
}
const dutiesOf = (/** @type {any} */ rig, /** @type {any} */ w, cfg = {}) => pressDuties({ readRoster: async () => null, rig, skill: async () => ({ code: 1, out: "", err: "" }), cfg,
  log: () => {}, now: () => w.clock, findSkill: () => null });

const settle = () => new Promise((r) => setImmediate(r));
test("firstDue: one watchdog read, kept for a few minutes; read again (in the background) once it's old, or once a duty in it has come due", async () => {
  const { w, rig } = watchdog(), d = dutiesOf(rig, w);
  assert.deepEqual(await d.firstDue(), { post: { lead: "dev-build@starter", at: POST_AT }, front: { at: FRONT_AT, lead: "dev-build@starter" } });
  assert.equal(w.lists, 1);
  w.clock += DUE_FRESH_MS - 1; await d.firstDue(); await d.firstDue();
  assert.equal(w.lists, 1, "a page view reads no watchdog while the last read is fresh");
  w.clock = T0 + DUE_FRESH_MS; await d.firstDue(); await settle();
  assert.equal(w.lists, 2, "an old read is read again");
  // Read half a minute before the post is due; it fires and the skill re-times it to tomorrow's 10 PM. Though that read is still fresh,
  // a duty in it has come due, so the next view a minute on reads again (and not again for a minute).
  w.clock = Date.parse(POST_AT) - 30_000; await d.firstDue(); await settle();
  assert.equal(w.lists, 3);
  w.jobs[0] = { ...w.jobs[0], lastEvaluationAt: POST_AT, intervalSeconds: 86400 };
  w.clock = Date.parse(POST_AT) + 10_000;
  assert.equal((await d.firstDue())?.post, null, "within a minute of the last read: not read again, and the due post says nothing");
  assert.equal(w.lists, 3);
  w.clock = Date.parse(POST_AT) - 30_000 + DUE_REREAD_MS;
  assert.equal((await d.firstDue())?.post, null, "the page answers at once from the last read; the read again runs in the background");
  await settle();
  assert.equal(w.lists, 4);
  const after = await d.firstDue();
  assert.deepEqual(after?.post, { lead: "dev-build@starter", at: "2026-12-09T06:00:00.000Z" });
  await d.firstDue();
  assert.equal(w.lists, 4);
});

test("firstDue: the watchdog never read is unknown (null); a failed re-read keeps the last answer, minus what has come due", async () => {
  const { w, rig } = watchdog(); w.fail = true;
  const d = dutiesOf(rig, w);
  assert.equal(await d.firstDue(), null);
  w.fail = false; await d.firstDue(); w.fail = true;
  w.clock = Date.parse(POST_AT) + 1000;
  assert.deepEqual(await d.firstDue(), { post: null, front: { at: FRONT_AT, lead: "dev-build@starter" } });
});

test("firstDue reads any registrar's duties (another tool's) and works with pressDuties: false; a check's own read answers it too", async () => {
  const { w, rig } = watchdog(DUTIES().map((j) => ({ ...j, registeredBySession: "setup-tool" })));
  assert.deepEqual(await dutiesOf(rig, w, { pressDuties: false }).firstDue(), { post: { lead: "dev-build@starter", at: POST_AT }, front: { at: FRONT_AT, lead: "dev-build@starter" } });
  const { w: w2, rig: rig2 } = watchdog(DUTIES().map((j) => ({ ...j, registeredBySession: "setup-tool" })));
  const roster = [{ rigId: "01S", rigName: "starter", logicalId: "dev.build", canonicalSessionName: "dev-build@starter", nodeKind: "agent" }];
  const d = pressDuties({ readRoster: async () => roster, rig: rig2, skill: async () => ({ code: 1, out: "", err: "" }), cfg: {}, log: () => {}, now: () => w2.clock, findSkill: () => null });
  await d.check();
  const read = w2.lists;
  assert.ok(read >= 1, "the check read the watchdog");
  assert.equal((await d.firstDue())?.post?.at, POST_AT);
  assert.equal(w2.lists, read, "the check's read is the cached one");
  const post = Object.entries(d.status()).find(([k]) => k.startsWith("post:"));
  assert.equal(post?.[1]?.state, "present", "another tool's post duty counts as in place: nothing registered beside it");
});

// ---- Home's press route ----
const tmp = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), "press-due-")); dirs.push(x); return x; };
async function press(cfg, pressDue) {
  const r = /** @type {any} */ ({});
  let asked = 0;
  await homeRoute({ method: "GET", url: "/api/places/home/press" }, {}, { path: "/press", viewer: { owner: true }, daemon: async () => ({ status: 404, body: null }), cfg,
    json: (/** @type {any} */ _r, /** @type {number} */ c, /** @type {any} */ b) => { r.code = c; r.body = b; return true; },
    ...(pressDue ? { pressDue: async () => { asked++; return pressDue(); } } : {}) });
  return { ...r, asked };
}

test("Home's press route: an empty Press carries firstDue in the owner's zone; one with a piece, or nothing known, carries none", async () => {
  const TOKYO = Intl.DateTimeFormat().resolvedOptions().timeZone === "Asia/Tokyo" ? "Europe/Paris" : "Asia/Tokyo";   // never this machine's zone
  const root = tmp(), cfg = { roots: { work: root }, owner: { timeZone: TOKYO } };
  const due = { post: { lead: "dev-build@starter", at: POST_AT }, front: { at: FRONT_AT } };
  const a = await press(cfg, () => due);
  assert.equal(a.code, 200); assert.equal(a.body.empty, true);
  assert.deepEqual(a.body.firstDue, { ...due, tz: TOKYO });
  assert.equal((await press(cfg, () => ({ post: null, front: null }))).body.firstDue, undefined, "no duty: nothing added");
  assert.equal((await press(cfg, () => null)).body.firstDue, undefined, "the watchdog unread: nothing added");
  assert.equal((await press(cfg, () => { throw new Error("x"); })).body.firstDue, undefined);
  assert.equal((await press(cfg)).body.firstDue, undefined, "a host with no duties to ask");
  const noZone = await press({ roots: { work: root } }, () => due);
  assert.equal(noZone.body.firstDue.tz, Intl.DateTimeFormat().resolvedOptions().timeZone, "no owner zone: this machine's, as the skill's own");
  const day = path.join(root, "project", "press", "2026-12-07", "posts"); fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, "first.md"), "---\nkind: post\ndate: 2026-12-07\nauthor: dev-build@starter\ntitle: First\n---\nText.\n");
  _resetPressCache();
  const full = await press(cfg, () => due);
  assert.equal(full.body.empty, false); assert.equal(full.body.firstDue, undefined, "a Press with a piece has no before-first line");
  // The Press by default: a Press with pieces still says when the next front page comes (Home's footer), from the same read.
  assert.deepEqual(full.body.schedule, { front: due.front, post: due.post, tz: TOKYO });
});

test("the host hands Home's place its duties' firstDue (under a test the rig is never run: unknown)", async (t) => {
  /** @type {any} */ let got = null;
  const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", bearer: "", owner: { name: "Maya", timeZone: PT }, person: "maya", people: {}, roots: {}, appsRoot: null };
  const handler = await createHost(cfg, {
    fetchImpl: async (u) => (/\/humans/.test(String(u)) ? new Response(JSON.stringify({ humans: [{ entityId: "maya", displayName: "Maya" }] })) : new Response("{}", { status: 404 })),
    accessGate: null,
    places: { home: async (/** @type {any} */ _req, /** @type {any} */ _res, /** @type {any} */ args) => { got = { fn: typeof args.pressDue, due: await args.pressDue(), tz: args.cfg.owner.timeZone }; return args.json(200, { ok: true }); },
      decisions: async (/** @type {any} */ _q, /** @type {any} */ _s, /** @type {any} */ args) => { got = { other: typeof args.pressDue }; return args.json(200, { ok: true }); } },
  });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", () => r(null)));
  t.after(() => { server.close(); handler.close?.(); });
  const port = cfg.port = /** @type {any} */ (server.address()).port;
  await (await fetch(`http://127.0.0.1:${port}/api/places/home/press`)).json();
  assert.deepEqual(got, { fn: "function", due: null, tz: PT });
  await (await fetch(`http://127.0.0.1:${port}/api/places/decisions/`)).json();
  assert.deepEqual(got, { other: "undefined" }, "only Home's place");
});

// ---- the page ----
async function draw(/** @type {any} */ press, roster = { agents: [{ id: "dev-build@starter", name: "Dev Build" }] }) {
  const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
  const ctx = { lead: "dev-build@starter", api: async (/** @type {string} */ u) => (String(u).startsWith("/api/places/home/press") ? press : String(u) === "/api/studio/agents" ? roster : {}),
    href: (/** @type {any} */ x) => (x.agent ? `/agents/${x.agent}?tab=${x.tab}` : "/"), go() {}, live() {}, store: { get: () => null, set() {} } };
  await home.main(el, {}, ctx, new AbortController().signal);
  return sp(el.innerHTML);
}

test("the page: the empty Press says when, the lead named as Agents names it; with nothing registered, today's line", async () => {
  const now = Date.now(), at = (/** @type {number} */ h) => new Date(now + h * 3600_000).toISOString();
  const h = await draw({ ok: true, empty: true, groups: [], firstDue: { post: { lead: "dev-build@starter", at: at(2) }, front: { at: at(30) }, tz: "UTC" } });
  assert.match(h, /<p>Dev Build's first post comes (tonight|today|tomorrow) at [^<]+, and the first front page (tomorrow|on \d+ \w+( \d{4})?) at [^<]+\.<\/p>/);
  assert.doesNotMatch(h, /land here by day/);
  // Before the first piece Home opens on Today: one ask box to the lead, and the Press's line at the foot.
  assert.match(h, /data-today-ask/, "Today's one way to start");
  const plain = await draw({ ok: true, empty: true, groups: [] });
  assert.match(plain, /data-today-ask/, "no team yet: the way to start stays");
  assert.match(plain, /<p>Your team's posts land here by day\.<\/p>/);
  const noName = await draw({ ok: true, empty: true, groups: [], firstDue: { post: { lead: "dev-build@starter", at: at(2) }, front: null, tz: "UTC" } }, { agents: [] });
  assert.match(noName, /<p>dev-build's first post comes (tonight|today|tomorrow) at [^<]+\.<\/p>/, "no roster: the seat's own name");
});

test("the first front page named is the first one after the first post: one due before it would find nothing", async () => {
  const { nextDue } = await import("../server/press-duties.mjs");
  const at = (iso) => ({ policy: "periodic-reminder", state: "active", lastEvaluationAt: null, registeredAt: iso, intervalSeconds: 60 });
  const SK = "/s/digests.mjs";
  const now = Date.parse("2026-12-08T09:00:00Z");   // 1 AM Pacific: the next 06:30 (14:30Z) is before tonight's 22:00 (06:00Z tomorrow)
  const post = { ...at("2026-12-08T08:59:00Z"), intervalSeconds: Math.round((Date.parse("2026-12-09T06:00:00Z") - Date.parse("2026-12-08T08:59:00Z")) / 1000), specYaml: `message: "node ${SK} draft post --pod dev"`, targetSession: "dev-build@starter" };
  const front = { ...at("2026-12-08T08:59:00Z"), intervalSeconds: Math.round((Date.parse("2026-12-08T14:30:00Z") - Date.parse("2026-12-08T08:59:00Z")) / 1000), specYaml: `message: "node ${SK} draft front-page --tz America/Los_Angeles"`, targetSession: "dev-build@starter" };
  const d = nextDue([post, front], now);
  assert.equal(d.post?.at, "2026-12-09T06:00:00.000Z");
  assert.equal(d.front?.at, "2026-12-09T14:30:00.000Z", "a day on from today's 06:30, after the first post");
  assert.equal(nextDue([front], now).front?.at, "2026-12-08T14:30:00.000Z", "with no post known, the next one as it is");
});
