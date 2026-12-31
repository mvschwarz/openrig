// A node's startupError is its current session's own startup failure, when that failure is the node's newest startup event, so a
// reader such as Studio's Work never shows an earlier start's error as the current one's. latestError keeps its meaning: the node's
// newest recorded startup error, whichever session wrote it. The real inventory, event bus and session registry over a migrated
// database; the rig and its errors are invented.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("a node's startupError belongs to its current session", () => {
  let db: Database.Database;
  let eventBus: EventBus;
  let sessions: SessionRegistry;
  let rigId: string;
  let nodeId: string;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    eventBus = new EventBus(db);
    sessions = new SessionRegistry(db);
    const rigs = new RigRepository(db);
    const rig = rigs.createRig("team");
    rigId = rig.id;
    nodeId = rigs.addNode(rig.id, "worker", { runtime: "claude-code" }).id;
  });
  afterEach(() => { db.close(); });

  const entry = () => getNodeInventory(db, rigId).find((n) => n.logicalId === "worker")!;
  function session(status: string) {
    const registered = sessions.registerSession(nodeId, "worker@team");
    sessions.updateStatus(registered.id, "running");
    sessions.updateStartupStatus(registered.id, status);
    return registered.id;
  }
  const fail = (sessionId: string, error: string, stage = "readiness_check") =>
    eventBus.emit({ type: "node.startup_failed", rigId, nodeId, sessionId, error, stage } as never);

  it("names the current session's own failure, for a start that ended needing attention or plainly failed", () => {
    const first = session("attention_required");
    fail(first, "Startup requires attention: waiting for workspace trust approval");
    expect(entry()).toMatchObject({ startupError: "Startup requires attention: waiting for workspace trust approval", latestErrorStage: "readiness_check" });

    sessions.updateStatus(first, "exited");
    const second = session("failed");
    fail(second, "Readiness timeout after 30s");
    expect(entry()).toMatchObject({ startupError: "Readiness timeout after 30s", latestError: "Readiness timeout after 30s" });
  });

  it("is null when the current session needs attention without a failure of its own, while latestError still names the earlier one", () => {
    const first = session("attention_required");
    fail(first, "an earlier start's error");
    sessions.updateStatus(first, "exited");
    // As a restore records a seat it left needing attention, with no startup-failure event for this session.
    session("attention_required");

    expect(entry()).toMatchObject({ startupError: null, latestError: "an earlier start's error", latestErrorStage: null });
  });

  it("is null for a ready seat", () => {
    const ready = session("ready");
    fail(ready, "a failure the seat recovered from");
    sessions.updateStartupStatus(ready, "ready");
    expect(entry()).toMatchObject({ startupError: null, latestError: null });
  });
});
