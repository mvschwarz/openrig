import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { SeatIdentityReconciler, VERDICT_REFRESH_MS } from "../src/domain/seat-identity-reconciler.js";

// #3895: a periodic sweep that observes the same verdict again does not rewrite the row (one WAL append per seat per
// tick), unless an event its readers order observed_at against happened after the stored observation.
describe("an unchanged identity verdict is not rewritten", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  function fixture() {
    const repo = new RigRepository(db), registry = new SessionRegistry(db), store = new SeatIdentityStore(db);
    const rig = repo.createRig("skip");
    const node = repo.addNode(rig.id, "dev.a", { runtime: "claude-code" });
    const name = "dev-a@skip";
    const session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
    // Sessions and tenures stamp SQLite's datetime('now'); observations start safely after them.
    let clock = Date.now() + 5_000;
    let command = "claude";
    // The verdict a native-proof sweep produces: both pids WITH their recorded start times (only those can be skipped).
    let evidence: Record<string, unknown> = { observedPid: 43, observedPanePid: 42,
      observedPidStartedAt: "Thu Dec  3 10:00:01 2026", observedPanePidStartedAt: "Thu Dec  3 10:00:00 2026" };
    let native = true;
    const reconciler = new SeatIdentityReconciler({ db, now: () => new Date(clock), tmux: {
      listSessions: async () => [{ name }], getPanePid: async () => 42,
      listPanes: async () => [{ id: "%1", index: 0, cwd: "/project", width: 80, height: 24, active: true }],
      getPaneCommand: async () => command,
    } });
    const real = (SeatIdentityReconciler.prototype as any).computeVerdict;
    vi.spyOn(SeatIdentityReconciler.prototype as any, "computeVerdict").mockImplementation(async function (this: any, ...args: any[]) {
      const v = await real.apply(this, args);
      return native && v.verdict === "verified" ? { ...v, evidence: { ...v.evidence, ...evidence } } : v;
    });
    const sweep = async (advanceMs: number) => { clock += advanceMs; await reconciler.reconcileAll(); return store.getForNode(node.id)!; };
    return { node, store, sweep, setCommand: (c: string) => { command = c; }, at: () => clock,
      setEvidence: (e: Record<string, unknown>) => { evidence = { ...evidence, ...e }; }, direct: () => { native = false; } };
  }

  it("keeps the first observation and appends nothing when the same verdict is seen again", async () => {
    const f = fixture();
    const first = await f.sweep(0);
    expect(first.verdict).toBe("verified");
    const before = db.prepare("SELECT total_changes() AS n").get() as { n: number };
    const second = await f.sweep(10_000);
    const after = db.prepare("SELECT total_changes() AS n").get() as { n: number };
    expect(second.observedAt).toBe(first.observedAt);
    expect(after.n - before.n).toBe(0);
  });

  it("rewrites when the verdict changes", async () => {
    const f = fixture();
    await f.sweep(0);
    f.setCommand("codex");
    const changed = await f.sweep(10_000);
    expect(changed.verdict).toBe("mismatch");
    expect(changed.observedAt).toBe(new Date(f.at()).toISOString());
  });

  it("rewrites at least every VERDICT_REFRESH_MS", async () => {
    const f = fixture();
    await f.sweep(0);
    const later = await f.sweep(VERDICT_REFRESH_MS);
    expect(later.observedAt).toBe(new Date(f.at()).toISOString());
  });

  it("rewrites after a handover newer than the stored observation (node-inventory orders against it)", async () => {
    const f = fixture();
    const first = await f.sweep(0);
    db.prepare("UPDATE nodes SET handover_at = ? WHERE id = ?").run(new Date(Date.parse(first.observedAt) + 1_000).toISOString(), f.node.id);
    const later = await f.sweep(10_000);
    expect(later.observedAt).toBe(new Date(f.at()).toISOString());
  });

  it("rewrites after an activity grant issued later than the stored observation (activity-grants compares pane pids)", async () => {
    const f = fixture();
    const first = await f.sweep(0);
    const cols = (db.prepare("PRAGMA table_info(activity_grants)").all() as Array<{ name: string; notnull: number; dflt_value: unknown }>);
    const row: Record<string, unknown> = { grant_id: "g1", node_id: f.node.id, generation: "gen", token_sha256: "x", issued_by: "test",
      issued_at: new Date(Date.parse(first.observedAt) + 1_000).toISOString() };
    for (const c of cols) if (!(c.name in row) && c.notnull && c.dflt_value == null) row[c.name] = "x";
    const names = Object.keys(row);
    db.prepare(`INSERT INTO activity_grants (${names.join(", ")}) VALUES (${names.map(n => "@" + n).join(", ")})`).run(row);
    const later = await f.sweep(10_000);
    expect(later.observedAt).toBe(new Date(f.at()).toISOString());
  });

  it("rewrites every sweep on the direct pane path, whose pid carries no recorded start time", async () => {
    const f = fixture(); f.direct();
    const first = await f.sweep(0);
    expect(first.evidence.observedPidStartedAt).toBeUndefined();
    const later = await f.sweep(10_000);
    expect(later.observedAt).toBe(new Date(f.at()).toISOString());
  });

  it("rewrites when a pid's start time changes (a reused pid or a respawn in the same pane)", async () => {
    const f = fixture();
    await f.sweep(0);
    f.setEvidence({ observedPanePidStartedAt: "Thu Dec  3 10:05:00 2026" });
    const later = await f.sweep(10_000);
    expect(later.observedAt).toBe(new Date(f.at()).toISOString());
    expect(f.store.getProcessEvidence(f.node.id)?.observedAt).toBe(later.observedAt);
  });

  it("rewrites when the pane root is named without its start time, even with the child's recorded", async () => {
    const f = fixture(); f.setEvidence({ observedPanePidStartedAt: undefined });
    await f.sweep(0);
    const later = await f.sweep(10_000);
    expect(later.observedAt).toBe(new Date(f.at()).toISOString());
  });
});
