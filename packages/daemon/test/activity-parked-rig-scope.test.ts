import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { activityRoutes } from "../src/routes/activity.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";

// WAVE O FIX R1 — B2 (R2 verdict 508e383d): `rig parked` claimed rig scope while folding
// EVERY running rig in the daemon. R2's effect discriminator, preserved: one idle seat in
// rig-a, one idle seat in rig-b, an obligation only in rig-b — the caller from rig-a must
// see ONLY rig-a and NOT-PARKED. Real sqlite, real route, real oracle; only the queue's
// obligation face is faked (per-destination).

const DDL = `
CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), archived_at TEXT);
CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT NOT NULL);
CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, session_name TEXT, status TEXT);
`;

describe("Wave-O B2 — parked diagnosis is RIG-SCOPED with the scope named", () => {
  let db: Database.Database;
  let svc: SeatActivityService;
  let app: Hono;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(DDL);
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-a-id", "rig-a");
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-b-id", "rig-b");
    db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-a", "rig-a-id");
    db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-b", "rig-b-id");
    db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-a", "dev-a@rig-a", "running");
    db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-b", "dev-b@rig-b", "running");

    const clock = { now: 9_000_000 };
    svc = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => null },
      defaultWindowSeconds: 3,
      now: () => new Date(clock.now),
    });
    for (const [node, session] of [["node-a", "dev-a@rig-a"], ["node-b", "dev-b@rig-b"]] as const) {
      svc.declareRungInventory({ seatNodeId: node, sessionName: session }, {
        adapterId: "tmux-generic", runtime: "tmux-generic",
        rungs: [{ rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" }],
      });
      svc.reportEvidence({
        seatNodeId: node, sessionName: session, rung: "window-sampling",
        sourceId: "tmux:window-activity", seq: 1, observedAt: new Date(clock.now).toISOString(),
        activity: "idle-at-prompt",
      });
    }

    // The obligation face: ONLY dev-b@rig-b owes work.
    const queueRepo = {
      listOpenObligations: (destinationSession: string) =>
        destinationSession === "dev-b@rig-b"
          ? [{ qitemId: "qitem-b-1", state: "pending", summary: "owed in rig-b" }]
          : [],
    };

    const rigRepo = new RigRepository(db);
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("seatActivityService" as never, svc as never);
      c.set("queueRepo" as never, queueRepo as never);
      c.set("rigRepo" as never, rigRepo as never);
      await next();
    });
    app.route("/api/activity", activityRoutes);
  });
  afterEach(() => db.close());

  it("R2 DISCRIMINATOR: a caller from rig-a sees ONLY rig-a seats and NOT-PARKED — rig-b's obligation cannot leak in", async () => {
    const res = await app.request("/api/activity/parked", {
      headers: { "x-openrig-session": "dev-a@rig-a" },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; rig: { parked: boolean | string; scope?: { rig: string; resolvedFrom: string }; seats: Array<{ sessionName: string }> } };
    const names = body.rig.seats.map((s) => s.sessionName);
    expect(names).toEqual(["dev-a@rig-a"]); // candidate returned BOTH rigs
    expect(body.rig.parked).toBe(false);    // candidate said PARKED off rig-b's obligation
    expect(body.rig.scope).toEqual({ rig: "rig-a", resolvedFrom: "caller-session" }); // AM-3: the scope is NAMED
  });

  it("an explicit ?rig= coordinate scopes to that rig — rig-b IS parked on its own obligation", async () => {
    const res = await app.request("/api/activity/parked?rig=rig-b");
    const body = await res.json() as { rig: { parked: boolean; scope?: { rig: string; resolvedFrom: string }; seats: Array<{ sessionName: string; parked: boolean | string }> } };
    expect(body.rig.seats.map((s) => s.sessionName)).toEqual(["dev-b@rig-b"]);
    expect(body.rig.parked).toBe(true);
    expect(body.rig.scope).toEqual({ rig: "rig-b", resolvedFrom: "query-param" });
  });

  it("NO resolvable rig scope refuses with teaching — never a silent fleet-wide fold", async () => {
    const res = await app.request("/api/activity/parked");
    expect(res.status).toBe(400);
    const body = await res.json() as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/rig/i);      // names the missing coordinate
    expect(body.error).toMatch(/\?rig=|--rig|session/i); // and how to pass it
  });

  it("explicit-seat semantics preserved: ?seat= carrying its @rig coordinate self-scopes", async () => {
    const res = await app.request("/api/activity/parked?seat=dev-b%40rig-b");
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; seat: { sessionName: string; parked: boolean | string } };
    expect(body.seat.sessionName).toBe("dev-b@rig-b");
    expect(body.seat.parked).toBe(true);
  });

  it("an unknown rig coordinate teaches with the known rigs", async () => {
    const res = await app.request("/api/activity/parked?rig=ghost-rig");
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toContain("rig-a");
    expect(body.error).toContain("rig-b");
  });
});

