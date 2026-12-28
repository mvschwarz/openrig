// Team digests and workstream editions (one validator, briefing.mjs) and Home's read of them (home.mjs + lib/digests.mjs). What shipped
// per day is test/shipped.test.mjs. Invented teams, seats and days only; no real daemon.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEdition, changeOf } from "../server/places/lib/briefing.mjs";
import { readDigests } from "../server/places/lib/digests.mjs";
import { readPress } from "../server/places/lib/press-read.mjs";
import { handle as home, _resetMentionCache } from "../server/places/home.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures", "editions");
const D = "2030-01-14";
const S = "openrig.studio-briefing.v1";
const name = `${D}-r1.json`;
const parse = (o) => parseEdition(JSON.stringify(o), name);
const team = (extra = {}) => ({ schema: S, id: `${D}-r1`, date: D, revision: 1, kind: "team", team: "app-team", author: "builder@demo", writtenAt: `${D}T06:40Z`,
  lines: [{ who: "builder@demo", at: `${D}T02:10Z`, workstream: "launch", what: "Opened [the change](mention:1).", links: [{ kind: "url", target: "https://example.com/pr/1", text: "The change" }] }], ...extra });
const stream = (extra = {}) => ({ schema: S, id: `${D}-r1`, date: D, revision: 1, kind: "workstream", workstream: "launch", title: "Checkout is on the preview", author: "coordinator@demo",
  writtenAt: `${D}T07:10Z`, digests: [{ team: "app-team", date: D, revision: 1 }],
  sections: [{ id: "checkout", workstream: "launch", author: "coordinator@demo", headline: "Checkout passed", digest: { team: "app-team", date: D } }], ...extra });
const reasons = (o) => parse(o).invalid ?? [];

