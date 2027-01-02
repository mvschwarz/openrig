import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { activityRoutes } from "../src/routes/activity.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";

// WAVE O FIX R1 — B2 (R2 verdict 508e383d): `rig parked` claimed rig scope while folding
// EVERY running rig in the daemon. R2's effect discriminator, preserved: one idle seat in
// rig-a, one idle seat in rig-b, an obligation only in rig-b — the caller from rig-a must
// see ONLY rig-a and NOT-PARKED. Real sqlite, real route, real oracle; only the queue's
// obligation face is faked (per-destination).

const DDL = `
CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT NOT NULL);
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

    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("seatActivityService" as never, svc as never);
      c.set("queueRepo" as never, queueRepo as never);
      c.set("rigRepo" as never, { db } as never);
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
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("seatActivityService" as never, svc as never);
      c.set("queueRepo" as never, queueRepo as never);
      c.set("rigRepo" as never, { db } as never);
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

  it("does not leak an archived stale running session when the active rig has zero running sessions", async () => {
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

      const seatRes = await app.request("/api/activity/parked?seat=dev%40alpha");
      expect(seatRes.status).toBe(404);
      const seatBody = await seatRes.json() as { code: string; error: string };
      expect(seatBody.code).toBe("seat_not_found");
      expect(seatBody.error).toContain("(none running)");
    } finally {
      db.close();
    }
  });

  it("allows explicit node-ID lookup of a running archived seat alongside an active rig while keeping rig and session lookups active-scoped", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(FULL_DDL);
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-old", "alpha", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-live", "alpha", "2026-01-03T00:00:00Z", null);
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-other", "beta", "2026-01-03T00:00:00Z", null);
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-old", "r-old");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-live", "r-live");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-other", "r-other");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-old", "dev@alpha", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-live", "dev@alpha", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-other", "dev@beta", "running");

      const app = buildApp(
        db,
        [
          { node: "node-old", session: "dev@alpha", activity: "idle-at-prompt" },
          { node: "node-live", session: "dev@alpha", activity: "working" },
          { node: "node-other", session: "dev@beta", activity: "idle-at-prompt" },
        ],
        new Set(["dev@alpha", "dev@beta"]),
      );

      // Explicit node ID reaches the archived running seat without widening rig or session lookups.
      const byNodeId = await app.request("/api/activity/parked?rig=alpha&seat=node-old");
      expect(byNodeId.status).toBe(200);
      const byNodeBody = await byNodeId.json() as { seat: { seatNodeId: string; parked: boolean } };
      expect(byNodeBody.seat.seatNodeId).toBe("node-old");
      expect(byNodeBody.seat.parked).toBe(true);

      // Rig-wide and canonical session-name lookups remain scoped to the active rig.
      const rigRes = await app.request("/api/activity/parked?rig=alpha");
      expect(rigRes.status).toBe(200);
      expect(((await rigRes.json()) as { rig: { seats: Array<{ seatNodeId: string }> } }).rig.seats.map((s) => s.seatNodeId)).toEqual(["node-live"]);

      const bySession = await app.request("/api/activity/parked?seat=dev%40alpha");
      expect(bySession.status).toBe(200);
      expect(((await bySession.json()) as { seat: { seatNodeId: string; parked: boolean } }).seat).toMatchObject({ seatNodeId: "node-live", parked: false });

      // Cross-rig node ID is still rejected under ?rig=alpha.
      const wrongRig = await app.request("/api/activity/parked?rig=alpha&seat=node-other");
      expect(wrongRig.status).toBe(404);
    } finally {
      db.close();
    }
  });

  it("falls back to the newest archived generation by created_at (then rowid) when only archived rigs exist", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(FULL_DDL);
      // Insert newer created_at BEFORE older created_at so created_at DESC is distinguished from rowid DESC.
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-arch-newest-first", "retired", "2026-01-05T00:00:00Z", "2026-01-06T00:00:00Z");
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-arch-older-later-rowid", "retired", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-newest", "r-arch-newest-first");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-older", "r-arch-older-later-rowid");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-newest", "dev@retired", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-older", "dev@retired", "running");

      // Same-created_at tie on a second archived-only rig verifies rowid DESC tiebreaker.
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-tie-1", "retired-tie", "2026-01-03T00:00:00Z", "2026-01-04T00:00:00Z");
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-tie-2", "retired-tie", "2026-01-03T00:00:00Z", "2026-01-05T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-tie-1", "r-tie-1");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-tie-2", "r-tie-2");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-tie-1", "dev@retired-tie", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-tie-2", "dev@retired-tie", "running");

      const app = buildApp(
        db,
        [
          { node: "node-newest", session: "dev@retired", activity: "working" },
          { node: "node-older", session: "dev@retired", activity: "idle-at-prompt" },
          { node: "node-tie-1", session: "dev@retired-tie", activity: "idle-at-prompt" },
          { node: "node-tie-2", session: "dev@retired-tie", activity: "working" },
        ],
        new Set(["dev@retired", "dev@retired-tie"]),
      );

      const res = await app.request("/api/activity/parked?rig=retired");
      expect(res.status).toBe(200);
      const body = await res.json() as { rig: { parked: boolean; seats: Array<{ seatNodeId: string }> } };
      expect(body.rig.seats.map((s) => s.seatNodeId)).toEqual(["node-newest"]);
      expect(body.rig.parked).toBe(false);

      const tieRes = await app.request("/api/activity/parked?rig=retired-tie");
      expect(tieRes.status).toBe(200);
      const tieBody = await tieRes.json() as { rig: { parked: boolean; seats: Array<{ seatNodeId: string }> } };
      expect(tieBody.rig.seats.map((s) => s.seatNodeId)).toEqual(["node-tie-2"]);
      expect(tieBody.rig.parked).toBe(false);
    } finally {
      db.close();
    }
  });

  it("prefers an older archived rig with a running seat over a newer stopped archived rig", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(FULL_DDL);
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-arch-running", "restored-arch", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
      db.prepare("INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, ?, ?, ?)").run("r-arch-stopped", "restored-arch", "2026-01-05T00:00:00Z", "2026-01-06T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-running", "r-arch-running");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-stopped", "r-arch-stopped");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-running", "dev@restored-arch", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-stopped", "dev@restored-arch", "exited");

      const app = buildApp(
        db,
        [{ node: "node-running", session: "dev@restored-arch", activity: "idle-at-prompt" }],
        new Set(["dev@restored-arch"]),
      );

      const rigRes = await app.request("/api/activity/parked?rig=restored-arch");
      expect(rigRes.status).toBe(200);
      const rigBody = await rigRes.json() as { rig: { parked: boolean; seats: Array<{ seatNodeId: string }> } };
      expect(rigBody.rig.seats.map((s) => s.seatNodeId)).toEqual(["node-running"]);
      expect(rigBody.rig.parked).toBe(true);

      const seatRes = await app.request("/api/activity/parked?seat=dev%40restored-arch");
      expect(seatRes.status).toBe(200);
      const seatBody = await seatRes.json() as { seat: { seatNodeId: string; parked: boolean } };
      expect(seatBody.seat.seatNodeId).toBe("node-running");
      expect(seatBody.seat.parked).toBe(true);
    } finally {
      db.close();
    }
  });

  it("handles legacy schemas that have archived_at without created_at", async () => {
    const db = new Database(":memory:");
    try {
      db.exec(`
        CREATE TABLE rigs (id TEXT PRIMARY KEY, name TEXT NOT NULL, archived_at TEXT);
        CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT NOT NULL);
        CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, session_name TEXT, status TEXT);
      `);
      db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES (?, ?, ?)").run("r-arch-a", "legacy-arch", "2026-01-01T00:00:00Z");
      db.prepare("INSERT INTO rigs (id, name, archived_at) VALUES (?, ?, ?)").run("r-arch-b", "legacy-arch", "2026-01-02T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-a", "r-arch-a");
      db.prepare("INSERT INTO nodes (id, rig_id) VALUES (?, ?)").run("node-b", "r-arch-b");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-a", "dev@legacy-arch", "running");
      db.prepare("INSERT INTO sessions (node_id, session_name, status) VALUES (?, ?, ?)").run("node-b", "dev@legacy-arch", "running");

      const app = buildApp(
        db,
        [
          { node: "node-a", session: "dev@legacy-arch", activity: "idle-at-prompt" },
          { node: "node-b", session: "dev@legacy-arch", activity: "working" },
        ],
        new Set(["dev@legacy-arch"]),
      );

      const res = await app.request("/api/activity/parked?rig=legacy-arch");
      expect(res.status).toBe(200);
      const body = await res.json() as { rig: { parked: boolean; seats: Array<{ seatNodeId: string }> } };
      expect(body.rig.seats.map((s) => s.seatNodeId)).toEqual(["node-b"]);
      expect(body.rig.parked).toBe(false);
    } finally {
      db.close();
    }
  });
});
