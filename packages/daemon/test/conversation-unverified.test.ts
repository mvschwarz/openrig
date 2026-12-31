// #4443: a running Codex process isn't a verified resumed conversation.
//
// When a managed Codex resume can't be proven within its window, startup records attention with the failure's text and
// keeps the session. The context monitor then promotes startup to ready from the pane alone, which reads the runtime,
// not the conversation. The inventory keeps the failure as the receipt beside the ready runtime until proof ordered after
// that failure arrives through the existing paths (the snapshot refresher's match in Codex's own records, or a strict
// reconcile of the seat's restore), and it never turns that into attention. The receipt is the session's harness-launch
// failure: a later ready event for the same session (a continue, a readiness promotion) proves nothing.
import { describe, it, expect } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { getNodeInventory, seatNeedsAttention } from "../src/domain/node-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { EventBus } from "../src/domain/event-bus.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UNPROVEN = "Codex resume could not be proven within the resume window: no_log_row. The session was preserved; nothing was restarted.";
const FAILED_AT = "2026-07-01 00:00:20";
const TOKEN = "019a1b2c-3d4e-7f80-9a1b-2c3d4e5f6a7b";
const OTHER = "019a1b2c-3d4e-7f80-9a1b-000000000000";

function seedCodexSeat(db: Database.Database, opts: { runtime?: string; startupStatus?: string; sessionStatus?: string } = {}): void {
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1','test-rig')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n1','rig-1','dev.impl',?,'/tmp')").run(opts.runtime ?? "codex");
  db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, startup_status, resume_type, resume_token, created_at)
    VALUES ('sess1','n1','dev-impl@test-rig',?,?,'codex_id',?,'2026-07-01 00:00:00')`)
    .run(opts.sessionStatus ?? "running", opts.startupStatus ?? "ready", TOKEN);
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind1','n1','tmux','dev-impl@test-rig','%1')").run();
}

function startupEvent(db: Database.Database, type: string, extra: Record<string, unknown>, createdAt = FAILED_AT): void {
  db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('rig-1','n1',?,?,?)")
    .run(type, JSON.stringify({ type, rigId: "rig-1", nodeId: "n1", ...extra }), createdAt);
}

function unprovenFailure(db: Database.Database, extra: Record<string, unknown> = {}, createdAt = FAILED_AT): void {
  startupEvent(db, "node.startup_failed", { error: UNPROVEN, sessionId: "sess1", stage: "harness_launch", requestedResumeToken: TOKEN, requestedResumeType: "codex_id", ...extra }, createdAt);
}

const read = (db: Database.Database) => getNodeInventory(db, "rig-1")[0]!;

/** The real snapshot refresh (fill-null) over a pane whose Codex process logged the given conversation. */
async function refreshFinds(db: Database.Database, thread: string): Promise<void> {
  const refresher = new ResumeMetadataRefresher({
    sessionRegistry: new SessionRegistry(db),
    tmuxAdapter: { getPanePid: async () => 100 } as never,
    listProcesses: () => [{ pid: 100, ppid: 1, command: "-zsh" }, { pid: 101, ppid: 100, command: `codex resume ${TOKEN}` }],
    readCodexThreadIdByPid: (pid: number) => (pid === 101 ? thread : undefined),
    sleep: async () => {},
    log: () => {},
  });
  await refresher.refresh([{ sessionId: "sess1", sessionName: "dev-impl@test-rig", nodeId: "n1", runtime: "codex", resumeToken: TOKEN }] as never, { fillNullOnly: true });
}

/** A full restore's receipt for this seat (the attempt left it needing attention), as the restore owner records it. */
function restoreReceipt(bus: EventBus): number {
  const start = bus.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1", intendedRoster: [{ nodeId: "n1", logicalId: "dev.impl" }] } as never) as { seq: number };
  bus.emit({ type: "restore.completed", rigId: "rig-1", snapshotId: "s1", result: { snapshotId: "s1", preRestoreSnapshotId: null, rigResult: "partially_restored",
    nodes: [{ nodeId: "n1", logicalId: "dev.impl", status: "attention_required" }], warnings: [] } } as never);
  return start.seq;
}

const STRICT = { tmux: true, fgProcess: "codex", resumeTokenUsed: true, paneState: "usable" };
const reconcile = (bus: EventBus, attemptId: number, evidence: Record<string, unknown> = STRICT) => bus.emit({ type: "restore.outcome_reconciled",
  rigId: "rig-1", nodeId: "n1", attemptId, from: "attention_required", to: "operator_recovered", evidence } as never);

function withDb(fn: (db: Database.Database) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const db = createFullTestDb();
    try { await fn(db); } finally { db.close(); }
  };
}

function withDbEach<T>(fn: (db: Database.Database, arg: T) => void | Promise<void>): (_name: string, arg: T) => Promise<void> {
  return async (_name, arg) => {
    const db = createFullTestDb();
    try { await fn(db, arg); } finally { db.close(); }
  };
}

describe("a ready Codex runtime beside an unproven conversation (#4443)", () => {
  it("keeps the unproven receipt beside a ready, running seat, in the inventory and seat status, without attention", withDb((db) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    const entry = read(db);
    expect(entry.conversationUnverified).toEqual({ since: "2026-07-01T00:00:20Z", detail: UNPROVEN });
    expect(entry).toMatchObject({ sessionStatus: "running", startupStatus: "ready", lifecycleState: "running", latestError: null });
    // A null proof alone isn't attention: nothing asks the person to act.
    expect(seatNeedsAttention(entry, null)).toBe(false);
    const status = new SeatStatusService({ rigRepo: new RigRepository(db) }).getStatusByNodeId("n1");
    expect(status.ok && status.status.conversation_unverified).toEqual(entry.conversationUnverified);
  }));

  it("keeps it after the context monitor promotes the pane to ready, and the monitor still promotes (no new stop)", withDb(async (db) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    unprovenFailure(db);
    // Before promotion the existing attention and its text are the receipt; the new field adds nothing there.
    expect(read(db)).toMatchObject({ startupStatus: "attention_required", latestError: UNPROVEN });
    expect(read(db).conversationUnverified).toBeUndefined();
    const home = mkdtempSync(join(tmpdir(), "conversation-unverified-"));
    try {
      const monitor = new ContextMonitor(db, new ContextUsageStore(db, { stateDir: home, codexHomeDir: home }),
        undefined, undefined, { codex: { checkReady: async () => ({ ready: true }) } });
      await monitor.pollOnce();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
    const entry = read(db);
    expect(entry.startupStatus).toBe("ready");
    expect(entry.conversationUnverified).toEqual({ since: "2026-07-01T00:00:20Z", detail: UNPROVEN });
  }));

  it("clears when the real snapshot refresh finds the requested conversation in Codex's records after the failure", withDb(async (db) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    await refreshFinds(db, TOKEN);
    expect(db.prepare("SELECT resume_last_probe_status FROM sessions WHERE id = 'sess1'").get()).toEqual({ resume_last_probe_status: "resumable" });
    expect(read(db).conversationUnverified).toBeUndefined();
  }));

  it("a refresh that finds another conversation, or none, leaves it unverified", withDb(async (db) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    await refreshFinds(db, OTHER);
    expect(read(db).conversationUnverified).toBeDefined();
    new SessionRegistry(db).markResumeProbeResult("sess1", "inconclusive");
    expect(read(db).conversationUnverified).toBeDefined();
  }));

  it("orders a stamp against the failure: one before it, or inside its own second, doesn't count", withDb((db) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    const stamp = (at: string) => db.prepare("UPDATE sessions SET resume_last_verified = ?, resume_last_probe_status = 'resumable' WHERE id = 'sess1'").run(at);
    // A stamp written before the failure (a launch-time token record) proves nothing about the running process.
    stamp("2026-07-01 00:00:01");
    expect(read(db).conversationUnverified).toBeDefined();
    stamp(FAILED_AT);
    expect(read(db).conversationUnverified).toBeDefined();
    stamp("2026-07-01 00:00:21");
    expect(read(db).conversationUnverified).toBeUndefined();
  }));

  // dev-qa R1: rig seat set-resume-token stamps the same fields without observing the process or Codex's records.
  it("an operator's set-resume-token of the same token after the failure doesn't clear it; a later real refresh match does", withDb(async (db) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    const { app } = createTestApp(db);
    const res = await app.request("/api/sessions/dev-impl%40test-rig/resume-token", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: TOKEN, reason: "checked the pane by hand" }),
    });
    expect(res.status).toBe(200);
    expect(db.prepare("SELECT resume_token, resume_provenance, resume_last_probe_status FROM sessions WHERE id = 'sess1'").get())
      .toEqual({ resume_token: TOKEN, resume_provenance: "operator", resume_last_probe_status: "resumable" });
    expect(read(db).conversationUnverified).toEqual({ since: "2026-07-01T00:00:20Z", detail: UNPROVEN });
    // The operator wrote at T+10s; the refresher's own match comes later and is the proof.
    db.prepare("UPDATE events SET created_at = '2026-07-01 00:00:30' WHERE type = 'session.resume_token_set'").run();
    db.prepare("UPDATE sessions SET resume_last_verified = '2026-07-01 00:00:30' WHERE id = 'sess1'").run();
    expect(read(db).conversationUnverified).toBeDefined();
    await refreshFinds(db, TOKEN);
    expect(read(db).conversationUnverified).toBeUndefined();
  }));

  it("a stamp for another conversation (a hook recording a different token) doesn't clear it", withDb((db) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    expect(new SessionRegistry(db).updateResumeToken("sess1", "codex_id", OTHER, "hook")).toBe(true);
    expect(read(db).conversationUnverified).toBeDefined();
  }));

  // dev-qa R2: a node's stored continuity label is historical and isn't ordered against the current session's failure.
  it("a historical resumed label on the node doesn't clear a newer failure, and the label itself is kept", withDb((db) => {
    seedCodexSeat(db);
    db.prepare("UPDATE nodes SET continuity_outcome = 'resumed' WHERE id = 'n1'").run();
    unprovenFailure(db);
    const entry = read(db);
    expect(entry.continuityOutcome).toBe("resumed");
    expect(entry.conversationUnverified).toEqual({ since: "2026-07-01T00:00:20Z", detail: UNPROVEN });
  }));

  it("a strict reconcile of the seat's restore recorded after the failure clears it", withDb((db) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    const bus = new EventBus(db);
    reconcile(bus, restoreReceipt(bus));
    expect(read(db)).toMatchObject({ restoreOutcome: "operator_recovered", continuityOutcome: "resumed" });
    expect(read(db).conversationUnverified).toBeUndefined();
  }));

  it("a strict reconcile recorded before the failure doesn't clear it", withDb((db) => {
    seedCodexSeat(db);
    const bus = new EventBus(db);
    reconcile(bus, restoreReceipt(bus));
    unprovenFailure(db);
    expect(read(db).continuityOutcome).toBe("resumed");
    expect(read(db).conversationUnverified).toBeDefined();
  }));

  it("an operator's --reason acknowledgment after the failure stays distinct from proof and doesn't clear it", withDb((db) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    const bus = new EventBus(db);
    restoreReceipt(bus);
    reconcile(bus, 0, { source: "operator_attestation", reason: "looked at the pane", runtimeCwdVerified: false });
    expect(read(db).restoreOutcome).toBe("operator_recovered");
    expect(read(db).continuityOutcome).toBeNull();
    expect(read(db).conversationUnverified).toBeDefined();
  }));

  // CodeRabbit (d43a0843): a later ready event carries no proof; the harness launches once per session.
  it.each([
    ["a completed continue", { sessionId: "sess1" }],
    ["a readiness promotion (no session named)", { previousStatus: "attention_required" }],
  ])("a later ready event without proof (%s) keeps it", withDbEach((db, extra) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    startupEvent(db, "node.startup_ready", extra, "2026-07-01 00:01:00");
    expect(read(db).conversationUnverified).toEqual({ since: "2026-07-01T00:00:20Z", detail: UNPROVEN });
  }));

  // CodeRabbit (d43a0843): a strict reconcile proves the session's current token, which an operator may have changed.
  it("a strict reconcile after the failure doesn't clear it once the session holds another token", withDb(async (db) => {
    seedCodexSeat(db);
    unprovenFailure(db);
    const { app } = createTestApp(db);
    expect((await app.request("/api/sessions/dev-impl%40test-rig/resume-token", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: OTHER, reason: "pointed at another conversation" }),
    })).status).toBe(200);
    const bus = new EventBus(db);
    reconcile(bus, restoreReceipt(bus));
    expect(read(db).continuityOutcome).toBe("resumed");
    expect(read(db).conversationUnverified).toEqual({ since: "2026-07-01T00:00:20Z", detail: UNPROVEN });
  }));

  it.each([
    ["a Claude seat (its promotion already checks the recorded conversation)", (db: Database.Database) => { seedCodexSeat(db, { runtime: "claude-code" }); unprovenFailure(db); }],
    ["a fresh launch's failure (no conversation was requested)", (db: Database.Database) => { seedCodexSeat(db); unprovenFailure(db, { requestedResumeToken: null }); }],
    ["an earlier session's failure", (db: Database.Database) => { seedCodexSeat(db); unprovenFailure(db, { sessionId: "sess0" }); }],
    ["a failure at a later startup step, after a launch that proved its resume", (db: Database.Database) => { seedCodexSeat(db); unprovenFailure(db, { stage: "readiness_check" }); }],
    ["a session that isn't running", (db: Database.Database) => { seedCodexSeat(db, { sessionStatus: "exited" }); unprovenFailure(db); }],
    ["no startup failure at all (a proven resume)", (db: Database.Database) => { seedCodexSeat(db); }],
  ])("claims nothing for %s", (_name, seed) => withDb((db) => {
    seed(db);
    expect(read(db).conversationUnverified).toBeUndefined();
  })());
});

// A start that records whether its resume was only unproven decides the overlay for any
// runtime, and a later proof of that conversation settles the restore outcome, not only the overlay.
describe("an explicitly unproven resume, and its later proof", () => {
  /** The launch's own process: started after the session was registered (00:00:00) and before its failure (00:00:20). */
  const LAUNCHED = { pid: 101, startedAt: "2026-07-01T00:00:10Z", token: TOKEN };
  /** A restore receipt whose node result carries the start's mark, as restore records it. */
  function markedReceipt(bus: EventBus, resumeUnproven: boolean): number {
    const start = bus.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1", intendedRoster: [{ nodeId: "n1", logicalId: "dev.impl" }] } as never) as { seq: number };
    bus.emit({ type: "restore.completed", rigId: "rig-1", snapshotId: "s1", result: { snapshotId: "s1", preRestoreSnapshotId: null, rigResult: "partially_restored",
      nodes: [{ nodeId: "n1", logicalId: "dev.impl", status: "attention_required", ...(resumeUnproven ? { resumeUnproven: true } : {}) }], warnings: [] } } as never);
    return start.seq;
  }
  /** The restore owner's later-proof settle, on this database. */
  async function settler(db: Database.Database) {
    const { RestoreOrchestrator } = await import("../src/domain/restore-orchestrator.js");
    const orchestrator = Object.create(RestoreOrchestrator.prototype) as InstanceType<typeof RestoreOrchestrator>;
    Object.assign(orchestrator, { db, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db) });
    return orchestrator;
  }

  it("names a marked unproven Claude resume as unverified, before any promotion", withDb((db) => {
    seedCodexSeat(db, { runtime: "claude-code", startupStatus: "attention_required" });
    unprovenFailure(db, { resumeUnproven: true });
    expect(read(db).conversationUnverified).toMatchObject({ detail: UNPROVEN });
  }));

  it("names a marked unproven Codex resume as unverified while startup still reads attention", withDb((db) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    unprovenFailure(db, { resumeUnproven: true });
    expect(read(db).conversationUnverified).toBeDefined();
  }));

  it("never names a start marked as not unproven (a proven other conversation, or a gate) as unverified", withDb((db) => {
    seedCodexSeat(db);
    unprovenFailure(db, { resumeUnproven: false });
    expect(read(db).conversationUnverified).toBeUndefined();
  }));

  it("a later proof settles the restore outcome once: resumed, attention cleared, startup ready", withDb(async (db) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    unprovenFailure(db, { resumeUnproven: true });
    markedReceipt(new EventBus(db), true);
    expect(read(db).restoreOutcome).toBe("attention_required");
    const orchestrator = await settler(db);
    expect(orchestrator.settleUnprovenResume("sess1", LAUNCHED)).toBe(true);
    const entry = read(db);
    expect(entry.restoreOutcome).toBe("resumed");
    expect(entry.startupStatus).toBe("ready");
    expect(seatNeedsAttention(entry)).toBe(false);
    expect(orchestrator.settleUnprovenResume("sess1", LAUNCHED)).toBe(false);
    const cleared = db.prepare("SELECT payload FROM events WHERE type = 'seat.attention_cleared'").all();
    expect(cleared).toHaveLength(1);
  }));

  // The proof names the conversation read from the process. Only the launch's requested one settles it: the stored token
  // can change while the read is in flight, so a process showing another conversation leaves the label, whatever the
  // store says now, and a proof that names none settles nothing.
  it("a later proof settles only when the conversation read from the process is the launch's requested one", withDb(async (db) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    unprovenFailure(db, { resumeUnproven: true });
    markedReceipt(new EventBus(db), true);
    const orchestrator = await settler(db);
    expect(orchestrator.settleUnprovenResume("sess1", { ...LAUNCHED, token: `${TOKEN}-other` })).toBe(false);
    const { token: _token, ...unnamed } = LAUNCHED;
    expect(orchestrator.settleUnprovenResume("sess1", unnamed as never)).toBe(false);
    expect(read(db).conversationUnverified).toBeDefined();
    expect(read(db).startupStatus).toBe("attention_required");
    expect(orchestrator.settleUnprovenResume("sess1", LAUNCHED)).toBe(true);
    expect(read(db).conversationUnverified).toBeUndefined();
  }));

  // A single-seat or keep-alive launch records its attempt as the subset completion itself: a later proof of that attempt
  // clears "conversation unverified" as a full restore's does, not only the outcome and startup.
  it("a later proof of a subset launch's attempt clears the label, as for a full restore", withDb(async (db) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    unprovenFailure(db, { resumeUnproven: true });
    new EventBus(db).emit({ type: "restore.subset_completed", rigId: "rig-1", snapshotId: "s1", result: { snapshotId: "s1",
      nodes: [{ nodeId: "n1", logicalId: "dev.impl", status: "attention_required", resumeUnproven: true }], warnings: [] } } as never);
    const orchestrator = await settler(db);
    expect(orchestrator.settleUnprovenResume("sess1", LAUNCHED)).toBe(true);
    const entry = read(db);
    expect(entry.restoreOutcome).toBe("resumed");
    expect(entry.startupStatus).toBe("ready");
    expect(entry.conversationUnverified).toBeUndefined();
  }));

  // A later proof must match the node's current attempt: an older full restore's start doesn't stand in for a newer subset
  // launch of the same node, so a proof naming it leaves the newer launch's label; one naming the newer launch clears it.
  it.each([false, true])("later proof uses the newer subset attempt, not the older full attempt (current=%s)", (current) => withDb((db) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    const bus = new EventBus(db);
    const olderFull = markedReceipt(bus, true);
    unprovenFailure(db, { resumeUnproven: true });
    const subset = bus.emit({ type: "restore.subset_completed", rigId: "rig-1", snapshotId: "s2", result: { snapshotId: "s2",
      nodes: [{ nodeId: "n1", logicalId: "dev.impl", status: "attention_required", resumeUnproven: true }], warnings: [] } } as never) as { seq: number };
    expect(subset.seq).toBeGreaterThan(olderFull);
    expect(read(db).conversationUnverified).toBeDefined();
    bus.emit({ type: "restore.outcome_reconciled", rigId: "rig-1", nodeId: "n1", attemptId: current ? subset.seq : olderFull,
      from: "attention_required", to: "resumed", evidence: { source: "later_proof" } } as never);
    if (current) expect(read(db).conversationUnverified).toBeUndefined();
    else expect(read(db).conversationUnverified).toBeDefined();
  })());

  // A proof naming an older attempt is not this node's: it neither replaces the attempt later proofs are matched against nor
  // displaces the current reading. So stale then current clears, stale twice doesn't, and stale after current doesn't undo it.
  it.each([
    ["stale full, then the current subset", ["full", "subset"], false],
    ["stale full twice", ["full", "full"], true],
    ["the current subset, then stale full", ["subset", "full"], false],
  ] as const)("later proofs: %s", (_name, order, labelled) => withDb((db) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    const bus = new EventBus(db);
    const olderFull = markedReceipt(bus, true);
    unprovenFailure(db, { resumeUnproven: true });
    const subset = bus.emit({ type: "restore.subset_completed", rigId: "rig-1", snapshotId: "s2", result: { snapshotId: "s2",
      nodes: [{ nodeId: "n1", logicalId: "dev.impl", status: "attention_required", resumeUnproven: true }], warnings: [] } } as never) as { seq: number };
    for (const which of order) {
      bus.emit({ type: "restore.outcome_reconciled", rigId: "rig-1", nodeId: "n1", attemptId: which === "subset" ? subset.seq : olderFull,
        from: "attention_required", to: "resumed", evidence: { source: "later_proof" } } as never);
    }
    if (labelled) expect(read(db).conversationUnverified).toBeDefined();
    else expect(read(db).conversationUnverified).toBeUndefined();
  })());

  // The settle is proof of the requested conversation, whatever second it lands in: the status display drops "conversation
  // unverified" at once, not only after a later-second stamp.
  // A marked unproven resume clears only by the proof bound to the launch's own process: a later `resumable` stamp alone (written
  // before a capture that found nothing to bind) leaves the label, so it agrees with the restore outcome, still attention.
  it("a later stamp alone doesn't clear a marked unproven resume: the label stays while the outcome stays attention", withDb(async (db) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    unprovenFailure(db, { resumeUnproven: true });
    markedReceipt(new EventBus(db), true);
    db.prepare("UPDATE sessions SET resume_last_probe_status = 'resumable', resume_last_verified = datetime('now', '+5 seconds') WHERE id = 'sess1'").run();
    expect(read(db).restoreOutcome).toBe("attention_required");
    expect(read(db).conversationUnverified).toBeDefined();
  }));

  it("a later proof settled in the failure's own second clears 'conversation unverified' in the inventory too", withDb(async (db) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    unprovenFailure(db, { resumeUnproven: true });
    markedReceipt(new EventBus(db), true);
    expect(read(db).conversationUnverified).toBeDefined();
    expect((await settler(db)).settleUnprovenResume("sess1", LAUNCHED)).toBe(true);
    expect(read(db)).toMatchObject({ restoreOutcome: "resumed", startupStatus: "ready" });
    expect(read(db).conversationUnverified).toBeUndefined();
  }));

  it.each([
    ["a restore result without the mark (a real failure)", { receiptMark: false, startMark: true, token: TOKEN }],
    ["a start without the mark", { receiptMark: true, startMark: false, token: TOKEN }],
    ["a session whose token moved on from the one the start asked for", { receiptMark: true, startMark: true, token: OTHER }],
  ] as const)("settles nothing for %s", withDbEach(async (db, opts: { receiptMark: boolean; startMark: boolean; token: string }) => {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    db.prepare("UPDATE sessions SET resume_token = ? WHERE id = 'sess1'").run(opts.token);
    unprovenFailure(db, { resumeUnproven: opts.startMark });
    markedReceipt(new EventBus(db), opts.receiptMark);
    expect((await settler(db)).settleUnprovenResume("sess1", LAUNCHED)).toBe(false);
    expect(read(db).restoreOutcome).toBe("attention_required");
  }));

  /** The real refresher over a pane whose Codex process (pid 101, started `codexStart`) logged the stored thread. `panePids`
   *  answers the pane's process for each read in turn: the read before the thread, then the recheck after it. */
  async function refreshSettles(db: Database.Database, opts: { codexStart?: string; shellStart?: string; panePids?: number[];
    /** The tick's shared (cached) table the capture reads; the refresher's own lister answers the fresh recheck. */
    cachedRows?: unknown[]; freshChild?: number } = {}) {
    const orchestrator = await settler(db);
    const panes = [...(opts.panePids ?? [100, 100])];
    const rows = (child: number) => [{ pid: 100, ppid: 1, command: "-zsh", ...(opts.shellStart ? { startedAt: opts.shellStart } : {}) },
      { pid: child, ppid: 100, command: `codex resume ${TOKEN}`, startedAt: opts.codexStart ?? LAUNCHED.startedAt },
      { pid: 201, ppid: 200, command: `codex resume ${TOKEN}`, startedAt: LAUNCHED.startedAt }];
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry: new SessionRegistry(db),
      tmuxAdapter: { getPanePid: async () => panes.length > 1 ? panes.shift() : panes[0] } as never,
      listProcesses: () => rows(opts.freshChild ?? 101) as never,
      readCodexThreadIdByPid: (pid: number) => (pid === 101 ? TOKEN : undefined),
      sleep: async () => {}, log: () => {},
      onResumeProven: (sessionId, process) => { orchestrator.settleUnprovenResume(sessionId, process); },
      resumeProofWanted: (sessionId) => orchestrator.unprovenResumePending(sessionId),
    });
    await refresher.refresh([{ sessionId: "sess1", sessionName: "dev-impl@test-rig", nodeId: "n1", runtime: "codex", resumeToken: TOKEN }] as never,
      { fillNullOnly: true, ...(opts.cachedRows ? { listProcesses: async () => opts.cachedRows as never } : {}) });
  }
  function unprovenRestore(db: Database.Database) {
    seedCodexSeat(db, { startupStatus: "attention_required" });
    unprovenFailure(db, { resumeUnproven: true });
    markedReceipt(new EventBus(db), true);
  }

  it("the snapshot refresher's match in Codex's own records settles it, end to end, for the launch's own process", withDb(async (db) => {
    unprovenRestore(db);
    await refreshSettles(db);
    expect(read(db).restoreOutcome).toBe("resumed");
    expect(read(db).conversationUnverified).toBeUndefined();
  }));

  // The proof is bound to the launch it clears.
  it("settles nothing when the pane's process changes during the awaited thread read (the proof is still stamped)", withDb(async (db) => {
    unprovenRestore(db);
    await refreshSettles(db, { panePids: [100, 200] });
    expect(read(db).restoreOutcome).toBe("attention_required");
    expect((db.prepare("SELECT resume_last_probe_status AS s FROM sessions WHERE id = 'sess1'").get() as { s: string }).s).toBe("resumable");
  }));

  it("settles nothing for a process that started after the launch's own failure record", withDb(async (db) => {
    unprovenRestore(db);
    await refreshSettles(db, { codexStart: "2026-07-01T00:05:00Z" });
    expect(read(db).restoreOutcome).toBe("attention_required");
  }));

  // The recheck reads the table afresh, not the tick's cached one it is checking.
  it("settles nothing when the fresh recheck finds another child under the pane than the tick's cached table showed", withDb(async (db) => {
    unprovenRestore(db);
    const cached = [{ pid: 100, ppid: 1, command: "-zsh" }, { pid: 101, ppid: 100, command: `codex resume ${TOKEN}`, startedAt: LAUNCHED.startedAt }];
    await refreshSettles(db, { cachedRows: cached, freshChild: 301 });
    expect(read(db).restoreOutcome).toBe("attention_required");
  }));

  // A launch kept while it was still starting can start its Codex after the failure record, in the shell
  // it was kept in; a shell that started after the record isn't the launch's.
  it.each([
    ["under the pane's shell that ran before the failure record", { shellStart: "2026-07-01T00:00:01Z", outcome: "resumed" }],
    ["under a shell that started after the failure record", { shellStart: "2026-07-01T00:04:00Z", outcome: "attention_required" }],
  ] as const)("a Codex that started after the failure record settles only %s", withDbEach(async (db, opts: { shellStart: string; outcome: string }) => {
    unprovenRestore(db);
    await refreshSettles(db, { codexStart: "2026-07-01T00:05:00Z", shellStart: opts.shellStart });
    expect(read(db).restoreOutcome).toBe(opts.outcome);
  }));

  // A launch that recorded its process needs the proof's pid too.
  it("a proof without a pid doesn't match a launch that recorded one", withDb(async (db) => {
    unprovenRestore(db);
    db.prepare("UPDATE sessions SET resume_launch_process = ? WHERE id = 'sess1'")
      .run(JSON.stringify({ token: TOKEN, pid: LAUNCHED.pid, startedAt: LAUNCHED.startedAt }));
    expect((await settler(db)).settleUnprovenResume("sess1", { startedAt: LAUNCHED.startedAt })).toBe(false);
    expect((await settler(db)).settleUnprovenResume("sess1", LAUNCHED)).toBe(true);
  }));

  it("settles nothing when the launch recorded a different process for this token", withDb(async (db) => {
    unprovenRestore(db);
    db.prepare("UPDATE sessions SET resume_launch_process = ? WHERE id = 'sess1'")
      .run(JSON.stringify({ token: TOKEN, pid: 99, startedAt: "2026-07-01T00:00:05Z" }));
    expect((await settler(db)).settleUnprovenResume("sess1", LAUNCHED)).toBe(false);
    db.prepare("UPDATE sessions SET resume_launch_process = ? WHERE id = 'sess1'")
      .run(JSON.stringify({ token: TOKEN, pid: LAUNCHED.pid, startedAt: LAUNCHED.startedAt }));
    expect((await settler(db)).settleUnprovenResume("sess1", LAUNCHED)).toBe(true);
  }));
});