describe("GET /api/activity/parked — archived rig generations sharing a rig name", () => {
  const FULL_DDL = `
    CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, archived_at TEXT);
    CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT NOT NULL);
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, session_name TEXT, status TEXT);
  `;

  function buildApp(
    db: Database.Database,
    seatEvidence: Array<{ node: string; session: string; activity: "idle-at-prompt" | "working" }>,
    owedSessions: ReadonlySet<string>,
  ): Hono {
    const clock = { now: 9_000_000 };
    const svc = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => null },
      defaultWindowSeconds: 3,
      now: () => new Date(clock.now),
    });
    for (const { node, session, activity } of seatEvidence) {
      svc.declareRungInventory({ seatNodeId: node, sessionName: session }, {
        adapterId: "tmux-generic", runtime: "tmux-generic",
        rungs: [{ rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" }],
      });
      svc.reportEvidence({
        seatNodeId: node, sessionName: session, rung: "window-sampling",
        sourceId: "tmux:window-activity", seq: 1, observedAt: new Date(clock.now).toISOString(),
        activity,
      });
    }
    const queueRepo = {
      listOpenObligations: (destinationSession: string) =>
        owedSessions.has(destinationSession)
          ? [{ qitemId: `q-${destinationSession}`, state: "pending", summary: "owed" }]
          : [],
    };
    const rigRepo = new RigRepository(db);
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("seatActivityService" as never, svc as never);
      c.set("queueRepo" as never, queueRepo as never);
      c.set("rigRepo" as never, rigRepo as never);
      await next();
    });
    app.route("/api/activity", activityRoutes);
    return app;
  }

  it("deduplicates archived and active rig names in 404 known rigs output", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(FULL_DDL);
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-alpha-old", "alpha", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-alpha-live", "alpha", "2026-01-03T00:00:00Z", null);
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-beta-old", "beta", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
      const app = buildApp(db, [], new Set());

      const res = await app.request("/api/activity/parked?rig=missing");
      expect(res.status).toBe(404);
      const body = await res.json() as { error: string };
      expect(body.error).toContain("known rigs: alpha, beta.");
    } finally {
      db.close();
    }
  });

  it.each([
    { label: "archived inserted before active", order: ["archived", "active"] as const },
    { label: "archived inserted after active", order: ["active", "archived"] as const },
  ])("excludes archived stale running sessions and prevents seat shadowing ($label)", async ({ order }) => {
    const db = new Database(":memory:");
    try {
      db.exec(FULL_DDL);
      for (const kind of order) {
        if (kind === "archived") {
          db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-old", "alpha", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
          db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-old", "r-old");
          db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-old-extra", "r-old");
          db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-old", "dev@alpha", "running");
          db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-old-extra", "ghost@alpha", "running");
        } else {
          db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-live", "alpha", "2026-01-03T00:00:00Z", null);
          db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-live", "r-live");
          db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-live", "dev@alpha", "running");
        }
      }
      // Archived node looks idle (would report parked=true); live node is working (parked=false).
      const app = buildApp(
        db,
        [
          { node: "node-old", session: "dev@alpha", activity: "idle-at-prompt" },
          { node: "node-old-extra", session: "ghost@alpha", activity: "idle-at-prompt" },
          { node: "node-live", session: "dev@alpha", activity: "working" },
        ],
        new Set(["dev@alpha", "ghost@alpha"]),
      );

      const rigRes = await app.request("/api/activity/parked?rig=alpha");
      expect(rigRes.status).toBe(200);
      const rigBody = await rigRes.json() as { rig: { parked: boolean; seats: Array<{ seatNodeId: string; sessionName: string; parked: boolean }> } };
      expect(rigBody.rig.seats.map((s) => ({ id: s.seatNodeId, session: s.sessionName }))).toEqual([
        { id: "node-live", session: "dev@alpha" },
      ]);
      expect(rigBody.rig.parked).toBe(false);

      const seatRes = await app.request("/api/activity/parked?seat=dev%40alpha");
      expect(seatRes.status).toBe(200);
      const seatBody = await seatRes.json() as { seat: { seatNodeId: string; parked: boolean } };
      expect(seatBody.seat.seatNodeId).toBe("node-live");
      expect(seatBody.seat.parked).toBe(false);
    } finally {
      db.close();
    }
  });

  it("does not leak an archived stale running session in rig-wide listing when the active rig has zero running sessions", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(FULL_DDL);
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-old", "alpha", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-live", "alpha", "2026-01-03T00:00:00Z", null);
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-old", "r-old");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-live", "r-live");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-old", "dev@alpha", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-live", "dev@alpha", "exited");

      const app = buildApp(db, [{ node: "node-old", session: "dev@alpha", activity: "idle-at-prompt" }], new Set(["dev@alpha"]));

      const rigRes = await app.request("/api/activity/parked?rig=alpha");
      expect(rigRes.status).toBe(200);
      const rigBody = await rigRes.json() as { rig: { parked: boolean; seats: unknown[] } };
      expect(rigBody.rig.seats).toEqual([]);
      expect(rigBody.rig.parked).toBe(false);

      // Explicit ?seat=<session>@<rig> still finds the running archived seat across generations.
      const seatRes = await app.request("/api/activity/parked?seat=dev%40alpha");
      expect(seatRes.status).toBe(200);
      const seatBody = await seatRes.json() as { seat: { seatNodeId: string; parked: boolean } };
      expect(seatBody.seat.seatNodeId).toBe("node-old");
      expect(seatBody.seat.parked).toBe(true);

      const missingRes = await app.request("/api/activity/parked?seat=missing%40alpha");
      expect(missingRes.status).toBe(404);
      const missingBody = await missingRes.json() as { code: string; error: string };
      expect(missingBody.code).toBe("seat_not_found");
      expect(missingBody.error).toContain("(none running)");
    } finally {
      db.close();
    }
  });

  it("allows explicit node-ID and session-name lookups across generations while keeping live seats first", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(FULL_DDL);
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-old", "alpha", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-live", "alpha", "2026-01-03T00:00:00Z", null);
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-other", "beta", "2026-01-03T00:00:00Z", null);
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-old", "r-old");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-old-only", "r-old");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-live", "r-live");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-other", "r-other");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-old", "dev@alpha", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-old-only", "legacy@alpha", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-live", "dev@alpha", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-other", "dev@beta", "running");

      const app = buildApp(
        db,
        [
          { node: "node-old", session: "dev@alpha", activity: "idle-at-prompt" },
          { node: "node-old-only", session: "legacy@alpha", activity: "idle-at-prompt" },
          { node: "node-live", session: "dev@alpha", activity: "working" },
          { node: "node-other", session: "dev@beta", activity: "idle-at-prompt" },
        ],
        new Set(["dev@alpha", "legacy@alpha", "dev@beta"]),
      );

      // Explicit node ID reaches an archived running seat even when a live rig shares the name.
      const byNodeId = await app.request("/api/activity/parked?rig=alpha&seat=node-old");
      expect(byNodeId.status).toBe(200);
      expect(((await byNodeId.json()) as { seat: { seatNodeId: string; parked: boolean } }).seat).toMatchObject({
        seatNodeId: "node-old",
        parked: true,
      });

      // Explicit ?seat=<session>@<rig> for a seat running only on an archived generation resolves across generations.
      const byArchivedSession = await app.request("/api/activity/parked?seat=legacy%40alpha");
      expect(byArchivedSession.status).toBe(200);
      expect(((await byArchivedSession.json()) as { seat: { seatNodeId: string; parked: boolean } }).seat).toMatchObject({
        seatNodeId: "node-old-only",
        parked: true,
      });

      // Rig-wide listing and shared session names stay live-scoped first.
      const rigRes = await app.request("/api/activity/parked?rig=alpha");
      expect(rigRes.status).toBe(200);
      expect(((await rigRes.json()) as { rig: { seats: Array<{ seatNodeId: string }> } }).rig.seats.map((s) => s.seatNodeId)).toEqual(["node-live"]);

      const bySharedSession = await app.request("/api/activity/parked?seat=dev%40alpha");
      expect(bySharedSession.status).toBe(200);
      expect(((await bySharedSession.json()) as { seat: { seatNodeId: string; parked: boolean } }).seat).toMatchObject({
        seatNodeId: "node-live",
        parked: false,
      });

      // Cross-rig node ID is still rejected under ?rig=alpha.
      const wrongRig = await app.request("/api/activity/parked?rig=alpha&seat=node-other");
      expect(wrongRig.status).toBe(404);
    } finally {
      db.close();
    }
  });

  it("lists running seats across all archived generations when only archived rigs exist", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(FULL_DDL);
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-arch-1", "retired", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-arch-2", "retired", "2026-01-05T00:00:00Z", "2026-01-06T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-1", "r-arch-1");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-2", "r-arch-2");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-1", "dev-1@retired", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-2", "dev-2@retired", "running");

      const app = buildApp(
        db,
        [
          { node: "node-1", session: "dev-1@retired", activity: "working" },
          { node: "node-2", session: "dev-2@retired", activity: "idle-at-prompt" },
        ],
        new Set(["dev-1@retired", "dev-2@retired"]),
      );

      const rigRes = await app.request("/api/activity/parked?rig=retired");
      expect(rigRes.status).toBe(200);
      const rigBody = await rigRes.json() as { rig: { parked: boolean; seats: Array<{ seatNodeId: string }> } };
      expect(rigBody.rig.seats.map((s) => s.seatNodeId).sort()).toEqual(["node-1", "node-2"]);
      expect(rigBody.rig.parked).toBe(true);

      const firstSeat = await app.request("/api/activity/parked?seat=dev-1%40retired");
      expect(firstSeat.status).toBe(200);
      expect(((await firstSeat.json()) as { seat: { seatNodeId: string } }).seat.seatNodeId).toBe("node-1");

      const secondSeat = await app.request("/api/activity/parked?seat=dev-2%40retired");
      expect(secondSeat.status).toBe(200);
      expect(((await secondSeat.json()) as { seat: { seatNodeId: string } }).seat.seatNodeId).toBe("node-2");
    } finally {
      db.close();
    }
  });
});
