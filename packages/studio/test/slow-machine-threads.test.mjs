// The slow-machine place (server/places/machines.mjs) and team recovery's read of it (server/places/recovery.mjs): a list answer that
// lands after Forget (read afresh), a part read after a whole one, and a read cut short of agents. Invented machines and seats only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMachines, AGENTS_MS, OFF_MS } from "../server/places/machines.mjs";
import { machineRead } from "../server/places/recovery.mjs";

const hosts = [{ id: "laptop", transport: "http", url: "http://laptop:7433", name: "laptop", status: "reachable" }];
const nodeOf = (seat) => [{ nodeId: `n-${seat}`, canonicalSessionName: seat, nodeKind: "agent", runtime: "claude-code", sessionStatus: "running", logicalId: `x.${seat.split("@")[0]}` }];
const savedFor = (file, id) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).machines?.[id] ?? null : null);

test("a host list that answers after Forget is never kept: the list is read afresh, and the agents read waiting on it neither goes on nor saves the machine back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "forget-")), file = join(dir, "machine-agents.json");
  let release = () => {}, listReads = 0, nodesRead = 0, forgot = false;
  const held = new Promise((r) => { release = r; });
  // The first list read began before Forget and still names the machine; Core's registry has dropped it by the time of any read after.
  const daemon = async (p) => {
    if (p === "/api/hosts") { listReads++; if (listReads === 1) { await held; return { status: 200, body: { hosts } }; } return { status: 200, body: { hosts: forgot ? [] : hosts } }; }
    if (p.startsWith("/api/rigs/nodes")) return { status: 404, body: null };
    if (p.startsWith("/api/ps?")) return { status: 200, body: [{ rigId: "r1", name: "team", rigName: "team" }] };
    if (p.includes("/nodes")) { nodesRead++; return { status: 200, body: nodeOf("lead@team") }; }
    return { status: 404, body: null };
  };
  const m = createMachines({ now: () => 1_000_000 }); m.useDataDir?.(dir);
  const reading = m.agents(daemon, "laptop");   // waits on the list
  await new Promise((r) => setTimeout(r, 10));
  forgot = true; m.drop("laptop");              // Forget, while the list is still out
  release(); const r = await reading;
  assert.notEqual(r.status, 200, `the read never goes on from the listing Forget made old: ${JSON.stringify(r.body)}`);
  assert.equal(nodesRead, 0, "its agents were never read on that listing");
  assert.equal(savedFor(file, "laptop"), null, "and never saved back");
  assert.equal(listReads, 2, "the old answer wasn't kept as the list: it was read afresh");
  assert.deepEqual((await m.machines(daemon)).machines, [], "the fresh read is the list");
});

test("a part read after a whole one is the answer now, but the whole one stays the last good agents a slow read shows", async () => {
  let rig2 = "ok", slow = false;
  const daemon = async (p) => {
    if (p === "/api/hosts") return { status: 200, body: { hosts } };
    if (slow && p.includes("host=laptop")) return { status: 502, body: { error: "remote_read_failed", hostId: "laptop", failureClass: "unreachable", detail: "remote read timed out after 5000ms" } };
    if (p.startsWith("/api/rigs/nodes")) return { status: 404, body: null };
    if (p.startsWith("/api/ps?")) return { status: 200, body: [{ rigId: "r1", name: "team", rigName: "team" }, { rigId: "r2", name: "lab", rigName: "lab" }] };
    if (p.startsWith("/api/rigs/r1/nodes")) return { status: 200, body: nodeOf("lead@team") };
    if (p.startsWith("/api/rigs/r2/nodes")) return rig2 === "ok" ? { status: 200, body: nodeOf("scout@lab") } : { status: 502, body: { error: "remote_read_failed", failureClass: "remote-error" } };
    return { status: 404, body: null };
  };
  let t = 1_000_000; const m = createMachines({ now: () => t });
  const whole = await m.agents(daemon, "laptop");
  assert.equal(whole.body.agents.length, 2);
  t += AGENTS_MS + 1; rig2 = "fails";   // one rig refuses (not a timeout): a part read
  const part = await m.agents(daemon, "laptop");
  assert.equal(part.body.agents.length, 1); assert.deepEqual(part.body.unreadRigs, ["lab"], "said as a part read");
  t += AGENTS_MS + 1; slow = true;      // then the machine is slow
  const later = await m.agents(daemon, "laptop");
  assert.equal(later.body.slow, true);
  assert.equal(later.body.agents.length, 2, `the last whole read's agents, never the part: ${JSON.stringify(later.body.agents.map((a) => a.seat))}`);
});

test("a read cut short of agents or rigs is unread for team recovery (no sure 0); a services-only cut is a whole agent count", () => {
  const m = { id: "laptop", name: "Laptop" };
  const read = (body) => machineRead(m, { status: 200, body: { agents: [], ...body } });
  assert.equal(read({ truncated: { agents: 6, rigs: 0, services: 0 } }).cut, true, "agents cut");
  assert.equal(read({ truncated: { agents: 0, rigs: 2, services: 0 } }).cut, true, "rigs cut");
  assert.equal(read({ unreadRigs: ["lab"] }).cut, true, "a rig that couldn't be read");
  assert.equal(read({ truncated: { agents: 0, rigs: 0, services: 3 } }).cut, false, "services only: every agent was seen");
  assert.equal(read({}).cut, false);
  const src = readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(!got\.machine \|\| got\.machine\.stale \|\| got\.cut\) \{ if \(excusable\(m\.id\)\) excused\.push\(m\.id\); else remoteUnread = true; \}/, "recovery makes a cut read unread (unless the machine is off or gone)");
});

