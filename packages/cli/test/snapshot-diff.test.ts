import { serve } from "@hono/node-server";
import { Command } from "commander";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "../../daemon/test/helpers/test-app.js";
import { PodRepository } from "../../daemon/src/domain/pod-repository.js";
import { DaemonClient } from "../src/client.js";
import { snapshotCommand } from "../src/commands/snapshot.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { allowFetchTarget } from "./fetch-guard.js";

const cleanup: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const db = createFullTestDb();
  cleanup.push(() => db.close());
  const setup = createTestApp(db);
  const requests: Array<{ method: string; path: string }> = [];
  const server = await new Promise<ReturnType<typeof serve>>(resolve => {
    const listener = serve({
      fetch: request => {
        requests.push({ method: request.method, path: new URL(request.url).pathname });
        return setup.app.fetch(request);
      },
      hostname: "127.0.0.1",
      port: 0,
    }, () => resolve(listener));
  });
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;
  allowFetchTarget(url);
  vi.stubEnv("OPENRIG_URL", url);
  vi.stubEnv("OPENRIG_HEADERS_FILE", undefined);
  const client = new DaemonClient(url, { fetchImpl: fetch, sessionName: "operator@fixture" });
  const lifecycleDeps = {
    readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port, db: "fixture", startedAt: "2026-10-21T00:00:00Z" }) : null,
    exists: (path: string) => path === STATE_FILE,
    isProcessAlive: () => true,
    fetch: async () => ({ ok: true }),
  } as LifecycleDeps;
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const previousExit = process.exitCode;
  cleanup.push(() => { process.exitCode = previousExit; });
  const run = async (...args: string[]) => {
    process.exitCode = undefined;
    stdout.mockClear();
    stderr.mockClear();
    const program = new Command().exitOverride();
    program.addCommand(snapshotCommand({ lifecycleDeps, clientFactory: () => client }));
    await program.parseAsync(["snapshot", "diff", ...args], { from: "user" });
    return {
      stdout: stdout.mock.calls.map(call => call.join(" ")).join("\n"),
      stderr: stderr.mock.calls.map(call => call.join(" ")).join("\n"),
      exitCode: process.exitCode,
    };
  };
  return { ...setup, db, requests, run };
}

it("compares only saved intended topology and masks saved settings over the actual snapshot HTTP route", async () => {
  const { db, rigRepo, snapshotCapture, requests, run } = await fixture();
  const rig = rigRepo.createRig("team");
  const lead = rigRepo.addNode(rig.id, "lead", { model: "private-model-before", cwd: "/private/worktree" });
  const outgoing = rigRepo.addNode(rig.id, "outgoing", {});
  rigRepo.addNode(rig.id, "historical", {});
  rigRepo.addEdge(rig.id, lead.id, outgoing.id, "reports-to");
  const address = rigRepo.addEdge(rig.id, lead.id, "hidden-before@private", "escalates_to");
  const before = snapshotCapture.captureSnapshot(rig.id, "manual", { intendedNodeIds: [lead.id, outgoing.id] });
  db.prepare("UPDATE nodes SET model = ? WHERE id = ?").run("private-model-after", lead.id);
  const incoming = rigRepo.addNode(rig.id, "incoming", {});
  rigRepo.addEdge(rig.id, lead.id, incoming.id, "reports-to");
  rigRepo.removeEdge(rig.id, address.id);
  rigRepo.addEdge(rig.id, lead.id, "hidden-after@private", "escalates_to");
  const after = snapshotCapture.captureSnapshot(rig.id, "manual", { intendedNodeIds: [lead.id, incoming.id] });

  const json = await run("team", before.id, after.id, "--json");
  expect(json.exitCode, json.stderr).toBeUndefined();
  expect(json.stdout).not.toMatch(/private-|historical|@private/);
  expect(JSON.parse(json.stdout)).toMatchObject({
    before: { id: before.id, rosterSource: "operator_explicit" },
    after: { id: after.id, rosterSource: "operator_explicit" },
    seats: {
      added: [{ id: incoming.id, logicalId: "incoming" }],
      removed: [{ id: outgoing.id, logicalId: "outgoing" }],
      changed: [{ id: lead.id, logicalId: "lead", fields: ["model"] }],
    },
    links: {
      added: [
        { source: lead.id, target: incoming.id, count: 1 },
        { source: lead.id, target: null, kind: "escalates_to", count: 1 },
      ],
      removed: [
        { source: lead.id, target: outgoing.id, count: 1 },
        { source: lead.id, target: null, kind: "escalates_to", count: 1 },
      ],
    },
  });
  const human = await run("team", before.id, after.id);
  expect(human.stdout).toContain(`~ Seat lead (${lead.id}): model`);
  expect(human.stdout).not.toMatch(/private-|historical|@private/);
  expect(requests.every(request => request.method === "GET")).toBe(true);
  expect(requests.filter(request => request.path.endsWith(`/snapshots/${before.id}`))).toHaveLength(2);
});

