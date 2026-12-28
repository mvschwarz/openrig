// What shipped per day (lib/shipped.mjs): a finished work item, closed no-follow-on by one of this daemon's agent seats, outside the
// self-test project, once, on its close day (not only code-result rows,
// which would leave most days at 0). One compact done-list read per 5 minutes per daemon. Invented seats and days; no real daemon.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { shippedPerDay, _resetShipped, SHIPPED_TTL, LIST_LIMIT, LIST_MAX, FILE_VERSION } from "../server/places/lib/shipped.mjs";

const D = "2030-01-14", T = Date.parse(`${D}T12:00:00.000Z`);
const SEATS = new Set(["workshop-lead@team", "workshop-build@team", "workshop-review@team"]);
const row = (id, { state = "done", closure = "no-follow-on", owner = "workshop-build@team", tags = ["project:demo"], ts = `${D}T09:00:00.000Z` } = {}) =>
  ({ qitemId: id, state, closureReason: closure, destinationSession: owner, tags, tsUpdated: ts });
function fakeDaemon(list) {
  const calls = { list: 0, open: 0, other: [] };
  const fn = async (p) => {
    if (!p.startsWith("/api/queue/list?")) { calls.other.push(p); throw new Error(`unexpected read ${p}`); }
    // As Core answers: the asked states, updated since the time, newest first, at most `limit`, compact.
    const q = new URLSearchParams(p.split("?")[1]);
    assert.equal(q.get("sort"), "updated"); assert.equal(q.get("compact"), "1"); assert.ok(q.get("updatedSince"));
    const states = q.get("state").split(",");
    if (states.includes("done")) calls.list++; else calls.open++;
    const out = list().filter((r) => states.includes(r.state) && r.tsUpdated >= q.get("updatedSince")).sort((a, b) => (a.tsUpdated < b.tsUpdated ? 1 : -1)).slice(0, Number(q.get("limit")));
    return { status: 200, body: out };
  };
  return { fn, calls };
}
const win = { from: "2030-01-13", to: "2030-01-15", seats: SEATS, now: () => T };

test("a finished work item counts once, on its day: closed no-follow-on by an agent seat; nothing else does", async () => {
  _resetShipped();
  const rows = [
    row("built"), row("led", { owner: "workshop-lead@team" }), row("yesterday", { ts: "2030-01-13T22:00:00.000Z" }),
    row("handoff", { closure: "handed_off_to" }), row("escalated", { closure: "escalation" }), row("dropped", { closure: "canceled" }),
    row("refused", { closure: "denied" }), row("replaced", { closure: "superseded" }),
    row("persons", { owner: "cus-abc@external" }), row("operators", { owner: "host-operator@team" }), row("ops", { owner: "ops-agent@external" }),
    row("open", { state: "in-progress" }), row("selftest", { tags: ["project:selftest"] }),
    // OpenRig's own rows an agent closes no-follow-on: a custody finding, and anything else daemon@kernel raised
    row("qitem-recovery-6016adacdd6e990f"), { ...row("woken"), sourceSession: "daemon@kernel" },
    // and Core's stuck sweep and wake escalation, closed by the agent they were handed to, with Core's markers
    { ...row("swept", { owner: "workshop-lead@team", tags: ["stuck-sweep-finding", "stuck-sweep:unclaimed-backlog:workshop-review@team"] }), summary: "Stuck sweep: unclaimed-backlog on workshop-review@team (2 rows)" },
    { ...row("escalation", { owner: "workshop-lead@team", tags: ["wake-escalation", "wake-escalation:workshop-review@team"] }), summary: "Wake escalation: 1 baton(s) stuck — no answer" },
    // A network request an agent answered is the front desk's work: it counts (Core's connector row, from daemon@kernel)
    { ...row("x"), qitemId: "qitem-net-00000000000000000008", sourceSession: "daemon@kernel" },
  ];
  const { fn, calls } = fakeDaemon(() => rows);
  const r = await shippedPerDay({ daemonId: "core-0001" }, fn, win);
  assert.equal(r.known, true); assert.equal(r.partial, false);
  assert.deepEqual(r.perDay, { "2030-01-13": 1, [D]: 3, "2030-01-15": 0 });
  assert.deepEqual(calls.other, [], "no evidence, file or transitions reads: the one compact list only");
  // A project scope counts only that project's finished items (the self-test project included, when asked for by name).
  assert.deepEqual((await shippedPerDay({ daemonId: "core-0001" }, fn, { ...win, project: "selftest" })).perDay, { "2030-01-13": 0, [D]: 1, "2030-01-15": 0 });
  assert.deepEqual((await shippedPerDay({ daemonId: "core-0001" }, fn, { ...win, project: "demo" })).perDay, { "2030-01-13": 1, [D]: 3, "2030-01-15": 0 });
});

