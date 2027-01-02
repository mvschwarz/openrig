// A rig brought up again under the same name archives the stopped one, and both rows keep the name.
// Lookups by rig name must answer for the active rig, not the archived one: rig ask, the queue's
// target_repo check, the workflow role and member probes, rig whoami --session, and the restore
// hint rig down prints. An archived rig still answers when it is the only one with that name.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { migrate } from "../src/db/migrate.js";
import { workspacePrimitiveSchema } from "../src/db/migrations/038_workspace_primitive.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { listRigsByName, RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { AskService } from "../src/domain/ask-service.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { WhoamiService } from "../src/domain/whoami-service.js";
import { isTerminalSeat } from "../src/domain/terminal-seat.js";
import { resolveSeatRef } from "../src/routes/context-check.js";
import { queueRoutes } from "../src/routes/queue.js";
import {
  resolveWorkflowRigId,
  rigDeclaresRole,
  rigMemberExists,
  roleResolutionContext,
  tryResolveRoleByCapability,
} from "../src/domain/workflow-role-context.js";

const RIG = "acme";

describe("archived rig sharing a name with the active rig", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let podRepo: PodRepository;
  let sessionSeq = 0;

  function seat(rigId: string, member: string, status: string, role = "builder"): void {
    const pod = podRepo.getPodByNamespace(rigId, "dev") ?? podRepo.createPod(rigId, "dev", "dev");
    const node = rigRepo.addNode(rigId, `dev.${member}`, {
      role,
      runtime: "claude-code",
      cwd: "/tmp",
      podId: pod.id,
      agentRef: "local:agents/x",
      profile: "default",
    });
    sessionSeq += 1;
    db.prepare(`INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, ?)`)
      .run(`s-${sessionSeq}`, node.id, `dev-${member}@${RIG}`, status);
  }

  let archivedId: string;
  let activeId: string;

  beforeEach(() => {
    db = createFullTestDb();
    migrate(db, [workspacePrimitiveSchema, queueTargetRepoSchema]);
    rigRepo = new RigRepository(db);
    podRepo = new PodRepository(db);
    // The earlier generation: one member, one repo; stopped, then archived by the relaunch.
    archivedId = rigRepo.createRig(RIG).id;
    seat(archivedId, "builder1", "exited");
    rigRepo.setRigWorkspace(archivedId, { workspaceRoot: "/w", repos: [{ name: "alpha", path: "/w/a", kind: "project" }] });
    rigRepo.archiveRig(archivedId);
    // The relaunched rig: a second member and a second repo.
    activeId = rigRepo.createRig(RIG).id;
    seat(activeId, "builder1", "running");
    seat(activeId, "builder2", "running");
    rigRepo.setRigWorkspace(activeId, {
      workspaceRoot: "/w",
      repos: [{ name: "alpha", path: "/w/a", kind: "project" }, { name: "beta", path: "/w/b", kind: "project" }],
    });
  });
  afterEach(() => db.close());

  it("rig ask answers for the active rig instead of calling the name ambiguous", async () => {
    const searchChat = vi.fn(() => []);
    const ask = new AskService({
      psProjectionService: { getEntries: () => [] },
      rigRepo,
      historyQuery: {
        search: vi.fn(async () => ({ backend: "rg" as const, excerpts: [], insufficient: true })),
        searchChat,
        searchSeat: vi.fn(),
        searchSession: vi.fn(),
      },
      transcriptsEnabled: true,
    });

    const result = await ask.ask(RIG, "what changed in the build");

    expect(result.guidance ?? "").not.toContain("ambiguous");
    expect(searchChat).toHaveBeenCalledWith(activeId, "what changed in the build");
  });

  it("queue create checks target_repo against the active rig's workspace", async () => {
    const bus = new EventBus(db);
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    const app = new Hono();
    app.use("*", async (c, next) => {
      const set = c.set.bind(c) as (k: string, v: unknown) => void;
      set("eventBus", bus);
      set("queueRepo", queueRepo);
      set("rigRepo", rigRepo);
      await next();
    });
    app.route("/api/queue", queueRoutes());

    const res = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": `dev-builder1@${RIG}` },
      body: JSON.stringify({
        sourceSession: `dev-builder1@${RIG}`,
        destinationSession: `dev-builder2@${RIG}`,
        body: "x",
        targetRepo: "beta",
        nudge: false,
      }),
    });

    expect(res.status).toBe(201);
  });

  it("workflow probes see the active rig's members and live seats", () => {
    expect(rigMemberExists(db, RIG, `dev-builder2@${RIG}`)).toBe(true);
    expect(tryResolveRoleByCapability(roleResolutionContext(db, RIG), "builder")).toBe(`dev-builder1@${RIG}`);
  });

  it("rigDeclaresRole checks the active rig rather than an archived same-name rig with or without boundPod", () => {
    seat(archivedId, "qa1", "exited", "qa");

    expect(rigDeclaresRole(db, RIG, "qa")).toBe(false);
    expect(rigDeclaresRole(db, RIG, "qa", "dev")).toBe(false);
    expect(rigDeclaresRole(db, RIG, "builder")).toBe(true);
    expect(rigDeclaresRole(db, RIG, "builder", "dev")).toBe(true);
    expect(rigDeclaresRole(db, RIG, "builder", "other")).toBe(false);
  });

  function whoami(): WhoamiService {
    return new WhoamiService({
      db,
      rigRepo,
      sessionRegistry: new SessionRegistry(db),
      transcriptStore: new TranscriptStore({ transcriptsRoot: "/tmp/transcripts", enabled: true }),
    });
  }

  it("rig whoami --session resolves to the active rig instead of calling the session ambiguous", () => {
    const result = whoami().resolve({ sessionName: `dev-builder1@${RIG}`, compact: true });

    expect(result?.identity.rigId).toBe(activeId);
  });

  it("rig whoami --session resolves a session only the archived rig has to the archived rig", () => {
    seat(archivedId, "builder3", "exited");

    const result = whoami().resolve({ sessionName: `dev-builder3@${RIG}`, compact: true });

    expect(result?.identity.rigId).toBe(archivedId);
  });

  it("rig whoami --session stays ambiguous while the archived rig's session is still running", () => {
    db.prepare("UPDATE sessions SET status = 'running' WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(archivedId);

    expect(() => whoami().resolve({ sessionName: `dev-builder1@${RIG}`, compact: true })).toThrow(/ambiguous/i);
  });

  it("rig down offers rig up <name> as the restore when only an archived rig shares the name", async () => {
    const { app } = createTestApp(db);

    const res = await app.request("/api/down", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rigId: activeId }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rigName).toBe(RIG);
    expect(body.isUniqueName).toBe(true);
  });

  it("an archived rig still answers when no active rig has the name", () => {
    seat(archivedId, "qa1", "exited", "qa");
    db.prepare("DELETE FROM sessions WHERE node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(activeId);
    rigRepo.deleteRig(activeId);

    expect(rigMemberExists(db, RIG, `dev-builder1@${RIG}`)).toBe(true);
    expect(rigMemberExists(db, RIG, `dev-builder2@${RIG}`)).toBe(false);
    expect(rigDeclaresRole(db, RIG, "qa")).toBe(true);
    expect(rigDeclaresRole(db, RIG, "qa", "dev")).toBe(true);
    expect(rigDeclaresRole(db, RIG, "qa", "other")).toBe(false);
  });

  it("when multiple archived generations share a name, workflow probes resolve the newest generation (created_at DESC, rowid DESC)", () => {
    seat(archivedId, "legacy1", "exited", "legacy-role");
    db.prepare("UPDATE rigs SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(archivedId);
    // Archive the second generation so both generations are archived.
    seat(activeId, "modern1", "exited", "modern-role");
    db.prepare("UPDATE rigs SET created_at = '2026-01-02 00:00:00' WHERE id = ?").run(activeId);
    rigRepo.archiveRig(activeId);

    expect(resolveWorkflowRigId(db, RIG)).toBe(activeId);
    expect(rigMemberExists(db, RIG, `dev-modern1@${RIG}`)).toBe(true);
    expect(rigMemberExists(db, RIG, `dev-legacy1@${RIG}`)).toBe(false);
    expect(rigDeclaresRole(db, RIG, "modern-role")).toBe(true);
    expect(rigDeclaresRole(db, RIG, "modern-role", "dev")).toBe(true);
    expect(rigDeclaresRole(db, RIG, "legacy-role")).toBe(false);
    expect(roleResolutionContext(db, RIG)?.candidatesForRig()?.map((c) => c.coordinate)).toContain(`dev-modern1@${RIG}`);
    expect(roleResolutionContext(db, RIG)?.candidatesForRig()?.map((c) => c.coordinate)).not.toContain(`dev-legacy1@${RIG}`);

    // Equal created_at tie-break: higher rowid (later generation) still wins.
    db.prepare("UPDATE rigs SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(activeId);
    expect(resolveWorkflowRigId(db, RIG)).toBe(activeId);
    expect(rigMemberExists(db, RIG, `dev-modern1@${RIG}`)).toBe(true);
    expect(rigDeclaresRole(db, RIG, "modern-role")).toBe(true);
    expect(rigDeclaresRole(db, RIG, "legacy-role")).toBe(false);
  });

  it("when two unarchived rigs share a name, keeps oldest-first order (created_at ASC)", () => {
    seat(archivedId, "older1", "running", "older-role");
    seat(activeId, "newer1", "exited", "newer-role");
    db.prepare("UPDATE rigs SET archived_at = NULL, created_at = '2026-01-01 00:00:00' WHERE id = ?").run(archivedId);
    db.prepare("UPDATE rigs SET archived_at = NULL, created_at = '2026-01-02 00:00:00' WHERE id = ?").run(activeId);

    expect(resolveWorkflowRigId(db, RIG)).toBe(archivedId);
    expect(rigMemberExists(db, RIG, `dev-older1@${RIG}`)).toBe(true);
    expect(rigMemberExists(db, RIG, `dev-newer1@${RIG}`)).toBe(false);
    expect(rigDeclaresRole(db, RIG, "older-role")).toBe(true);
    expect(rigDeclaresRole(db, RIG, "newer-role")).toBe(false);
    expect(roleResolutionContext(db, RIG)?.candidatesForRig()?.map((c) => c.coordinate)).toContain(`dev-older1@${RIG}`);
    expect(roleResolutionContext(db, RIG)?.candidatesForRig()?.map((c) => c.coordinate)).not.toContain(`dev-newer1@${RIG}`);

    // Equal created_at tie-break: earlier-created active rig still wins.
    db.prepare("UPDATE rigs SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(activeId);
    expect(resolveWorkflowRigId(db, RIG)).toBe(archivedId);
    expect(rigMemberExists(db, RIG, `dev-older1@${RIG}`)).toBe(true);
    expect(rigDeclaresRole(db, RIG, "older-role")).toBe(true);
    expect(rigDeclaresRole(db, RIG, "newer-role")).toBe(false);
  });
});

describe("listRigsByName — shared candidate order and caller preservation", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
  });

  afterEach(() => db.close());

  function addRig(name: string, createdAt: string, archivedAt: string | null): string {
    const rig = rigRepo.createRig(name);
    db.prepare("UPDATE rigs SET created_at = ?, archived_at = ? WHERE id = ?").run(createdAt, archivedAt, rig.id);
    return rig.id;
  }

  it("handles one live rig across listRigsByName and migrated callers", () => {
    const liveId = addRig("solo", "2026-01-01 00:00:00", null);
    rigRepo.addNode(liveId, "dev.shell", { runtime: "terminal" });

    expect(listRigsByName(db, "solo").map((r) => ({ id: r.id, archivedAt: r.archivedAt }))).toEqual([
      { id: liveId, archivedAt: null },
    ]);
    expect(listRigsByName(db, "solo", { includeArchived: false }).map((r) => r.id)).toEqual([liveId]);
    expect(resolveWorkflowRigId(db, "solo")).toBe(liveId);
    expect(resolveSeatRef(db, "dev-shell@solo")).toEqual({ rigId: liveId, logicalId: "dev.shell" });
    expect(isTerminalSeat(db, "dev-shell@solo")).toBe(true);
  });

  it("orders several live rigs oldest first (created_at ASC, rowid ASC) while callers keep their own tie-break", () => {
    // Insert newer created_at first so created_at ASC is distinct from rowid ASC.
    const liveNewer = addRig("multi", "2026-01-03 00:00:00", null);
    const liveOldest = addRig("multi", "2026-01-01 00:00:00", null);
    const liveTieLaterRowid = addRig("multi", "2026-01-03 00:00:00", null);

    rigRepo.addNode(liveOldest, "dev.shell", { runtime: "terminal" });
    rigRepo.addNode(liveNewer, "dev.shell", { runtime: "claude-code" });
    rigRepo.addNode(liveTieLaterRowid, "dev.shell", { runtime: "claude-code" });

    expect(listRigsByName(db, "multi").map((r) => r.id)).toEqual([liveOldest, liveNewer, liveTieLaterRowid]);
    expect(listRigsByName(db, "multi", { includeArchived: false }).map((r) => r.id)).toEqual([
      liveOldest,
      liveNewer,
      liveTieLaterRowid,
    ]);
    // Workflow lookup picks the oldest live rig; context-check picks the newest live rig (including rowid tie-break).
    expect(resolveWorkflowRigId(db, "multi")).toBe(liveOldest);
    expect(resolveSeatRef(db, "dev-shell@multi")).toEqual({ rigId: liveTieLaterRowid, logicalId: "dev.shell" });
    // Composed terminal check stays conservative when multiple live rigs match.
    expect(isTerminalSeat(db, "dev-shell@multi")).toBe(false);
  });

  it("orders archived-only rigs newest first (created_at DESC, rowid DESC) and omits them when includeArchived is false", () => {
    // Insert newest created_at BEFORE older created_at so created_at DESC is distinct from rowid DESC.
    const archNewestFirst = addRig("retired", "2026-01-05 00:00:00", "2026-01-06 00:00:00");
    const archOldest = addRig("retired", "2026-01-01 00:00:00", "2026-01-02 00:00:00");
    const archTieLaterRowid = addRig("retired", "2026-01-05 00:00:00", "2026-01-07 00:00:00");

    rigRepo.addNode(archOldest, "dev.shell", { runtime: "claude-code" });
    rigRepo.addNode(archNewestFirst, "dev.shell", { runtime: "claude-code" });
    rigRepo.addNode(archTieLaterRowid, "dev.shell", { runtime: "terminal" });

    expect(listRigsByName(db, "retired").map((r) => r.id)).toEqual([
      archTieLaterRowid,
      archNewestFirst,
      archOldest,
    ]);
    expect(listRigsByName(db, "retired", { includeArchived: false })).toEqual([]);
    expect(resolveWorkflowRigId(db, "retired")).toBe(archTieLaterRowid);
    // context-check does not fall back to archived rigs by name, but keeps explicit rig ID lookup.
    expect(resolveSeatRef(db, "dev-shell@retired")).toBeNull();
    expect(resolveSeatRef(db, "dev-shell@retired", archOldest)).toEqual({ rigId: archOldest, logicalId: "dev.shell" });
    expect(isTerminalSeat(db, "dev-shell@retired")).toBe(true);
  });

  it("puts live rigs ahead of a newer archived rig across listRigsByName and migrated callers", () => {
    const liveOlder = addRig("mixed", "2026-01-01 00:00:00", null);
    const archNewer = addRig("mixed", "2026-01-05 00:00:00", "2026-01-06 00:00:00");
    const archOlder = addRig("mixed", "2026-01-02 00:00:00", "2026-01-03 00:00:00");

    rigRepo.addNode(liveOlder, "dev.shell", { runtime: "claude-code" });
    rigRepo.addNode(archNewer, "dev.shell", { runtime: "terminal" });
    rigRepo.addNode(archOlder, "dev.shell", { runtime: "terminal" });

    expect(listRigsByName(db, "mixed").map((r) => r.id)).toEqual([liveOlder, archNewer, archOlder]);
    expect(listRigsByName(db, "mixed", { includeArchived: false }).map((r) => r.id)).toEqual([liveOlder]);
    expect(resolveWorkflowRigId(db, "mixed")).toBe(liveOlder);
    expect(resolveSeatRef(db, "dev-shell@mixed")).toEqual({ rigId: liveOlder, logicalId: "dev.shell" });
    expect(isTerminalSeat(db, "dev-shell@mixed")).toBe(false);
  });

  it("adapts cleanly to legacy rigs tables lacking archived_at or created_at", () => {
    const noArchived = new Database(":memory:");
    try {
      noArchived.exec("CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL)");
      noArchived.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("r-new", "legacy", "2026-01-02 00:00:00");
      noArchived.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run("r-old", "legacy", "2026-01-01 00:00:00");
      expect(listRigsByName(noArchived, "legacy").map((r) => r.id)).toEqual(["r-old", "r-new"]);
      expect(listRigsByName(noArchived, "legacy", { includeArchived: false }).map((r) => r.id)).toEqual(["r-old", "r-new"]);
    } finally {
      noArchived.close();
    }

    const minimal = new Database(":memory:");
    try {
      minimal.exec("CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT NOT NULL)");
      minimal.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("r-1", "min");
      minimal.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("r-2", "min");
      expect(listRigsByName(minimal, "min").map((r) => ({ id: r.id, createdAt: r.createdAt, archivedAt: r.archivedAt }))).toEqual([
        { id: "r-1", createdAt: "", archivedAt: null },
        { id: "r-2", createdAt: "", archivedAt: null },
      ]);
    } finally {
      minimal.close();
    }
  });
});