it("follows archived name history, keeps exact IDs scoped and supports legacy captures", async () => {
  const { rigRepo, snapshotRepo, snapshotCapture, run } = await fixture();
  const former = rigRepo.createRig("team");
  const oldSeat = rigRepo.addNode(former.id, "worker", {});
  const saved = snapshotCapture.captureSnapshot(former.id, "manual");
  const before = snapshotRepo.createSnapshot(former.id, "manual", {
    ...saved.data, topologyRoster: undefined, pods: undefined,
  });
  rigRepo.archiveRig(former.id);
  const current = rigRepo.createRig("team");
  const newSeat = rigRepo.addNode(current.id, "worker", {});
  const after = snapshotCapture.captureSnapshot(current.id, "manual");

  const json = await run("team", before.id, after.id, "--json");
  expect(json.exitCode, json.stderr).toBeUndefined();
  expect(JSON.parse(json.stdout)).toMatchObject({
    before: { rigId: former.id, rosterSource: null },
    after: { rigId: current.id },
    seats: { added: [{ id: newSeat.id }], removed: [{ id: oldSeat.id }], changed: [] },
    pods: null,
  });
  const otherRig = await run(current.id, before.id, after.id, "--json");
  expect(otherRig).toMatchObject({ exitCode: 1, stdout: "" });
  expect(otherRig.stderr).toContain("not found in the selected rig history");
  const same = await run("team", after.id, after.id);
  expect(same.stdout).toContain("No changes in compared fields.");
});

it("previews current-to-saved drift without writing even on a read-only SQLite connection", async () => {
  const { db, rigRepo, snapshotCapture, requests, run } = await fixture();
  const rig = rigRepo.createRig("team");
  const lead = rigRepo.addNode(rig.id, "lead", { model: "private-model-saved", cwd: "/private/saved" });
  const worker = rigRepo.addNode(rig.id, "worker", {});
  const excluded = rigRepo.addNode(rig.id, "excluded", {});
  rigRepo.addEdge(rig.id, lead.id, worker.id, "reports-to");
  rigRepo.addEdge(rig.id, lead.id, "private@remote", "escalates_to");
  const podRepo = new PodRepository(db);
  const savedPod = podRepo.createPod(rig.id, "saved-pod", "private label");
  const saved = snapshotCapture.captureSnapshot(rig.id, "manual", { intendedNodeIds: [lead.id, worker.id] });
  podRepo.deletePod(savedPod.id);
  const livePod = podRepo.createPod(rig.id, "live-pod", "private label");
  db.prepare("DELETE FROM nodes WHERE id = ?").run(worker.id);
  db.prepare("UPDATE nodes SET model = ?, cwd = ? WHERE id = ?").run("private-model-live", "/private/live", lead.id);
  const newWorker = rigRepo.addNode(rig.id, "worker", {});
  const extra = rigRepo.addNode(rig.id, "extra", {});
  db.pragma("query_only = ON");

  const preview = await run("team", saved.id, "--live", "--json");
  expect(preview.exitCode, preview.stderr).toBeUndefined();
  expect(preview.stdout).not.toMatch(/private/);
  expect(JSON.parse(preview.stdout)).toMatchObject({
    before: { id: null, rigId: rig.id },
    after: { id: saved.id, rigId: rig.id },
    seats: {
      added: [{ id: worker.id }],
      removed: expect.arrayContaining([{ id: newWorker.id, logicalId: "worker" }, { id: extra.id, logicalId: "extra" }]),
      changed: [{ id: lead.id, fields: ["model", "cwd"] }],
    },
    links: { added: [{ source: lead.id, target: worker.id, count: 1 }] },
    pods: {
      added: [{ id: savedPod.id, namespace: "saved-pod" }],
      removed: [{ id: livePod.id, namespace: "live-pod" }],
    },
    restoreImpact: {
      intended: expect.arrayContaining([{ nodeId: worker.id, logicalId: "worker", currentNodeId: newWorker.id }]),
      outsideRoster: expect.arrayContaining([{ id: extra.id, logicalId: "extra" }, { id: excluded.id, logicalId: "excluded" }]),
      uncertainties: expect.any(Array),
    },
  });
  const human = await run("team", saved.id, "--live");
  expect(human.exitCode, human.stderr).toBeUndefined();
  expect(human.stdout).toContain("outside saved restore roster");
  expect(human.stdout).toContain("Unknown: Launch and resume outcomes");
  expect(human.stdout).not.toMatch(/private/);
  expect(requests.every(request => request.method === "GET")).toBe(true);
  expect(requests.filter(request => request.path.endsWith("/live-diff"))).toHaveLength(2);
  expect(requests.some(request => request.path.endsWith(`/snapshots/${saved.id}`))).toBe(false);
});

it("rejects an archived predecessor's snapshot for the current rig with the same name", async () => {
  const { rigRepo, snapshotCapture, snapshotRepo, run } = await fixture();
  const former = rigRepo.createRig("team");
  rigRepo.addNode(former.id, "worker", {});
  const captured = snapshotCapture.captureSnapshot(former.id, "manual");
  const saved = snapshotRepo.createSnapshot(former.id, "manual", { ...captured.data, pods: undefined, topologyRoster: undefined });
  rigRepo.archiveRig(former.id);
  rigRepo.createRig("team");

  await expect(run("team", saved.id, "--live")).resolves.toMatchObject({
    exitCode: 1, stdout: "", stderr: expect.stringContaining("not found for this rig identity"),
  });
  const exact = await run(former.id, saved.id, "--live");
  expect(exact.exitCode, exact.stderr).toBeUndefined();
  expect(exact.stdout).toContain("Pod comparison unavailable");
});
