import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { EventBus } from "../src/domain/event-bus.js";
import { unclaimedReminderRecipient } from "../src/domain/parked-owner-escalation.js";
import * as queueOwner from "../src/domain/queue-owner.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { isTerminalSeat } from "../src/domain/terminal-seat.js";

describe("isTerminalSeat — active rig precedence over archived same-name rigs", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let sessions: SessionRegistry;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    rigs = new RigRepository(db);
    sessions = new SessionRegistry(db);
    vi.spyOn(queueOwner, "readReceivingAgentSetting").mockReturnValue({ session: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it.each([
    ["terminal", "claude-code", false],
    ["claude-code", "terminal", true],
  ] as const)(
    "composed lookup: archived %s does not shadow recreated active %s",
    (archivedRuntime, activeRuntime, expected) => {
      const oldRig = rigs.createRig("acme");
      rigs.addNode(oldRig.id, "dev.shell", { runtime: archivedRuntime });
      rigs.archiveRig(oldRig.id);

      const liveRig = rigs.createRig("acme");
      rigs.addNode(liveRig.id, "dev.shell", { runtime: activeRuntime });

      expect(isTerminalSeat(db, "dev-shell@acme")).toBe(expected);
    },
  );

  it.each([
    ["terminal", "claude-code", false],
    ["claude-code", "terminal", true],
  ] as const)(
    "archived session row (%s) does not shadow recreated active %s node without a session row",
    (archivedRuntime, activeRuntime, expected) => {
      const oldRig = rigs.createRig("acme");
      const oldNode = rigs.addNode(oldRig.id, "dev.shell", { runtime: archivedRuntime });
      const oldSession = sessions.registerSession(oldNode.id, "dev-shell@acme");
      sessions.updateStatus(oldSession.id, "exited");
      rigs.archiveRig(oldRig.id);

      const liveRig = rigs.createRig("acme");
      rigs.addNode(liveRig.id, "dev.shell", { runtime: activeRuntime });

      expect(isTerminalSeat(db, "dev-shell@acme")).toBe(expected);
    },
  );

  it("active session wins even when an archived session has a lexicographically higher id", () => {
    const oldRig = rigs.createRig("acme");
    const oldNode = rigs.addNode(oldRig.id, "dev.shell", { runtime: "terminal" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'exited')")
      .run("zz-archived-terminal", oldNode.id, "dev-shell@acme");
    rigs.archiveRig(oldRig.id);

    const liveRig = rigs.createRig("acme");
    const liveNode = rigs.addNode(liveRig.id, "dev.shell", { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')")
      .run("aa-active-agent", liveNode.id, "dev-shell@acme");

    expect(isTerminalSeat(db, "dev-shell@acme")).toBe(false);
  });

  it("active node with null runtime still shadows an archived terminal seat", () => {
    const oldRig = rigs.createRig("acme");
    rigs.addNode(oldRig.id, "dev.shell", { runtime: "terminal" });
    rigs.archiveRig(oldRig.id);

    const liveRig = rigs.createRig("acme");
    rigs.addNode(liveRig.id, "dev.shell", {});

    expect(isTerminalSeat(db, "dev-shell@acme")).toBe(false);
  });

  it("archived-only rigs answer deterministically from the newest archived generation, including equal created_at ties", () => {
    const first = rigs.createRig("retired");
    rigs.addNode(first.id, "dev.shell", { runtime: "claude-code" });
    rigs.archiveRig(first.id);

    const second = rigs.createRig("retired");
    rigs.addNode(second.id, "dev.shell", { runtime: "terminal" });
    rigs.archiveRig(second.id);

    db.prepare("UPDATE rigs SET created_at = '2026-01-01 00:00:00' WHERE id IN (?, ?)").run(first.id, second.id);
    expect(isTerminalSeat(db, "dev-shell@retired")).toBe(true);

    const third = rigs.createRig("retired");
    rigs.addNode(third.id, "dev.shell", { runtime: "claude-code" });
    rigs.archiveRig(third.id);
    db.prepare("UPDATE rigs SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(third.id);

    expect(isTerminalSeat(db, "dev-shell@retired")).toBe(false);
  });

  it("archived exact lookup follows newest session id even when an older archived rig was restored without unarchiving", () => {
    const olderRig = rigs.createRig("restored");
    const olderNode = rigs.addNode(olderRig.id, "dev.shell", { runtime: "claude-code" });
    rigs.archiveRig(olderRig.id);

    const newerRig = rigs.createRig("restored");
    const newerNode = rigs.addNode(newerRig.id, "dev.shell", { runtime: "terminal" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'exited')")
      .run("01ARZ3NDEKTSV4RRFFQ69G5FAA", newerNode.id, "dev-shell@restored");
    rigs.archiveRig(newerRig.id);

    db.prepare("UPDATE rigs SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(olderRig.id);
    db.prepare("UPDATE rigs SET created_at = '2026-01-02 00:00:00' WHERE id = ?").run(newerRig.id);

    // Older archived rig restored by ID without unarchiving registers a newer ULID session row.
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')")
      .run("01ARZ3NDEKTSV4RRFFQ69G5FZZ", olderNode.id, "dev-shell@restored");

    expect(isTerminalSeat(db, "dev-shell@restored")).toBe(false);
  });

  it("active composed lookup does not override exact history belonging to a different logical seat with the same flattened name", () => {
    const oldRig = rigs.createRig("acme");
    const oldNode = rigs.addNode(oldRig.id, "a-b.c", { runtime: "terminal" });
    const oldSession = sessions.registerSession(oldNode.id, "a-b-c@acme");
    sessions.updateStatus(oldSession.id, "exited");
    rigs.archiveRig(oldRig.id);

    const liveRig = rigs.createRig("acme");
    rigs.addNode(liveRig.id, "a.b-c", { runtime: "claude-code" });

    expect(isTerminalSeat(db, "a-b-c@acme")).toBe(true);
  });

  it.each([
    ["terminal", "claude-code"],
    ["claude-code", "terminal"],
  ] as const)(
    "active composed collision with no session history (%s then %s) returns false rather than guessing by recency",
    (firstRuntime, secondRuntime) => {
      const liveRig = rigs.createRig("acme");
      rigs.addNode(liveRig.id, "a-b.c", { runtime: firstRuntime });
      rigs.addNode(liveRig.id, "a.b-c", { runtime: secondRuntime });

      expect(isTerminalSeat(db, "a-b-c@acme")).toBe(false);
    },
  );

  it.each([
    ["terminal", "claude-code"],
    ["claude-code", "terminal"],
  ] as const)(
    "archived-only same-rig composed collision with no session history (%s then %s) returns false",
    (firstRuntime, secondRuntime) => {
      const oldRig = rigs.createRig("acme");
      rigs.addNode(oldRig.id, "a-b.c", { runtime: firstRuntime });
      rigs.addNode(oldRig.id, "a.b-c", { runtime: secondRuntime });
      rigs.archiveRig(oldRig.id);

      expect(isTerminalSeat(db, "a-b-c@acme")).toBe(false);
    },
  );

  it.each([
    ["terminal", "claude-code"],
    ["claude-code", "terminal"],
  ] as const)(
    "archived-only cross-generation composed collision between different seats with no session history (%s then %s) returns false",
    (firstRuntime, secondRuntime) => {
      const firstRig = rigs.createRig("acme");
      rigs.addNode(firstRig.id, "a-b.c", { runtime: firstRuntime });
      rigs.archiveRig(firstRig.id);

      const secondRig = rigs.createRig("acme");
      rigs.addNode(secondRig.id, "a.b-c", { runtime: secondRuntime });
      rigs.archiveRig(secondRig.id);

      expect(isTerminalSeat(db, "a-b-c@acme")).toBe(false);
    },
  );

  it.each([
    ["team@west", "terminal", "claude-code", false],
    ["team@west", "claude-code", "terminal", true],
    ["team@", "terminal", "claude-code", false],
    ["team@", "claude-code", "terminal", true],
  ] as const)(
    "handles rig name %s containing '@' in composed active precedence (%s -> %s)",
    (rigName, archivedRuntime, activeRuntime, expected) => {
      const sessionName = `dev-shell@${rigName}`;
      const oldRig = rigs.createRig(rigName);
      const oldNode = rigs.addNode(oldRig.id, "dev.shell", { runtime: archivedRuntime });
      const oldSession = sessions.registerSession(oldNode.id, sessionName);
      sessions.updateStatus(oldSession.id, "exited");
      rigs.archiveRig(oldRig.id);

      const liveRig = rigs.createRig(rigName);
      rigs.addNode(liveRig.id, "dev.shell", { runtime: activeRuntime });

      expect(isTerminalSeat(db, sessionName)).toBe(expected);
    },
  );

  it("resolves noncanonical exact session names without '@' (active precedence and archived fallback)", () => {
    const oldRig = rigs.createRig("phys");
    const oldNode = rigs.addNode(oldRig.id, "dev.shell", { runtime: "terminal" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'exited')")
      .run("zz-archived-phys", oldNode.id, "custom-phys-seat");
    rigs.archiveRig(oldRig.id);

    expect(isTerminalSeat(db, "custom-phys-seat")).toBe(true);

    const liveRig = rigs.createRig("phys");
    const liveNode = rigs.addNode(liveRig.id, "dev.shell", { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')")
      .run("aa-active-phys", liveNode.id, "custom-phys-seat");

    expect(isTerminalSeat(db, "custom-phys-seat")).toBe(false);
  });

  it("when an active rig exists without a retired seat, composed lookup returns false while exact historical session still resolves", () => {
    const oldRig = rigs.createRig("acme");
    rigs.addNode(oldRig.id, "dev.unbound-legacy", { runtime: "terminal" });
    const oldWithSession = rigs.addNode(oldRig.id, "dev.session-legacy", { runtime: "terminal" });
    const s = sessions.registerSession(oldWithSession.id, "dev-session-legacy@acme");
    sessions.updateStatus(s.id, "exited");
    rigs.archiveRig(oldRig.id);

    const liveRig = rigs.createRig("acme");
    rigs.addNode(liveRig.id, "dev.builder", { runtime: "claude-code" });

    expect(isTerminalSeat(db, "dev-unbound-legacy@acme")).toBe(false);
    expect(isTerminalSeat(db, "dev-session-legacy@acme")).toBe(true);
  });

  it("noteLeavesOwnerUnwoken follows the recreated active rig rather than an archived same-name rig", async () => {
    const oldRig = rigs.createRig("acme");
    const oldWorker = rigs.addNode(oldRig.id, "dev.worker", { runtime: "terminal" });
    const oldSession = sessions.registerSession(oldWorker.id, "dev-worker@acme");
    sessions.updateStatus(oldSession.id, "exited");
    rigs.archiveRig(oldRig.id);

    const liveRig = rigs.createRig("acme");
    rigs.addNode(liveRig.id, "dev.worker", { runtime: "claude-code" });
    const livePeer = rigs.addNode(liveRig.id, "dev.peer", { runtime: "claude-code" });
    sessions.registerSession(livePeer.id, "dev-peer@acme");

    const queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
    });
    const row = await queue.create({
      sourceSession: "dev-peer@acme",
      destinationSession: "dev-worker@acme",
      body: "follow up",
      nudge: false,
    });

    expect(queue.noteLeavesOwnerUnwoken(row.qitemId, "dev-peer@acme")).toBe("dev-worker@acme");

    // Reverse: active seat switched to terminal should suppress the agent-seat unwoken hint.
    db.prepare("UPDATE nodes SET runtime = 'terminal' WHERE rig_id = ? AND logical_id = 'dev.worker'").run(liveRig.id);
    expect(queue.noteLeavesOwnerUnwoken(row.qitemId, "dev-peer@acme")).toBeNull();
  });

  it("unclaimedReminderRecipient reaches an active creator even when an archived same-name rig had a terminal seat", () => {
    const oldRig = rigs.createRig("acme");
    const oldAsker = rigs.addNode(oldRig.id, "dev.asker", { runtime: "terminal" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'exited')")
      .run("zz-archived-asker", oldAsker.id, "dev-asker@acme");
    rigs.archiveRig(oldRig.id);

    const liveRig = rigs.createRig("acme");
    const liveAsker = rigs.addNode(liveRig.id, "dev.asker", { runtime: "claude-code" });
    const liveWriter = rigs.addNode(liveRig.id, "dev.writer", { runtime: "claude-code" });
    const liveLead = rigs.addNode(liveRig.id, "dev.lead", { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')")
      .run("aa-live-asker", liveAsker.id, "dev-asker@acme");
    sessions.updateBinding(liveAsker.id, { tmuxSession: "dev-asker@acme" });
    sessions.registerSession(liveWriter.id, "dev-writer@acme");
    sessions.updateBinding(liveWriter.id, { tmuxSession: "dev-writer@acme" });
    sessions.registerSession(liveLead.id, "dev-lead@acme");
    sessions.updateBinding(liveLead.id, { tmuxSession: "dev-lead@acme" });
    rigs.addEdge(liveRig.id, liveLead.id, liveWriter.id, "delegates_to");

    const queue = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
    });

    expect(unclaimedReminderRecipient(db, queue, "dev-writer@acme", { qitemId: "qitem-terminal-seat-creator", sourceSession: "dev-asker@acme" })).toBe("dev-asker@acme");
  });

  it("works on minimal schemas without rigs.archived_at or rigs.created_at", () => {
    const minimal = new Database(":memory:");
    try {
      minimal.exec(`
        CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT NOT NULL, logical_id TEXT NOT NULL, runtime TEXT);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT NOT NULL, session_name TEXT NOT NULL);
        INSERT INTO rigs VALUES ('r1', 'mini');
        INSERT INTO nodes VALUES ('n1', 'r1', 'dev.shell', 'terminal');
        INSERT INTO nodes VALUES ('n2', 'r1', 'dev.agent', 'claude-code');
        INSERT INTO nodes VALUES ('n3', 'r1', 'a-b.c', 'terminal');
        INSERT INTO nodes VALUES ('n4', 'r1', 'a.b-c', 'claude-code');
        INSERT INTO nodes VALUES ('n5', 'r1', 'x-y.z', 'claude-code');
        INSERT INTO nodes VALUES ('n6', 'r1', 'x.y-z', 'terminal');
      `);
      expect(isTerminalSeat(minimal, "dev-shell@mini")).toBe(true);
      expect(isTerminalSeat(minimal, "dev-agent@mini")).toBe(false);
      expect(isTerminalSeat(minimal, "a-b-c@mini")).toBe(false);
      expect(isTerminalSeat(minimal, "x-y-z@mini")).toBe(false);
    } finally {
      minimal.close();
    }
  });
});
