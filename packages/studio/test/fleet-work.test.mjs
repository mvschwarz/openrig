// Your machines' work from the home Studio (server/places/fleetwork.mjs): each paired machine's active rows through home's Core read-through,
// with honest per-machine states: fresh, stale (the last good copy, with its time), older (home's Core refuses the read-through) and
// unreadable. Never an empty answer for a machine that wasn't read.
import test from "node:test";
import assert from "node:assert/strict";
import { createFleetWork, rowOf, MAX_ITEMS } from "../server/places/fleetwork.mjs";

const row = (id, extra = {}) => ({ qitemId: id, summary: `work ${id}`, state: "in-progress", destinationSession: "lead@kernel", sourceSession: "orch@kernel",
  tags: ["project:team-x", "mission:tour-x", "slice:01-example"], tsUpdated: "2026-12-09T01:00:00Z", body: "secret body text", ...extra });
const MACHINES = [{ id: "station-b-host", name: "Station B" }, { id: "host-old", name: "Old" }, { id: "host-down", name: "Down" }];
function setup({ answers, clock }) {
  const machines = { machines: async () => ({ machines: MACHINES }) };
  const h = createFleetWork({ machines, now: () => clock.t, readMs: 50 });
  const get = async (p) => { const host = new URL(p, "http://x").searchParams.get("host"); return answers[host] ? answers[host](p) : { status: 0, body: null }; };
  const call = async () => { let out; await h({ method: "GET" }, null, { path: "/", daemon: { get }, json: (s, b) => { out = { s, b }; } }); return out.b; };
  return call;
}

test("each machine's active rows, read through home's Core with its host; only the listed fields leave; older and unreadable said per machine", async () => {
  const seen = [];
  const clock = { t: 1_000_000 };
  const call = setup({ clock, answers: {
    "station-b-host": async (p) => { seen.push(p); return { status: 200, body: [row("qitem-1"), row("qitem-2", { tags: "project:x,mission:m" })] }; },
    "host-old": async () => ({ status: 403, body: { error: "read_through_path_not_allowed" } }),
  } });
  const b = await call();
  assert.equal(b.ok, true);
  assert.match(seen[0], /^\/api\/queue\/list\?activeOnly=1&compact=1&limit=200&host=station-b-host$/);
  const by = Object.fromEntries(b.machines.map((m) => [m.id, m]));
  assert.equal(by["station-b-host"].state, "fresh");
  assert.deepEqual(by["station-b-host"].items[0], { id: "qitem-1", title: "work qitem-1", state: "in-progress", to: "lead@kernel", from: "orch@kernel",
    project: "team-x", mission: "tour-x", slice: "01-example", updatedAt: "2026-12-09T01:00:00Z", blockedOn: null });
  assert.equal(by["station-b-host"].items[1].mission, "m", "comma tags read too");
  assert.ok(!JSON.stringify(b).includes("secret body text"), "a row's body never leaves in the list");
  assert.equal(by["host-old"].state, "older");
  assert.equal(by["host-down"].state, "unreadable");
  assert.deepEqual(b.coverage, { machines: 3, read: 1, unread: ["Down"], older: ["Old"] });
});

test("a machine that can't be read now keeps its last good list with its time for ten minutes, then reads unreadable; never an empty list", async () => {
  const clock = { t: 1_000_000 };
  let up = true;
  const call = setup({ clock, answers: { "station-b-host": async () => (up ? { status: 200, body: [row("qitem-1")] } : { status: 0, body: null }) } });
  await call();
  up = false; clock.t += 5 * 60_000;
  let m = (await call()).machines.find((x) => x.id === "station-b-host");
  assert.equal(m.state, "stale"); assert.equal(m.readAt, 1_000_000); assert.equal(m.items.length, 1);
  clock.t += 6 * 60_000;
  m = (await call()).machines.find((x) => x.id === "station-b-host");
  assert.equal(m.state, "unreadable"); assert.equal(m.items.length, 0);
});

test("a full page says there may be more; a hung machine is bounded and reads unreadable", async () => {
  const clock = { t: 1 };
  const call = setup({ clock, answers: {
    "station-b-host": async () => ({ status: 200, body: Array.from({ length: MAX_ITEMS }, (_, i) => row(`qitem-${i}`)) }),
    "host-old": () => new Promise(() => {}),
  } });
  const b = await call();
  assert.equal(b.machines.find((x) => x.id === "station-b-host").truncated, true);
  assert.equal(b.machines.find((x) => x.id === "host-old").state, "unreadable");
  assert.equal(rowOf({ summary: "no id" }), null);
});