test("a team digest: lines of one sentence each, by a seat, at a time, with links to the real work; no sections", () => {
  const ok = parse(team());
  assert.ok(ok.edition, JSON.stringify(ok.invalid));
  assert.equal(ok.edition.kind, "team"); assert.equal(ok.edition.team, "app-team"); assert.equal(ok.edition.title, null, "a team digest's title is optional");
  assert.deepEqual(ok.edition.lines[0].links, [{ kind: "url", target: "https://example.com/pr/1", text: "The change" }]);
  assert.deepEqual(ok.edition.sections, []);
  assert.equal(ok.edition.label, null); assert.equal(parse(team({ label: " App team " })).edition.label, "App team");
  for (const [why, o, want] of [
    ["no lines", team({ lines: [] }), /lines must list 1 to/],
    ["no team", team({ team: "App Team" }), /team must be the team's id/],
    ["sections on a team digest", team({ sections: [] }), /has lines, not sections/],
    ["a label that isn't a short name", team({ label: "x".repeat(81) }), /label must be short text/],
    ["a line that isn't a seat", team({ lines: [{ ...team().lines[0], who: "builder" }] }), /who must be a seat address/],
    ["a line without a time", team({ lines: [{ ...team().lines[0], at: "today" }] }), /at must be an ISO UTC time/],
    ["two lines in one", team({ lines: [{ ...team().lines[0], what: "One.\nTwo." }] }), /what must be one line/],
    ["a marker past its links", team({ lines: [{ ...team().lines[0], what: "See [x](mention:2)." }] }), /points at mention:2/],
  ]) assert.ok(reasons(o).some((r) => want.test(r)), `${why}: ${reasons(o)}`);
});

test("a workstream edition: its id, the digests it was written from, and stories that name their digest", () => {
  const ok = parse(stream());
  assert.ok(ok.edition, JSON.stringify(ok.invalid));
  assert.equal(ok.edition.workstream, "launch");
  assert.deepEqual(ok.edition.digests, [{ team: "app-team", date: D, revision: 1 }]);
  assert.deepEqual(ok.edition.sections[0].digest, { team: "app-team", date: D });
  for (const [why, o, want] of [
    ["no digests", stream({ digests: [] }), /digests must list the 1 to/],
    ["a digest without a revision", stream({ digests: [{ team: "app-team", date: D }] }), /digests\[0\] must be/],
    ["a story in another workstream", stream({ sections: [{ ...stream().sections[0], workstream: "growth" }] }), /this edition's workstream/],
    ["a story from a digest it wasn't written from", stream({ sections: [{ ...stream().sections[0], digest: { team: "site-team" } }] }), /must name one of the edition's digests/],
  ]) assert.ok(reasons(o).some((r) => want.test(r)), `${why}: ${reasons(o)}`);
  // The fields of one kind don't belong on another.
  const daily = { schema: S, id: `${D}-r1`, date: D, revision: 1, kind: "daily", title: "Your briefing", author: "lead@demo", writtenAt: `${D}T07:00Z`,
    sections: [{ id: "a", author: "lead@demo", headline: "x" }] };
  assert.ok(parse(daily).edition);
  assert.ok(reasons({ ...daily, team: "app-team" }).some((r) => /only for a "team" digest/.test(r)));
  assert.ok(reasons({ ...daily, digests: [] }).some((r) => /only for a "workstream" edition/.test(r)));
  assert.ok(reasons({ ...daily, sections: [{ ...daily.sections[0], digest: { team: "x" } }] }).some((r) => /digest is only for a "workstream"/.test(r)));
  assert.ok(reasons({ ...daily, kind: "weekly" }).some((r) => /kind must be one of/.test(r)));
});

test("the new link kinds: url (https only), decision (a decision id), change (repo@revision or repo@base..revision)", () => {
  const withLink = (kind, target) => team({ lines: [{ ...team().lines[0], what: "x [y](mention:1)", links: [{ kind, target, text: "y" }] }] });
  for (const [kind, target] of [["url", "https://example.com/pr/1"], ["url", "https://preview.example.com/a?b=1"], ["decision", "decision-20300113-0900-payments-provider"],
    ["change", "demo/app@abc1234"], ["change", "app@abc1234..def5678"], ["change", "demo/app@0123456789abcdef0123456789abcdef01234567"]])
    assert.ok(parse(withLink(kind, target)).edition, `${kind} ${target}: ${reasons(withLink(kind, target))}`);
  for (const [kind, target] of [["url", "http://example.com/pr/1"], ["url", "javascript:alert(1)"], ["url", "https://"], ["decision", "decision-2030-0900-x"], ["decision", "item-1"],
    ["change", "demo/app"], ["change", "demo/app@xyz"], ["change", "../app@abc1234"], ["link", "https://example.com"]])
    assert.ok(reasons(withLink(kind, target)).some((r) => /links\[0\] must be/.test(r)), `${kind} ${target} is refused`);
  assert.deepEqual(changeOf("demo/app@abc1234..def5678"), { host: null, repo: "demo/app", base: "abc1234", revision: "def5678", href: null });
  // With its host, a change on a known forge opens there: a range as a compare, one commit as the commit.
  assert.equal(changeOf("github.com/demo/app@abc1234..def5678").href, "https://github.com/demo/app/compare/abc1234...def5678");
  assert.equal(changeOf("github.com/demo/app@def5678").href, "https://github.com/demo/app/commit/def5678");
  assert.equal(changeOf("gitlab.com/demo/app@def5678").href, "https://gitlab.com/demo/app/-/commit/def5678");
  assert.equal(changeOf("git.example.com/demo/app@def5678").href, null);          // an unknown host: shown, not linked
  assert.deepEqual(changeOf("my.example/app@def5678"), { host: null, repo: "my.example/app", base: null, revision: "def5678", href: null });   // two parts: owner/name, no host
  assert.equal(changeOf("github.com/app@def5678")?.host ?? null, null);            // a host needs owner/name after it
  // The daily's sections take the same kinds.
  const daily = { schema: S, id: `${D}-r1`, date: D, revision: 1, kind: "daily", title: "t", author: "lead@demo", writtenAt: `${D}T07:00Z`,
    sections: [{ id: "a", author: "lead@demo", headline: "[d](mention:1)", mentions: [{ kind: "decision", target: "decision-20300113-0900-payments-provider", text: "d" }] }] };
  assert.ok(parse(daily).edition);
});

// Home's answer: a minimal invented daemon (a rig, the waiting read unavailable, one decision in the stream).
function daemonFor() {
  const calls = [];
  const daemon = async (p) => {
    calls.push(p);
    const u = new URL(p, "http://d");
    if (u.pathname === "/api/rigs") return { status: 200, body: [{ id: "rig-1", name: "demo" }] };
    if (u.pathname === "/api/rigs/rig-1/nodes") return { status: 200, body: ["lead@demo", "builder@demo"].map((s) => ({ canonicalSessionName: s })) };
    if (u.pathname === "/api/stream/decision-20300113-0900-payments-provider")
      return { status: 200, body: { id: "decision-20300113-0900-payments-provider", body: JSON.stringify({ schema: "openrig.decision/v1", title: "Payments provider: the hosted checkout" }) } };
    return { status: 404, body: null };
  };
  return { daemon, calls };
}
let dirs = [];
function workspace() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "digests-")); dirs.push(d);
  fs.cpSync(path.join(FIX, "briefings"), path.join(d, "project", "briefings"), { recursive: true });
  return { cfg: { daemon: `http://fake-${dirs.length}`, dataDir: path.join(d, "data"), daemonId: "daemon-test-01", roots: { work: d }, lead: "lead@demo" }, dir: path.join(d, "project", "briefings") };
}
async function piece(cfg, d, p) {
  const r = { code: 0, body: null };
  await home({ method: "GET", url: `http://x/api/places/home/${p}` }, {}, { path: p, viewer: { owner: true, name: "June", entityId: "june" }, daemon: d.daemon,
    json: (_res, code, body) => { r.code = code; r.body = body; return true; }, readBody: async () => "{}", cfg });
  return r;
}
test.afterEach(() => { _closeStores(); _resetAgents(); });
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

