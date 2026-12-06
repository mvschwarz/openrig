import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { diagnoseRuntimePosture, observeClaudePermission, renderPermissionDriftSummary } from "../src/domain/permission-drift.js";

describe("AppliedLaunchObservationStore", () => {
  let db: DatabaseType;
  let registry: SessionRegistry;
  let store: AppliedLaunchObservationStore;

  beforeEach(() => {
    db = createFullTestDb();
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", "r1");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)")
      .run("node-1", "rig-1", "dev.impl", "worker", "claude-code", "/tmp/project");
    registry = new SessionRegistry(db);
    store = new AppliedLaunchObservationStore(db);
  });

  afterEach(() => db.close());

  it("records against an explicitly captured generation without mutating the append-only tenure row", () => {
    registry.registerSession("node-1", "dev-impl@r1");
    const tenure = registry.currentOccupantTenure("node-1")!;
    expect(store.recordGeneration(tenure.generationUuid, observeClaudePermission("--permission-mode acceptEdits"))).toBe(true);
    expect(store.readCurrent("node-1")).toMatchObject({
      generationUuid: tenure.generationUuid,
      runtime: "claude-code",
      axis: "permission",
      state: "observed",
      value: "acceptEdits",
    });
    expect(registry.currentOccupantTenure("node-1")).toEqual(tenure);
  });

  it("persists the latest status line decision across a reopened DB and replaces it on relaunch", async () => {
    registry.registerSession("node-1", "dev-impl@r1");
    const generation = registry.currentOccupantTenure("node-1")!.generationUuid;
    const permission = observeClaudePermission("--permission-mode acceptEdits");
    const decision = { decision: "kept_custom", layer: "user", collectorAdded: false } as const;
    expect(store.recordGeneration(generation, { ...permission, statusLineDecision: decision })).toBe(true);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "launch-decision-"));
    try {
      const file = path.join(root, "restarted.sqlite");
      await db.backup(file);
      const reopened = new Database(file);
      try {
        const restored = new AppliedLaunchObservationStore(reopened);
        expect(restored.readCurrent("node-1")?.statusLineDecision).toEqual(decision);
        expect(restored.readCurrentObservations().get("node-1")?.statusLineDecision).toEqual(decision);
        expect(restored.recordGeneration(generation, { ...permission, statusLineDecision: { ...decision, layer: "local" } })).toBe(true);
        expect(restored.readCurrent("node-1")?.statusLineDecision?.layer).toBe("local");
        expect(reopened.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations").get()).toEqual({ n: 1 });
        expect(restored.recordGeneration(generation, permission)).toBe(true);
        expect(restored.readCurrent("node-1")).not.toHaveProperty("statusLineDecision");
        expect(reopened.prepare("SELECT status_line_decision_json FROM applied_launch_observations").get()).toEqual({ status_line_decision_json: null });
      } finally { reopened.close(); }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    registry.mintOccupantTenure("node-1", "fresh");
    expect(store.readCurrent("node-1")).toBeNull();
  });

  it("never inherits a predecessor observation after a new occupant generation is minted", () => {
    registry.registerSession("node-1", "dev-impl@r1");
    const first = registry.currentOccupantTenure("node-1")!;
    expect(store.recordGeneration(first.generationUuid, observeClaudePermission("--permission-mode acceptEdits"))).toBe(true);

    registry.mintOccupantTenure("node-1", "handover");
    expect(registry.currentOccupantTenure("node-1")!.generationUuid).not.toBe(first.generationUuid);
    expect(store.readCurrent("node-1")).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations").get()).toEqual({ n: 1 });
  });

  it("preserves an inconclusive Codex policy reason through storage and rendered status", () => {
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = 'node-1'").run();
    registry.registerSession("node-1", "dev-impl@r1");
    const generation = registry.currentOccupantTenure("node-1")!.generationUuid;
    const reason = "policy not verified: native read timed out";
    expect(store.recordGeneration(generation, { runtime: "codex", axis: "sandbox", state: "observed",
      value: "permissions:openrig-seat", reason })).toBe(true);
    const applied = store.readCurrent("node-1");
    expect(applied?.reason).toBe(reason);
    const diagnostic = diagnoseRuntimePosture({ runtime: "codex", cwd: "/work", applied,
      fs: { readFile: () => "", cwdReadable: () => true, commandAvailable: () => true, claudePermissionModes: () => null } });
    expect(diagnostic.enforcement).toMatchObject({ state: "unknown", reason });
    expect(renderPermissionDriftSummary(diagnostic)).toContain(reason);
    registry.mintOccupantTenure("node-1", "handover");
    expect(store.readCurrent("node-1")).toBeNull();
  });

  it("never rebinds a delayed launch write onto a successor generation", () => {
    registry.registerSession("node-1", "dev-impl@r1");
    const launchedGeneration = registry.currentOccupantTenure("node-1")!.generationUuid;
    registry.mintOccupantTenure("node-1", "handover");
    const successorGeneration = registry.currentOccupantTenure("node-1")!.generationUuid;

    expect(store.recordGeneration(launchedGeneration, observeClaudePermission("--permission-mode acceptEdits"))).toBe(true);
    expect(store.readCurrent("node-1")).toBeNull();
    expect(db.prepare("SELECT generation_uuid FROM applied_launch_observations").get()).toEqual({
      generation_uuid: launchedGeneration,
    });
    expect(launchedGeneration).not.toBe(successorGeneration);
  });

  it("irreversibly invalidates only the physically replaced generation", () => {
    registry.registerSession("node-1", "dev-impl@r1");
    const generation = registry.currentOccupantTenure("node-1")!.generationUuid;
    store.recordGeneration(generation, observeClaudePermission("--permission-mode acceptEdits"));
    expect(store.invalidateGeneration(generation)).toBe(true);
    expect(store.readCurrent("node-1")).toBeNull();
    expect(store.recordGeneration(generation, observeClaudePermission("--permission-mode acceptEdits"))).toBe(false);
    expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observation_invalidations WHERE generation_uuid = ?").get(generation)).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations WHERE generation_uuid = ?").get(generation)).toEqual({ n: 0 });
  });

  it("keeps adopted/discovered/unlaunched occupants unknown until a successful launch records an effect", () => {
    registry.registerClaimedSession("node-1", "dev-impl@r1", "adopt");
    expect(store.readCurrent("node-1")).toBeNull();
  });

  it("degrades missing migration/read/write failures to unknown without throwing", () => {
    const bare = new Database(":memory:");
    try {
      const missing = new AppliedLaunchObservationStore(bare);
      expect(missing.recordGeneration("missing-generation", observeClaudePermission("--permission-mode acceptEdits"))).toBe(false);
      expect(missing.invalidateGeneration("missing-generation")).toBe(false);
      expect(missing.readCurrent("node-1")).toBeNull();
    } finally {
      bare.close();
    }
  });
});