test("the page: one table across the machines, the machine a column; blocked first, then waiting, then moving; a partial read names what wasn't read; each item opens its seat's Work tab there", async () => {
  const { fleetWorkSection, fleetReadable, seatWorkHref, FWORDS } = await import("../web/places/work/fleet.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const it = (id, title, mission, to = "lead@kernel", state = "in-progress", updatedAt = "2026-12-09T01:00:00Z") => ({ id, title, state, to, mission, slice: mission ? "01-example" : null, updatedAt });
  const d = { ok: true, machines: [
    { id: "station-b-host", name: "Station B", state: "fresh", items: [it("q2", "zeta task", "mission-y"), it("q1", "alpha task", "mission-y"), it("q3", "loose", null),
      it("q5", "stuck task", "mission-y", "lead@kernel", "blocked"), it("q6", "newer task", "core", "lead@kernel", "in-progress", "2026-12-09T05:00:00Z")] },
    { id: "host-b", name: "Build VM", state: "stale", readAt: Date.UTC(2026, 11, 9, 1, 0), items: [it("q4", "build task", "core")] },
    { id: "host-c", name: "BOX-02", state: "unreadable", items: [] }, { id: "host-d", name: "STATION-A", state: "older", items: [] }] };
  const h = toHtml(fleetWorkSection(d));
  // Names every machine not read now: a kept one with its list's time, one with no list, a too-old Core apart with its reason. "Showing n of
  // m" counts the lists on the page (the kept one's included, so a kept list never reads "Showing 0 of 1").
  const keptAt = new Date(Date.UTC(2026, 11, 9, 1, 0)).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  assert.equal(FWORDS.partial(2, 4, ["BOX-02"], ["STATION-A"], [{ name: "Build VM", at: keptAt }]),
    `Showing 2 of 4 machines. Couldn't read Build VM just now; showing its list as of ${keptAt}. Couldn't read BOX-02. STATION-A needs a newer OpenRig to show work here.`);
  assert.ok(h.includes(FWORDS.partial(2, 4, ["BOX-02"], ["STATION-A"], [{ name: "Build VM", at: keptAt }])), h);
  assert.equal(FWORDS.partial(1, 1, [], [], [{ name: "B", at: "3:32 AM" }]), "Couldn't read B just now; showing its list as of 3:32 AM.", "every list shown: no 'Showing n of m'");
  // One table, never a card per machine. The order is what needs a person: blocked first, then each by its latest change.
  assert.equal((h.match(/<table /g) ?? []).length, 1, "one table across every machine");
  assert.doesNotMatch(h, /wk-fleet-machine|<h3 class="wk-h3">/, "no card or heading per machine");
  const at = (w) => h.indexOf(`>${w}<`);
  assert.ok(at("stuck task") < at("newer task") && at("newer task") < at("alpha task") && at("alpha task") < at("zeta task"), "blocked, then newest moving, then by name");
  assert.match(h, /<td class="hide-p muted wk-nw">Station B<\/td>/, "the machine is a quiet column, on one line");
  assert.match(h, /<td class="hide-p muted">mission-y · 01-example<\/td>/, "mission and slice in their own column");
  assert.match(h, /<td class="hide-p muted">Not in a mission<\/td>/);
  assert.ok(h.includes(`Build VM · as of ${keptAt}`), "a kept list says when, on its machine's cell, on the viewer's clock as Needs you says it");
  assert.ok(h.includes(`href="${seatWorkHref("station-b-host", "lead@kernel", "q1").replace(/&/g, "&amp;")}"`), "the item's own row on its seat's Work tab");
  // Its title is the kit's row link in the kit's table, as the Work list's own: ink, the whole row opens it, never a column of underlines.
  assert.ok(h.includes(`<a class="or-row-link wk-title" href="${seatWorkHref("station-b-host", "lead@kernel", "q1").replace(/&/g, "&amp;")}">alpha task</a>`), "a quiet row link");
  assert.doesNotMatch(h, /class="or-link"/, "no in-text (underlined) links in the list");
  assert.equal((h.match(/<table class="or-table qtbl wk-fleet-table">/g) ?? []).length, 1, "the kit's table, where .or-row-link applies");
  assert.equal(seatWorkHref("station-b-host", "lead@kernel", "qitem-1"), "/agents/m%3Astation-b-host%3Alead%40kernel?tab=work&item=qitem-1");
  assert.equal(seatWorkHref("station-b-host", "lead@kernel"), "/agents/m%3Astation-b-host%3Alead%40kernel?tab=work");
  // Empty only when every machine answered with nothing; nothing at all when no machine could be read (the line stays).
  assert.match(toHtml(fleetWorkSection({ ok: true, machines: [{ id: "a", name: "A", state: "fresh", items: [] }] })), new RegExp(FWORDS.none));
  assert.doesNotMatch(toHtml(fleetWorkSection({ ok: true, machines: [{ id: "a", name: "A", state: "fresh", items: [] }, { id: "b", name: "B", state: "unreadable", items: [] }] })), new RegExp(FWORDS.none), "a partial read is never 'nothing'");
  assert.equal(fleetReadable({ ok: true, machines: [{ state: "older" }, { state: "unreadable" }] }), false);
  // A machine kept from an earlier read whose list was empty, and that can't be read now: never "Nothing in flight".
  const stale = toHtml(fleetWorkSection({ ok: true, machines: [{ id: "a", name: "A", state: "fresh", items: [] }, { id: "b", name: "B", state: "stale", readAt: 1, items: [] }] }));
  assert.doesNotMatch(stale, new RegExp(FWORDS.none)); assert.match(stale, /Couldn't read B just now; showing its list as of [^.]+\./);
  assert.doesNotMatch(stale, /Showing \d+ of/, "both lists are on the page");
});

test("Core's bookkeeping (a team notice) is folded into a count, never listed as work; a machine with only that reads nothing in flight", async () => {
  const notice = row("qitem-roster-ready-0123456789abcdef0123", { summary: "Team seats and edges recorded (information only)", sourceSession: "daemon@kernel", tags: ["roster-ready"] });
  const clock = { t: 1_000_000 };
  const call = setup({ clock, answers: { "station-b-host": async () => ({ status: 200, body: [notice, row("qitem-1")] }), "host-old": async () => ({ status: 200, body: [notice] }), "host-down": async () => ({ status: 200, body: [] }) } });
  const b = await call(), by = Object.fromEntries(b.machines.map((m) => [m.id, m]));
  assert.deepEqual(by["station-b-host"].items.map((i) => i.id), ["qitem-1"]); assert.equal(by["station-b-host"].bookkeeping, 1);
  assert.deepEqual(by["host-old"].items, []); assert.equal(by["host-down"].bookkeeping, undefined);
  const { fleetWorkSection, FWORDS } = await import("../web/places/work/fleet.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const h = toHtml(fleetWorkSection(b));
  assert.ok(h.includes(FWORDS.bookkeeping(1)), h); assert.ok(!h.includes("Team seats and edges recorded"));
  assert.match(toHtml(fleetWorkSection({ ok: true, machines: [{ id: "a", name: "A", state: "fresh", items: [], bookkeeping: 2 }] })), new RegExp(FWORDS.none));
});

test("an item addressed to a person (<person>@external) isn't linked to an agent page; a seat's is", async () => {
  const { fleetWorkSection, isSeat } = await import("../web/places/work/fleet.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  assert.equal(isSeat("build-a@shop"), true); assert.equal(isSeat("nadia@external"), false); assert.equal(isSeat("not a seat"), false); assert.equal(isSeat(null), false);
  const h = toHtml(fleetWorkSection({ ok: true, machines: [{ id: "b", name: "B", state: "fresh", items: [
    { id: "q1", title: "for nadia", state: "pending", to: "nadia@external" }, { id: "q2", title: "for build", state: "pending", to: "build-a@shop" }] }] }));
  assert.doesNotMatch(h, /m%3Ab%3Anadia%40external/); assert.match(h, /m%3Ab%3Abuild-a%40shop\?tab=work&amp;item=q2/);
});

test("Core's own system rows (a stuck-sweep recovery finding) are folded with the bookkeeping, never listed as work", async () => {
  // As Core writes one on a paired machine: id qitem-recovery-<16 hex>, from and to the row's source, tagged stuck-sweep-finding.
  const finding = row("qitem-recovery-0000000000000002", { summary: "Checked on qitem-20300101000000-0000000000000001: nobody has picked it up in 64 minutes",
    sourceSession: "qa-fixture@shop", destinationSession: "qa-fixture@shop", tags: ["stuck-sweep-finding", "stuck-sweep:unclaimed-obligation:qitem-20300101000000-0000000000000001", "recovery-for:qitem-20300101000000-0000000000000001", "project:shop", "mission:returns"] });
  const clock = { t: 1_000_000 };
  const call = setup({ clock, answers: { "station-b-host": async () => ({ status: 200, body: [finding, row("qitem-1")] }), "host-old": async () => ({ status: 200, body: [] }), "host-down": async () => ({ status: 200, body: [] }) } });
  const b = await call(), by = Object.fromEntries(b.machines.map((m) => [m.id, m]));
  assert.deepEqual(by["station-b-host"].items.map((i) => i.id), ["qitem-1"]); assert.equal(by["station-b-host"].bookkeeping, 1);
});

test("every listed machine is read in one round, never in batches", async () => {
  const { AT_ONCE, READ_MS } = await import("../server/places/fleetwork.mjs");
  const src = (await import("node:fs")).readFileSync(new URL("../server/places/machines.mjs", import.meta.url), "utf8");
  const max = Number(/const MAX_MACHINES = (\d+)/.exec(src)?.[1]);
  assert.ok(max > 0 && AT_ONCE >= max, `AT_ONCE (${AT_ONCE}) covers the machine list's cap (${max})`);
  assert.equal(READ_MS, 8000, "each machine still bounded");
});

// Home's line per linked machine: finished today and waiting, read live.
function setupToday({ answers, clock, tz = "America/Los_Angeles" }) {
  const machines = { machines: async () => ({ machines: MACHINES }) };
  const h = createFleetWork({ machines, now: () => clock.t, readMs: 50 });
  const get = async (p) => { const host = new URL(p, "http://x").searchParams.get("host"); return answers[host] ? answers[host](p) : { status: 0, body: null }; };
  return async () => { let out; await h({ method: "GET" }, null, { path: "/today", daemon: { get }, json: (s, b) => { out = { s, b }; }, cfg: { owner: { timeZone: tz } } }); return out.b; };
}

test("Home's /today: each machine's finished-today (the owner's day, from done rows) and waiting (Work's own active read); unreachable is never zero", async () => {
  // 2026-12-16 18:00Z is 10:00 in Los Angeles, so the owner's day is 2026-12-16 there; 07:00Z that morning is still the 15th there.
  const clock = { t: Date.parse("2026-12-16T18:00:00Z") }, seen = [];
  const call = setupToday({ clock, answers: {
    "station-b-host": async (p) => {
      seen.push(p);
      const q = new URL(p, "http://x").searchParams;
      if (q.get("state") === "done") return { status: 200, body: [row("d1", { state: "done", tsUpdated: "2026-12-16T17:00:00Z" }), row("d2", { state: "done", tsUpdated: "2026-12-16T09:00:00Z" }),
        row("d3", { state: "done", tsUpdated: "2026-12-16T07:00:00Z" }), row("d4", { state: "done", tsUpdated: "2026-12-10T07:00:00Z" })] };
      return { status: 200, body: [row("a1"), row("a2"), row("a3")] };
    },
    "host-old": async () => ({ status: 403, body: { error: "read_through_path_not_allowed" } }),
  } });
  const b = await call();
  assert.equal(b.ok, true); assert.equal(b.day, "2026-12-16");
  const by = Object.fromEntries(b.machines.map((m) => [m.id, m]));
  assert.deepEqual([by["station-b-host"].finished, by["station-b-host"].waiting, by["station-b-host"].state], [2, 3, "fresh"],
    "d1 and d2 fall on the owner's day; d3 (the 15th in Los Angeles) and d4 (an older Core ignoring updatedSince) don't");
  assert.ok(seen.some((p) => /state=done&updatedSince=2026-12-15T16%3A00%3A00\.000Z&compact=1&limit=200&host=station-b-host/.test(p)), seen.join("\n"));
  assert.deepEqual(by["host-old"], { id: "host-old", name: "Old", state: "older" });
  assert.deepEqual(by["host-down"], { id: "host-down", name: "Down", state: "unreadable" }, "no counts at all, never 0");
});

test("Home's machine lines: the words, the bounded and stale forms, and nothing drawn before the read or with no other machine", async () => {
  const { machinesTodayTpl, MWORDS } = await import("../web/places/home/index.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const t = (m) => toHtml(machinesTodayTpl(m, Date.parse("2026-12-16T18:00:00Z")));
  assert.equal(t(null), ""); assert.equal(t({ ok: true, machines: [] }), ""); assert.equal(t({ ok: false, why: "x" }), "");
  const out = t({ ok: true, machines: [{ id: "mac", name: "Maya's Mac", state: "fresh", finished: 2, waiting: 0 }, { id: "vps", name: "VPS", state: "fresh", finished: 200, finishedBounded: true, waiting: 5 },
    { id: "lab", name: "Lab", state: "unreadable" }, { id: "old", name: "Old", state: "older" }, { id: "w", name: "W", state: "fresh", waiting: 1 }] });
  for (const s of [MWORDS.heading, "<b>Maya's Mac</b>", "2 finished today · nothing waiting", "200+ finished today · 5 waiting", MWORDS.down, MWORDS.older, "W</b> · <span>1 waiting"])
    assert.ok(out.includes(s), `${s}\n${out}`);
  assert.ok(!/Lab<\/b> · <span>[^<]*\d/.test(out), "an unreachable machine shows no number");
});