test("Home (the Press) reads a day's team files as posts and its workstream editions as journals drawing on them; a post's links resolve when it opens", async () => {
  const { cfg } = workspace(), d = daemonFor();
  const p = readPress(cfg, { today: D });
  const day = p.groups[0].days[0].day;
  assert.equal(day.front.source, "older"); assert.equal(day.front.link, `/home/${D}/front-page`);
  assert.deepEqual(day.journals.map((j) => [j.piece.slug, j.posts.map((x) => x.piece.slug)]).sort(), [["growth", ["team-site-team"]], ["launch", ["team-app-team"]]]);
  assert.deepEqual(day.other, [], "every team file was drawn on by a workstream edition");
  const app = day.journals.find((j) => j.piece.slug === "launch").posts[0].piece;
  assert.equal(app.title, "App team", "a team file's title: the writer's own, else the team's name");
  assert.equal(app.author, "builder@demo"); assert.equal(app.source, "older");
  const r = await piece(cfg, d, `press/piece/${D}/posts/team-app-team`);
  assert.equal(r.code, 200);
  const dg = r.body.older.digest;
  assert.equal(dg.lines.length, 3);
  assert.deepEqual(dg.lines[0].links[0].resolved, { href: "https://example.com/demo/app/pull/42", host: "example.com" });
  assert.deepEqual(dg.lines[2].links[0].resolved, { id: "decision-20300113-0900-payments-provider", title: "Payments provider: the hosted checkout", replaced: false });
  assert.deepEqual(dg.lines[2].links[1].resolved, { host: "github.com", repo: "demo/app", base: null, revision: "abc1234", href: "https://github.com/demo/app/commit/abc1234" });
  assert.equal(d.calls.filter((x) => x.startsWith("/api/stream/")).length, 1, "one stream read for the one decision");
  assert.deepEqual(r.body.crumbs.map((c) => c.label), ["Mon 14 Jan 2030", "Front page", "Launch journal", "App team"], "the year shows: not this year; the post leads up to its day's front page");
  const j = await piece(cfg, d, `press/piece/${D}/journals/launch`);
  assert.equal(j.body.older.edition.workstream, "launch");
  assert.deepEqual(j.body.older.teams["app-team"], { label: "App team", link: `/home/${D}/posts/team-app-team` }, "each story opens the team post it came from");
  assert.deepEqual(j.body.older.edition.sections[0].mentions[0].resolved, { href: "https://preview.example.com/checkout", host: "preview.example.com" });
});