test("without the agent seats nothing is counted, never a guess; a failed read and a backwards window say so", async () => {
  _resetShipped();
  const { fn } = fakeDaemon(() => [row("a")]);
  assert.deepEqual(await shippedPerDay({ daemonId: "core-0002" }, fn, { ...win, seats: null }), { known: false, why: "What shipped couldn't be counted just now." });
  assert.deepEqual(await shippedPerDay({ daemonId: "core-0002" }, async () => ({ status: 503, body: null }), win), { known: false, why: "What shipped couldn't be read just now." });
  assert.equal((await shippedPerDay({ daemonId: "core-0002" }, fn, { ...win, from: "2030-01-15", to: D })).known, false);
});

test("light on the daemon: one list read per 5 minutes, then only what changed; a reopened item stops counting until it closes again", async () => {
  _resetShipped();
  let t = T; const rows = [row("a"), row("b")];
  const { fn, calls } = fakeDaemon(() => rows);
  const c = { daemonId: "core-0003" }, w = { ...win, now: () => t };
  assert.equal((await shippedPerDay(c, fn, w)).perDay[D], 2);
  await shippedPerDay(c, fn, w); assert.equal(calls.list, 1, "within the TTL: no read");
  t += SHIPPED_TTL; rows.push(row("c", { ts: "2030-01-15T08:00:00.000Z" }));
  rows[0] = row("a", { state: "in-progress", ts: `${D}T11:00:00.000Z` });   // reopened
  const r = await shippedPerDay(c, fn, w);
  assert.equal(calls.list, 2); assert.equal(calls.open, 1);
  assert.deepEqual(r.perDay, { "2030-01-13": 0, [D]: 1, "2030-01-15": 1 });
});

test("a busy daemon past LIST_MAX answers partial; a window wider than a week answers partial with every day present", async () => {
  _resetShipped();
  const many = Array.from({ length: LIST_MAX + 5 }, (_, i) => row(`r${i}`, { ts: new Date(T - i * 1000).toISOString() }));
  const big = fakeDaemon(() => many);
  assert.equal((await shippedPerDay({ daemonId: "core-0004" }, big.fn, win)).partial, true);
  assert.ok(LIST_LIMIT < LIST_MAX);
  _resetShipped();
  const { fn } = fakeDaemon(() => [row("a")]);
  const wide = await shippedPerDay({ daemonId: "core-0005" }, fn, { ...win, from: "2029-12-01", to: "2030-01-15" });
  assert.equal(wide.partial, true); assert.equal(Object.keys(wide.perDay).length, 46); assert.equal(wide.perDay[D], 1);
});

test("concurrent callers share one read", async () => {
  _resetShipped();
  const { fn, calls } = fakeDaemon(() => [row("a")]);
  const [a, b] = await Promise.all([shippedPerDay({ daemonId: "core-0006" }, fn, win), shippedPerDay({ daemonId: "core-0006" }, fn, win)]);
  assert.deepEqual(a, b); assert.equal(calls.list, 1);
});

test("a restarted Studio keeps its count incrementally; an older file (the code-result verdicts) or another daemon's is ignored", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipped-v2-"));
  try {
    _resetShipped();
    const c = { daemonId: "core-0007", store: { dir, writable: true } };
    const cold = fakeDaemon(() => [row("a"), row("b")]);
    assert.equal((await shippedPerDay(c, cold.fn, win)).perDay[D], 2);
    const file = path.join(dir, "shipped-core-0007.json");
    const doc = JSON.parse(fs.readFileSync(file, "utf8")); assert.equal(doc.version, FILE_VERSION); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    _resetShipped();
    const warm = fakeDaemon(() => [row("a"), row("b")]);
    let since = null; const spy = async (p) => { since ??= new URLSearchParams(p.split("?")[1]).get("updatedSince"); return warm.fn(p); };
    assert.equal((await shippedPerDay(c, spy, win)).perDay[D], 2);
    assert.ok(since > "2030-01-14T08:00:00.000Z", "the restarted Studio reads only from its saved point");
    // version 1 (code-result verdicts): ignored, a cold read replaces it
    fs.writeFileSync(file, JSON.stringify({ ...doc, version: 1, rows: { x: { day: D, ships: true } } }));
    _resetShipped();
    assert.equal((await shippedPerDay(c, fakeDaemon(() => [row("a")]).fn, win)).perDay[D], 1);
    // a read-only Studio writes nothing
    const ro = fs.mkdtempSync(path.join(os.tmpdir(), "shipped-ro-"));
    _resetShipped();
    await shippedPerDay({ daemonId: "core-0008", store: { dir: ro, writable: false } }, fakeDaemon(() => [row("a")]).fn, win);
    assert.deepEqual(fs.readdirSync(ro), []); fs.rmSync(ro, { recursive: true, force: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
