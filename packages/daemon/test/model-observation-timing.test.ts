// Measurement only: a slow model observation offers one record with its phase times, and a slow argument read one
// record with its time. Nothing is recorded below the threshold, and what the reads return is unchanged.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { CurrentModelReader } from "../src/domain/model-divergence/current-model-reader.js";
import { parseSqliteUtcMs } from "../src/domain/sqlite-time.js";
import { configureSyncSiteRecorder } from "../src/domain/sync-site-wrap.js";
import * as argumentsModule from "../src/domain/native-process-arguments.js";

const cleanup: Array<() => void> = [];
afterEach(() => { configureSyncSiteRecorder(undefined); vi.restoreAllMocks(); for (const fn of cleanup.splice(0).reverse()) fn(); });

function recorder() {
  const records: Array<Record<string, unknown>> = [];
  configureSyncSiteRecorder({ recordDiagnostic: (record: Record<string, unknown>) => { records.push(record); return true; } } as never);
  return records;
}

/** One running Claude seat whose record, pane and process all read, with each native read costing `cost` ms on a fake
 *  monotonic clock. */
function fixture(cost: { firstPane: number; census: number; secondPane: number }) {
  const db = createFullTestDb(); cleanup.push(() => db.close());
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "observation-timing-"))); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const rigs = new RigRepository(db), sessions = new SessionRegistry(db), identities = new SeatIdentityStore(db);
  const rig = rigs.createRig("studio");
  const node = rigs.addNode(rig.id, "editor", { runtime: "claude-code", model: "configured-model", cwd: dir });
  const session = sessions.registerSession(node.id, "editor@studio"); sessions.updateStatus(session.id, "running");
  sessions.updateBinding(node.id, { tmuxSession: "editor@studio", tmuxPane: "%1" });
  const tenure = sessions.currentOccupantTenure(node.id)!;
  const boot = parseSqliteUtcMs(tenure.bootAt), stamp = new Date(boot + 2_000).toISOString();
  const id = "11111111-1111-4111-8111-111111111111";
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ timestamp: stamp, type: "assistant", message: { role: "assistant", model: "response-model" } }) + "\n");
  identities.upsert({ nodeId: node.id, verdict: "verified", evidenceSource: "pane_process", reason: null,
    evidence: { registeredPane: "%1", observedPid: 10, observedCommand: "claude", matchedLayer: 1 }, sessionName: "editor@studio", observedAt: stamp });
  let mono = 1_000;
  const rows = [{ pid: 10, ppid: 1, command: "-sh", startedAt: new Date(boot).toISOString() },
    { pid: 20, ppid: 10, command: `claude --session-id ${id}`, startedAt: new Date(boot).toISOString() }];
  const census = new ProcessCensus({ list: async () => { mono += cost.census; return rows; }, now: () => boot + 5_000 });
  let paneReads = 0;
  const readAllPaneProcesses = vi.fn(async () => { mono += paneReads++ === 0 ? cost.firstPane : cost.secondPane; return new Map([["%1", { pid: 10 }]]); });
  const deps = { sessions, identities,
    context: { readSidecar: () => ({ ok: true, data: { session_id: id, session_name: "editor@studio", transcript_path: path, sampled_at: stamp, occupant_generation: tenure.generationUuid } }) } as never,
    codexRollout: () => path, piRunner: () => null as never, readAllPaneProcesses, census, now: () => boot + 60_000,
    native: { getPanePid: async () => 10, listProcesses: () => census.list(), readThreadIdByPid: async () => id } };
  const input = { nodeId: node.id, canonicalSessionName: "editor@studio", runtime: "claude-code", sessionStatus: "running" };
  return { deps, input, stamp, clock: () => mono, readAllPaneProcesses };
}

it("a slow observation offers one record with its phase times, counts and runtimes, and nothing that names the seat", async () => {
  const records = recorder();
  const f = fixture({ firstPane: 120, census: 60, secondPane: 90 });
  const reader = new CurrentModelReader({ ...f.deps, clock: f.clock });
  const result = await reader.observeInventory([f.input]);
  expect(result).toMatchObject([{ status: "observed", model: "response-model" }]);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ schema: "openrig.model-observation/v1", totalMs: 270, seats: 1, observed: 1,
    runtimes: { "claude-code": 1 }, batchPanes: true, firstPaneReadMs: 120, censusMs: 60, censusCalls: 1, secondPaneReadMs: 90,
    ompCensusMs: null });
  expect(records[0]!.prepareMs).toBe(180);
  const text = JSON.stringify(records[0]);
  for (const secret of ["editor@studio", "response-model", "claude --session-id", "%1"]) expect(text).not.toContain(secret);
  expect(Buffer.byteLength(text)).toBeLessThan(700);
});

