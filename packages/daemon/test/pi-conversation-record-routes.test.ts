// #5224: every route that hands out a restore preview states a never-used Pi seat's conversation record.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { createRestoreCheckService } from "../src/routes/restore-check.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const LINE = "Conversation record: unused.";

function fixture(read?: () => never) {
  const db = createFullTestDb();
  cleanups.push(() => db.close());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-record-routes-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, "sessions");
  fs.mkdirSync(sessionsDir);
  let generation = "";
  const pi = { readRunnerSidecar: read ?? (() => ({ sessionsDir, entryPath: "runner.js", stateRoot: root, state: {
    ready: false, launchId: "launch-1", sessionFile: path.join(sessionsDir, "new.jsonl"), updatedAt: "t",
    final: { launchId: "launch-1", generation, origin: "fresh", outcome: "unused", signal: "SIGTERM", runnerPid: 2147483647, at: "t" },
  } })) };
  const setup = createTestApp(db, { adapters: { pi: pi as never },
    tmux: { ...mockTmuxAdapter(), hasSession: async () => false, probeSession: async () => ({ state: "absent" }) } as never });
  const rig = setup.rigRepo.createRig("record-rig");
  const node = setup.rigRepo.addNode(rig.id, "dev.pi", { runtime: "pi" });
  const session = setup.sessionRegistry.registerSession(node.id, "dev-pi@record-rig");
  setup.sessionRegistry.updateStatus(session.id, "running");
  generation = setup.sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
  db.prepare(`INSERT INTO activity_grants (grant_id, node_id, generation, token_sha256, issued_by, issued_at, run_id, session_id)
    VALUES ('grant-1', ?, ?, 'sha', 'runner-launch', '2026-12-30T00:00:00Z', 'launch-1', ?)`).run(node.id, generation, session.id);
  setup.snapshotCapture.captureSnapshot(rig.id, "manual");
  setup.sessionRegistry.updateStatus(session.id, "detached");
  return { ...setup, rig, adapters: { pi: pi as never } };
}

const send = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("the restore preview's callers", () => {
  it.each([
    ["GET /api/rigs/:id/status", (rigId: string) => [`/api/rigs/${rigId}/status`, undefined]],
    ["POST /api/rigs/:id/launch-plan", (rigId: string) => [`/api/rigs/${rigId}/launch-plan`, send({})]],
    ["POST /api/rigs/:id/up as a plan", (rigId: string) => [`/api/rigs/${rigId}/up`, send({ plan: true })]],
    ["POST /api/up as a plan", () => ["/api/up", send({ sourceRef: "record-rig", plan: true })]],
    ["GET /api/startup/:rigId", (rigId: string) => [`/api/startup/${rigId}`, undefined]],
  ] as const)("%s carries the record line", async (_name, request) => {
    const f = fixture();
    const [url, init] = request(f.rig.id);
    const response = await f.app.request(url, init);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain(LINE);
  });

  it("POST /api/startup/:rigId/:logicalId refuses a resume with the line in its message", async () => {
    const f = fixture();
    const view = await (await f.app.request(`/api/startup/${f.rig.id}`)).json() as { seats: Array<{ revision: string }> };
    const response = await f.app.request(`/api/startup/${f.rig.id}/dev.pi`, send({ action: "resume", revision: view.seats[0]!.revision }));
    const body = await response.json() as { code: string; message: string };
    expect(response.status, JSON.stringify(body)).toBe(409);
    expect(body.message).toContain(LINE);
  });

  it("says unknown, and still answers, when the sidecar can't be read", async () => {
    const f = fixture(() => { throw new Error("EIO"); });
    const response = await f.app.request(`/api/rigs/${f.rig.id}/launch-plan`, send({}));
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(text).toContain("Conversation record: unknown.");
  });
});

describe("rig restore-check as the daemon builds it", () => {
  it("states the record of the node's newest session row", () => {
    const f = fixture();
    const result = createRestoreCheckService(f.rigRepo, f.snapshotRepo, f.adapters).check({ noQueue: true, noHooks: true });
    const seat = result.checks.find((check) => check.check.endsWith(".readiness"));
    expect(seat?.evidence).toContain(LINE);
  });
});