test("a host list made old by Forget is read afresh for team recovery too: nothing from the old listing, and the fresh read decides", async () => {
  let release = () => {}, listReads = 0, forgot = false;
  const held = new Promise((r) => { release = r; });
  const daemon = async (p) => {
    if (p === "/api/hosts") { listReads++; if (listReads === 1) { await held; return { status: 200, body: { hosts } }; } return { status: 200, body: { hosts: forgot ? [] : hosts } }; }
    return { status: 404, body: null };
  };
  const m = createMachines({ now: () => 1_000_000 });
  const reading = m.machinesOf(daemon);   // team recovery's list read, out when Forget comes
  await new Promise((r) => setTimeout(r, 10));
  forgot = true; m.drop("laptop");
  release(); const list = await reading;
  assert.deepEqual(list.machines, [], "nothing from the old listing");
  assert.equal(listReads, 2, "read afresh");
  assert.equal(m.listFailed(list), false, "the fresh read is a whole one: a sure answer");
  const host = readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(host, /const listFailed = !Array\.isArray\(list\?\.machines\) \|\| machinesPlace\.listFailed\?\.\(list\) === true;/, "the recovery check it reaches");
});

test("a machine that stays slow but keeps listing its rigs is heard from: after a day it isn't 'not connected'; one that answers nothing is", async () => {
  const timedOut = { status: 502, body: { error: "remote_read_failed", hostId: "laptop", failureClass: "unreachable", detail: "remote read timed out after 5000ms" } };
  const run = async (/** @type {boolean} */ psAnswers) => {
    let t = Date.parse("2027-01-01T00:00:00Z"), slow = false;
    const daemon = async (/** @type {string} */ p) => {
      if (p === "/api/hosts") return { status: 200, body: { hosts } };
      if (p.startsWith("/api/rigs/nodes")) return slow ? timedOut : { status: 404, body: null };
      if (p.startsWith("/api/ps?")) return slow && !psAnswers ? timedOut : { status: 200, body: [{ rigId: "r1", name: "team", rigName: "team" }] };
      if (p.startsWith("/api/rigs/r1/nodes")) return slow ? timedOut : { status: 200, body: nodeOf("lead@team") };
      return { status: 404, body: null };
    };
    const m = createMachines({ now: () => t });
    assert.equal((await m.agents(daemon, "laptop")).body.agents.length, 1, "answered whole at first");
    slow = true; t += OFF_MS + 60_000;
    const r = await m.agents(daemon, "laptop");
    assert.equal(r.body.slow, true, "slow, a day later");
    return m.notConnected(daemon).has("laptop");
  };
  assert.equal(await run(true), false, "it listed its rigs just now (their reads timed out): heard from, so its silence still counts");
  assert.equal(await run(false), true, "its list of rigs timed out too: nothing answered, so after a day it's off");
});

test("a load read still out when the machine is linked again never lands on the machine linked since: the first high reading stays", async () => {
  const timedOut = { status: 502, body: { error: "remote_read_failed", hostId: "laptop", failureClass: "unreachable", detail: "remote read timed out after 5000ms" } };
  let loads = 0, releaseOld = () => {};
  const daemon = async (/** @type {string} */ p) => {
    if (p === "/api/hosts") return { status: 200, body: { hosts } };
    if (p.startsWith("/api/ps/resources")) {
      loads++;
      if (loads === 1) { await new Promise((r) => { releaseOld = r; }); return { status: 200, body: { loadPerCpu: [9], cpu: { busyPercent: 99 } } }; }
      return { status: 200, body: { loadPerCpu: [2], cpu: { busyPercent: 90 } } };
    }
    if (p.includes("host=laptop")) return timedOut;   // every agents read is slow
    return { status: 404, body: null };
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const m = createMachines({ now: () => 1_000_000 });
  assert.equal((await m.agents(daemon, "laptop")).body.slow, true); await settle();   // the old link's load read is out
  m.linked("laptop");                                                                 // another machine under the same id
  assert.equal((await m.agents(daemon, "laptop")).body.slow, true); await settle();
  assert.deepEqual((await m.agents(daemon, "laptop")).body.busy, { load: 2, cpu: 90 }, "the machine linked since, read on its own");
  releaseOld(); await settle();
  assert.deepEqual((await m.agents(daemon, "laptop")).body.busy, { load: 2, cpu: 90 }, "the old link's answer, landing late, never replaces it");
});

test("a busy machine is busy by the reading that's high: CPU 97% with a low load says its CPU, never 'load 0.4 per CPU'", async () => {
  const { LWORDS } = await import("../web/places/agents/locations.mjs");
  const { MWORDS } = await import("../web/places/agents/machines.mjs");
  const timedOut = { status: 502, body: { error: "remote_read_failed", hostId: "laptop", failureClass: "unreachable", detail: "remote read timed out after 5000ms" } };
  const daemon = async (/** @type {string} */ p) => {
    if (p === "/api/hosts") return { status: 200, body: { hosts } };
    if (p.startsWith("/api/ps/resources")) return { status: 200, body: { loadPerCpu: [0.4], cpu: { busyPercent: 97 } } };
    if (p.includes("host=laptop")) return timedOut;
    return { status: 404, body: null };
  };
  const m = createMachines({ now: () => 1_000_000 });
  await m.agents(daemon, "laptop"); await new Promise((r) => setTimeout(r, 20));
  const busy = (await m.agents(daemon, "laptop")).body.busy;
  assert.deepEqual(busy, { cpu: 97 }, "only the high reading is kept");
  assert.match(LWORDS.slowNote("Laptop", "09:00", busy), /It's busy: its CPU is 97% busy\.$/);
  assert.equal(MWORDS.busy(busy), " It's busy: its CPU is 97% busy.");
});