// censusMs counts only the time a listing is in flight. A Codex observation reads its thread between two listings; that
// read isn't census time (5 ms + 500 ms + 5 ms is 10 ms of census, not 510).
it("a Codex thread read between two listings isn't counted as census time", async () => {
  const records = recorder();
  const db = createFullTestDb(); cleanup.push(() => db.close());
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "observation-timing-codex-"))); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const rigs = new RigRepository(db), sessions = new SessionRegistry(db), identities = new SeatIdentityStore(db);
  const rig = rigs.createRig("studio");
  const node = rigs.addNode(rig.id, "coder", { runtime: "codex", model: "configured-model", cwd: dir });
  const session = sessions.registerSession(node.id, "coder@studio"); sessions.updateStatus(session.id, "running");
  sessions.updateBinding(node.id, { tmuxSession: "coder@studio", tmuxPane: "%1" });
  const tenure = sessions.currentOccupantTenure(node.id)!;
  const boot = parseSqliteUtcMs(tenure.bootAt), stamp = new Date(boot + 2_000).toISOString();
  identities.upsert({ nodeId: node.id, verdict: "verified", evidenceSource: "pane_process", reason: null,
    evidence: { registeredPane: "%1", observedPid: 10, observedCommand: "codex", matchedLayer: 1 }, sessionName: "coder@studio", observedAt: stamp });
  let mono = 1_000;
  const rows = [{ pid: 10, ppid: 1, command: "-sh", startedAt: new Date(boot).toISOString() },
    { pid: 20, ppid: 10, command: "codex resume 11111111-1111-4111-8111-111111111111", startedAt: new Date(boot).toISOString() }];
  const listProcesses = vi.fn(async () => { mono += 5; return rows; });
  const readThreadIdByPid = vi.fn(async () => { mono += 500; return "11111111-1111-4111-8111-111111111111"; });
  const deps = { sessions, identities, context: { readSidecar: () => ({ ok: false, reason: "missing_sidecar" }) } as never,
    codexRollout: () => join(dir, "missing.jsonl"), piRunner: () => null as never, now: () => boot + 60_000,
    native: { getPanePid: async () => 10, listProcesses, readThreadIdByPid } };
  await new CurrentModelReader({ ...deps, clock: () => mono } as never).observeInventory([
    { nodeId: node.id, canonicalSessionName: "coder@studio", runtime: "codex", sessionStatus: "running" }], listProcesses as never);
  expect(readThreadIdByPid).toHaveBeenCalled();
  expect(listProcesses).toHaveBeenCalledTimes(2);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ censusCalls: 2, censusMs: 10 });
});

it("a runtime named like an object property (a community harness may be called constructor) is counted like any other", async () => {
  const records = recorder();
  const f = fixture({ firstPane: 120, census: 60, secondPane: 90 });
  const harness = { nodeId: "node-harness", canonicalSessionName: null, runtime: "constructor", sessionStatus: "stopped" };
  await new CurrentModelReader({ ...f.deps, clock: f.clock }).observeInventory([f.input, harness]);
  expect(records).toHaveLength(1);
  expect(records[0]!.runtimes).toEqual({ "claude-code": 1, constructor: 1 });
});

it("an observation under the threshold writes nothing", async () => {
  const records = recorder();
  const f = fixture({ firstPane: 100, census: 50, secondPane: 90 });
  await new CurrentModelReader({ ...f.deps, clock: f.clock }).observeInventory([f.input]);
  expect(records).toHaveLength(0);
});

it("the timing changes nothing the observation returns or reads", async () => {
  const records = recorder();
  const timed = fixture({ firstPane: 200, census: 200, secondPane: 200 });
  const plain = fixture({ firstPane: 200, census: 200, secondPane: 200 });
  const a = await new CurrentModelReader({ ...timed.deps, clock: timed.clock }).observeInventory([timed.input]);
  configureSyncSiteRecorder(undefined);
  const b = await new CurrentModelReader(plain.deps).observeInventory([plain.input]);
  // Each fixture has its own occupant (generation) and its own boot time, so its own record time: each is checked against
  // its own fixture, and everything else the two observations return is the same.
  const strip = (rows: typeof a) => rows.map(({ generation: _generation, observedAt: _observedAt, ...rest }) => rest);
  expect(strip(a)).toEqual(strip(b));
  expect(a[0]!.observedAt).toBe(timed.stamp);
  expect(b[0]!.observedAt).toBe(plain.stamp);
  expect(a[0]!.generation).toBeTruthy();
  expect(timed.readAllPaneProcesses).toHaveBeenCalledTimes(2);
  expect(plain.readAllPaneProcesses).toHaveBeenCalledTimes(2);
  expect(records).toHaveLength(1);
});

it("the argument-read outcome follows what came back: complete, partial or none by count, or the read's own failure", async () => {
  const records = recorder();
  let mono = 0;
  const clock = () => mono;
  const slow = (args: Map<number, string[]>, failure: "failed" | "timed_out" | null) => async () => { mono += 300; return { args, failure }; };
  const two = new Map([[1, ["codex"]], [2, ["codex"]]]), one = new Map([[1, ["codex"]]]);
  expect(await argumentsModule.timedArgumentRead(2, slow(two, null), clock)).toBe(two);
  await argumentsModule.timedArgumentRead(2, slow(one, null), clock);
  await argumentsModule.timedArgumentRead(2, slow(new Map(), null), clock);
  await argumentsModule.timedArgumentRead(2, slow(new Map(), "timed_out"), clock);
  expect(records.map(r => [r.outcome, r.requested, r.returned])).toEqual([["complete", 2, 2], ["partial", 2, 1], ["none", 2, 0], ["timed_out", 2, 0]]);
  await argumentsModule.timedArgumentRead(2, async () => { mono += 100; return { args: two, failure: null }; }, clock);
  expect(records).toHaveLength(4);
});
