import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { deriveRestoreAttemptReceipt } from "../src/domain/restore-attempt-receipt.js";

describe("deriveRestoreAttemptReceipt", () => {
  let db: Database.Database;
  let events: EventBus;

  beforeEach(() => {
    db = createFullTestDb();
    events = new EventBus(db);
  });

  afterEach(() => db.close());

  it("preserves the original partial result while deriving operator-completed intended-set truth", () => {
    const started = events.emit({
      type: "restore.started",
      rigId: "rig-1",
      snapshotId: "snap-manual",
      snapshotSelection: {
        snapshotId: "snap-manual",
        kind: "manual",
        createdAt: "2026-09-04 00:00:00",
        ageMs: 1000,
        mode: "explicit",
        rationale: "operator selected this exact restore-usable snapshot",
        newerUsableAlternative: null,
      },
      intendedRoster: [
        { nodeId: "n1", logicalId: "lead" },
        { nodeId: "n2", logicalId: "worker" },
      ],
      excludedNodes: [{ nodeId: "old", logicalId: "historical", reason: "historical_not_in_intended_roster" }],
    });
    events.emit({
      type: "restore.completed",
      rigId: "rig-1",
      snapshotId: "snap-manual",
      result: {
        snapshotId: "snap-manual",
        preRestoreSnapshotId: "pre",
        rigResult: "partially_restored",
        nodes: [
          { nodeId: "n1", logicalId: "lead", status: "resumed" },
          { nodeId: "n2", logicalId: "worker", status: "attention_required" },
        ],
        warnings: ["Startup submission unverified in lead@fixture: capture unavailable"],
      },
    });
    events.emit({
      type: "restore.outcome_reconciled",
      rigId: "rig-1",
      nodeId: "n2",
      attemptId: started.seq,
      from: "attention_required",
      to: "operator_recovered",
      evidence: { tmux: true, fgProcess: "codex", resumeTokenUsed: true, paneState: "usable" },
    });

    const receipt = deriveRestoreAttemptReceipt(db, "rig-1", started.seq);

    expect(receipt.ok).toBe(true);
    if (!receipt.ok) return;
    expect(receipt.originalResult.warnings).toEqual(["Startup submission unverified in lead@fixture: capture unavailable"]);
    expect(receipt.originalResult.rigResult).toBe("partially_restored");
    expect(receipt.originalResult.nodes[1]!.status).toBe("attention_required");
    expect(receipt.reconciliations).toHaveLength(1);
    expect(receipt.currentNodes[1]!.status).toBe("operator_recovered");
    expect(receipt.unresolvedIntendedSeats).toEqual([]);
    expect(receipt.currentIntendedSetVerdict).toBe("fully_restored");
    expect(receipt.excludedNodes).toEqual([expect.objectContaining({ logicalId: "historical" })]);
  });

  // A later proof of an unproven resume settles to `resumed` (evidence source later_proof), never an operator recovery,
  // and the receipt says what each reconciliation recorded, beside an operator recovery on another node.
  it("names a later proof's settle as resumed, beside an operator recovery", () => {
    const started = events.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1",
      intendedRoster: [{ nodeId: "n1", logicalId: "lead" }, { nodeId: "n2", logicalId: "worker" }] });
    events.emit({ type: "restore.completed", rigId: "rig-1", snapshotId: "s1", result: { snapshotId: "s1", preRestoreSnapshotId: null,
      rigResult: "partially_restored", warnings: [], nodes: [
        { nodeId: "n1", logicalId: "lead", status: "attention_required", resumeUnproven: true },
        { nodeId: "n2", logicalId: "worker", status: "attention_required" },
      ] } });
    events.emit({ type: "restore.outcome_reconciled", rigId: "rig-1", nodeId: "n1", attemptId: started.seq,
      from: "attention_required", to: "resumed", evidence: { source: "later_proof", kind: "resumable_stamp" } });
    events.emit({ type: "restore.outcome_reconciled", rigId: "rig-1", nodeId: "n2", attemptId: started.seq,
      from: "attention_required", to: "operator_recovered", evidence: { tmux: true, fgProcess: "codex", resumeTokenUsed: true, paneState: "usable" } });

    const receipt = deriveRestoreAttemptReceipt(db, "rig-1", started.seq);

    expect(receipt.ok).toBe(true);
    if (!receipt.ok) return;
    expect(receipt.reconciliations.map((r) => [r.nodeId, r.to])).toEqual([["n1", "resumed"], ["n2", "operator_recovered"]]);
    expect(receipt.currentNodes.map((n) => [n.nodeId, n.status])).toEqual([["n1", "resumed"], ["n2", "operator_recovered"]]);
    expect(receipt.unresolvedIntendedSeats).toEqual([]);
  });

  it("does not let a later attempt supply this attempt's completion", () => {
    const first = events.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1" });
    events.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s2" });
    events.emit({
      type: "restore.completed",
      rigId: "rig-1",
      snapshotId: "s2",
      result: { snapshotId: "s2", preRestoreSnapshotId: null, rigResult: "fully_restored", nodes: [], warnings: [] },
    });

    expect(deriveRestoreAttemptReceipt(db, "rig-1", first.seq)).toMatchObject({ ok: false, code: "attempt_incomplete" });
  });

  it("keeps an intended seat with no node result visible as unresolved", () => {
    const started = events.emit({
      type: "restore.started",
      rigId: "rig-1",
      snapshotId: "s1",
      intendedRoster: [{ nodeId: "n1", logicalId: "lead" }],
    });
    events.emit({
      type: "restore.completed",
      rigId: "rig-1",
      snapshotId: "s1",
      result: { snapshotId: "s1", preRestoreSnapshotId: null, rigResult: "fully_restored", nodes: [], warnings: [] },
    });

    const receipt = deriveRestoreAttemptReceipt(db, "rig-1", started.seq);

    expect(receipt.ok).toBe(true);
    if (!receipt.ok) return;
    expect(receipt.currentIntendedSetVerdict).toBe("failed");
    expect(receipt.unresolvedIntendedSeats).toEqual([
      expect.objectContaining({ nodeId: "n1", logicalId: "lead", status: "failed" }),
    ]);
  });
  it.each(["missing correspondence", "wrong logical seat", "unknown intended id", "duplicate intended", "duplicate launched"])(
    "does not infer a recreated seat from an unbound outcome: %s", (mode) => {
      const events = new EventBus(db);
      const started = events.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1",
        intendedRoster: [{ nodeId: "saved", logicalId: "worker" }, { nodeId: "other", logicalId: "other" }] });
      const mapped = { nodeId: "live", logicalId: "worker", status: "attention_required" as const,
        ...(mode === "missing correspondence" ? {} : { intendedNodeId: mode === "unknown intended id" ? "unknown" : "saved" }) };
      const nodes = mode === "duplicate intended" ? [mapped, { ...mapped, nodeId: "second-live" }]
        : mode === "duplicate launched" ? [mapped, { ...mapped, intendedNodeId: "other", logicalId: "other" }]
        : [{ ...mapped, ...(mode === "wrong logical seat" ? { logicalId: "other" } : {}) }];
      events.emit({ type: "restore.completed", rigId: "rig-1", snapshotId: "s1",
        result: { snapshotId: "s1", preRestoreSnapshotId: null, rigResult: "partially_restored", nodes, warnings: [] } });
      events.emit({ type: "restore.outcome_reconciled", rigId: "rig-1", nodeId: "live", attemptId: started.seq,
        from: "attention_required", to: "operator_recovered", evidence: { tmux: true, fgProcess: "claude", resumeTokenUsed: true, paneState: "usable" } });
      const receipt = deriveRestoreAttemptReceipt(db, "rig-1", started.seq);
      expect(receipt.ok).toBe(true);
      if (!receipt.ok) return;
      expect(receipt.reconciliations).toEqual([]);
      expect(receipt.currentNodes).toEqual([
        expect.objectContaining({ nodeId: "saved", status: "failed" }), expect.objectContaining({ nodeId: "other", status: "failed" }),
      ]);
    },
  );


  // A seat a restore left in place (its session was live) has its own outcome: not launched on purpose, so not a failure.
  // The receipt keeps it out of the current nodes and the unresolved seats, and names it.
  describe("a seat left in place", () => {
    const leftInPlace = [{ nodeId: "n1", logicalId: "lead", sessionName: "lead@fixture", reason: "its session is live, so restore left it as it is" }];
    it("beside a resumed peer: the peer's outcome is the verdict, and the seat isn't unresolved", () => {
      const started = events.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1",
        intendedRoster: [{ nodeId: "n1", logicalId: "lead" }, { nodeId: "n2", logicalId: "worker" }] });
      events.emit({ type: "restore.completed", rigId: "rig-1", snapshotId: "s1", result: { snapshotId: "s1", preRestoreSnapshotId: "pre",
        rigResult: "fully_restored", nodes: [{ nodeId: "n2", logicalId: "worker", status: "resumed" }], warnings: [], leftInPlace } });
      const receipt = deriveRestoreAttemptReceipt(db, "rig-1", started.seq);
      expect(receipt.ok).toBe(true);
      if (!receipt.ok) return;
      expect(receipt.currentNodes.map((node) => node.logicalId)).toEqual(["worker"]);
      expect(receipt.unresolvedIntendedSeats).toEqual([]);
      expect(receipt.currentIntendedSetVerdict).toBe("fully_restored");
      expect(receipt.leftInPlace).toEqual(leftInPlace);
    });
    it("when every seat was left in place: the attempt's own verdict stands, nothing unresolved", () => {
      const started = events.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1", intendedRoster: [{ nodeId: "n1", logicalId: "lead" }] });
      events.emit({ type: "restore.completed", rigId: "rig-1", snapshotId: "s1", result: { snapshotId: "s1", preRestoreSnapshotId: "pre",
        rigResult: "fully_restored", nodes: [], warnings: ["Restore: nothing needed restoring: every seat has a live session, left as it is."], leftInPlace } });
      const receipt = deriveRestoreAttemptReceipt(db, "rig-1", started.seq);
      expect(receipt.ok).toBe(true);
      if (!receipt.ok) return;
      expect(receipt.currentNodes).toEqual([]);
      expect(receipt.unresolvedIntendedSeats).toEqual([]);
      expect(receipt.currentIntendedSetVerdict).toBe("fully_restored");
    });
  });

  // A seat a restore left down without starting (it changed under its lease through the last lease choice) has its own
  // record: not the "no outcome recorded" failure, still unresolved, and the restore's partial verdict stands.
  describe("a seat left down without a start", () => {
    it.each(["ended", "probe_failed", "guard_refused"] as const)("(%s) beside a resumed peer: named, unresolved, and the verdict stays partial", (reason) => {
      const notStarted = [{ nodeId: "n1", logicalId: "lead", reason }];
      const started = events.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1",
        intendedRoster: [{ nodeId: "n1", logicalId: "lead" }, { nodeId: "n2", logicalId: "worker" }] });
      events.emit({ type: "restore.completed", rigId: "rig-1", snapshotId: "s1", result: { snapshotId: "s1", preRestoreSnapshotId: "pre",
        rigResult: "partially_restored", nodes: [{ nodeId: "n2", logicalId: "worker", status: "resumed" }], warnings: [], notStarted } });
      const receipt = deriveRestoreAttemptReceipt(db, "rig-1", started.seq);
      expect(receipt.ok).toBe(true);
      if (!receipt.ok) return;
      expect(receipt.currentNodes.map((node) => node.logicalId)).toEqual(["worker"]);
      expect(receipt.currentNodes.some((node) => node.error === "No restore outcome was recorded for this intended seat.")).toBe(false);
      expect(receipt.notStarted).toEqual(notStarted);
      expect(receipt.currentIntendedSetVerdict).toBe("partially_restored");
    });
    it("as the only seat: the restore's partial verdict stands, not failed", () => {
      const started = events.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1", intendedRoster: [{ nodeId: "n1", logicalId: "lead" }] });
      events.emit({ type: "restore.completed", rigId: "rig-1", snapshotId: "s1", result: { snapshotId: "s1", preRestoreSnapshotId: "pre",
        rigResult: "partially_restored", nodes: [], warnings: [], notStarted: [{ nodeId: "n1", logicalId: "lead", reason: "ended" }] } });
      const receipt = deriveRestoreAttemptReceipt(db, "rig-1", started.seq);
      expect(receipt.ok).toBe(true);
      if (!receipt.ok) return;
      expect(receipt.currentNodes).toEqual([]);
      expect(receipt.currentIntendedSetVerdict).toBe("partially_restored");
    });
    it("an older attempt without the field reads as before: the seat with no outcome is the failed placeholder", () => {
      const started = events.emit({ type: "restore.started", rigId: "rig-1", snapshotId: "s1", intendedRoster: [{ nodeId: "n1", logicalId: "lead" }] });
      events.emit({ type: "restore.completed", rigId: "rig-1", snapshotId: "s1", result: { snapshotId: "s1", preRestoreSnapshotId: "pre",
        rigResult: "partially_restored", nodes: [], warnings: [] } });
      const receipt = deriveRestoreAttemptReceipt(db, "rig-1", started.seq);
      expect(receipt.ok).toBe(true);
      if (!receipt.ok) return;
      expect(receipt.unresolvedIntendedSeats).toEqual([expect.objectContaining({ logicalId: "lead", status: "failed" })]);
      expect(receipt.notStarted).toEqual([]);
    });
  });
});