test("a digest that breaks a rule, or sits in another team's folder, is listed as unreadable with its reasons, never hidden", async () => {
  const { cfg, dir } = workspace(), d = daemonFor();
  fs.mkdirSync(path.join(dir, "teams", "bad-team")); fs.writeFileSync(path.join(dir, "teams", "bad-team", name), "{ not json");
  fs.mkdirSync(path.join(dir, "teams", "other-team"));
  fs.copyFileSync(path.join(dir, "teams", "app-team", name), path.join(dir, "teams", "other-team", name));
  // A daily filed as the growth workstream's newer revision; and a broken newer revision of app-team's digest.
  const daily = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  fs.writeFileSync(path.join(dir, "workstreams", "growth", `${D}-r2.json`), JSON.stringify({ ...daily, id: `${D}-r2`, revision: 2 }));
  fs.writeFileSync(path.join(dir, "teams", "app-team", `${D}-r2.json`), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, "teams", "app-team", name), "utf8")), id: `${D}-r2`, revision: 2, lines: [] }));
  const r = { body: readDigests(dir, D) };
  const bad = r.body.teamDigests.find((x) => x.team === "bad-team");
  assert.ok(bad.invalid?.some((w) => /isn't JSON/.test(w)), JSON.stringify(bad));
  const other = r.body.teamDigests.find((x) => x.team === "other-team");
  assert.ok(other.invalid?.some((w) => /its team \(app-team\) isn't its folder \(other-team\)/.test(w)), JSON.stringify(other));
  assert.ok(r.body.workstreamEditions.growth.invalid?.some((w) => /only "workstream" editions belong/.test(w)), JSON.stringify(r.body.workstreamEditions.growth));
  const app = r.body.teamDigests.find((x) => x.team === "app-team");
  assert.equal(app.id, `teams/app-team/${D}-r1`, "the readable revision is shown");
  assert.equal(app.newerInvalid.id, `${D}-r2`); assert.ok(app.newerInvalid.invalid.some((w) => /lines must list/.test(w)), "and the broken newer one is said beside it");
  // A day with no digests is simply empty; a folder with none at all costs nothing.
  assert.deepEqual(readDigests(dir, "2030-02-01"), { teamDigests: [], workstreamEditions: {} });
  assert.deepEqual(readDigests(path.join(dir, "nowhere"), D), { teamDigests: [], workstreamEditions: {} });
});

test("one day's digests open only that day's files, however long each team's history ", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digests-h2-"));
  const day = (n) => new Date(Date.UTC(2030, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
  for (let t = 0; t < 12; t++) {
    const team = `team-${t}`, folder = path.join(dir, "teams", team);
    fs.mkdirSync(folder, { recursive: true });
    for (let n = 0; n < 60; n++) for (const rev of [1, 2]) fs.writeFileSync(path.join(folder, `${day(n)}-r${rev}.json`), JSON.stringify({ schema: S, id: `${day(n)}-r${rev}`, date: day(n), revision: rev, kind: "team", team, author: "lead@demo", writtenAt: `${day(n)}T06:00Z`,
      lines: [{ who: "builder@demo", at: `${day(n)}T02:00Z`, what: `Did thing ${rev}.`, links: [] }] }));
  }
  const opened = [];
  const readFile = (f) => { opened.push(path.basename(f)); return fs.readFileSync(f, "utf8"); };
  const got = readDigests(dir, day(30), { readFile });
  assert.equal(got.teamDigests.length, 12);
  assert.ok(got.teamDigests.every((d) => d.revision === 2 && d.lines[0].what === "Did thing 2."), "the newest revision of that day");
  assert.equal(opened.length, 24, `only the day's 2 files per team are opened, not ${opened.length}`);
  assert.ok(opened.every((n) => n.startsWith(`${day(30)}-r`)));
});

test("past the folder bound, the page is told which teams it shows, in the reader's words", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digests-bound-"));
  for (let t = 0; t <= 40; t++) fs.mkdirSync(path.join(dir, "teams", `team-${String(t).padStart(2, "0")}`), { recursive: true });
  assert.deepEqual(readDigests(dir, D).why, ["showing the first 40 teams"]);
});

test("an older piece's links: the front page's own and a busy team post's all resolve, each on its own page, and decisions aren't read again on the next open ", async () => {
  const { cfg, dir } = workspace(), d = daemonFor();
  const dec = (k, n) => `decision-20300114-0${String(n).padStart(3, "0")}-${k}`;
  const marked = (links) => links.map((_, i) => `[l${i + 1}](mention:${i + 1})`).join(" ");
  // The edition names 30 decisions; the digests name 60 others (the fixture's app team one, a busy team 59, up to ten to a line).
  const ownLinks = Array.from({ length: 30 }, (_, i) => ({ kind: "decision", target: dec("own", i), text: `d${i}` }));
  fs.writeFileSync(path.join(dir, `${D}-r2.json`), JSON.stringify({ schema: S, id: `${D}-r2`, date: D, revision: 2, kind: "daily", title: "Your briefing", author: "lead@demo", writtenAt: `${D}T08:00Z`,
    sections: [0, 1, 2].map((k) => { const m = ownLinks.slice(k * 10, k * 10 + 10); return { id: `s${k}`, author: "lead@demo", headline: `Story ${k}`, done: marked(m), mentions: m }; }) }));
  const lines = Array.from({ length: 6 }, (_, l) => { const links = Array.from({ length: l === 5 ? 9 : 10 }, (_, i) => ({ kind: "decision", target: dec("busy", l * 10 + i), text: `b${i}` })); return { who: "builder@demo", at: `${D}T0${l}:10Z`, what: marked(links), links }; });
  fs.mkdirSync(path.join(dir, "teams", "busy-team"), { recursive: true });
  fs.writeFileSync(path.join(dir, "teams", "busy-team", `${D}-r1.json`), JSON.stringify({ schema: S, id: `${D}-r1`, date: D, revision: 1, kind: "team", team: "busy-team", author: "builder@demo", writtenAt: `${D}T07:00Z`, lines }));
  _resetMentionCache();
  const r = await piece(cfg, d, `press/piece/${D}/front-page`);
  assert.equal(r.code, 200, JSON.stringify(r.body).slice(0, 300));
  assert.equal(r.body.older.edition.revision, 2);
  const busy = await piece(cfg, d, `press/piece/${D}/posts/team-busy-team`);
  assert.equal(busy.code, 200);
  const read = new Set(d.calls.filter((p) => p.startsWith("/api/stream/")).map((p) => decodeURIComponent(p.slice("/api/stream/".length))));
  for (const l of ownLinks) assert.ok(read.has(l.target), `the front page's own ${l.target} is read`);
  for (const line of lines) for (const l of line.links) assert.ok(read.has(l.target), `the team post's ${l.target} is read`);
  const before = d.calls.length;
  await piece(cfg, d, `press/piece/${D}/front-page`);
  assert.equal(d.calls.slice(before).filter((p) => p.startsWith("/api/stream/")).length, 0, "opened again within a minute: no decision is read again");
});

// A team file shows on the day it was written, and Home opens on it, though the newest daily
// edition is older (a daily opens Home only on its own day).
test("Home shows and opens on today's team file though the newest daily is older", async () => {
  const { cfg, dir } = workspace();
  const today = "2030-02-03", old = "2030-01-14";
  fs.rmSync(path.join(dir, "workstreams"), { recursive: true });
  fs.writeFileSync(path.join(dir, "teams", "app-team", `${today}-r1.json`), JSON.stringify(team({ id: `${today}-r1`, date: today, writtenAt: `${today}T06:40Z`, lines: [{ ...team().lines[0], at: `${today}T02:10Z` }] })));
  const p = readPress(cfg, { today });
  assert.deepEqual(p.groups[0].days.map((x) => x.date), [today]);
  assert.deepEqual(p.groups[0].days[0].day.other.map((x) => x.slug), ["team-app-team"]);
  assert.equal(p.opening, `/home/${today}/posts/team-app-team`);
  assert.ok(p.groups.flatMap((g) => g.days).some((x) => x.date === old), "the older day is still listed");
});
