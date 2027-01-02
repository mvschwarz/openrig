import { readRestorePoolState, SeatPoolSlotsRepository } from "../src/domain/seat-pool-slots.js";
import { describe, it, expect, vi } from "vitest";
import { buildRestorePlanPreview, withFreshStartupSelection, collectPreviewSessionRows, type PreviewSessionRow, type RestorePermissionSeat } from "../src/domain/restore-plan-preview.js";
import type { RigWithRelations, Snapshot } from "../src/domain/types.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { planRestorePermission } from "../src/domain/permission-account.js";

// OPR.0.4.3.20 FR-6 — restore-plan per-seat token state (read-only forecast).

function rigWith(nodes: Array<{ id: string; logicalId: string; runtime: string | null }>): RigWithRelations {
  return {
    rig: { id: "rig-1", name: "test-rig" },
    nodes: nodes.map((n) => ({ id: n.id, logicalId: n.logicalId, runtime: n.runtime })),
    edges: [],
  } as unknown as RigWithRelations;
}

function row(nodeId: string, over: Partial<PreviewSessionRow> = {}): PreviewSessionRow {
  return {
    nodeId,
    id: "s-" + nodeId,
    restorePolicy: "resume_if_possible",
    resumeType: "claude_id",
    resumeToken: "tok",
    resumeProvenance: "adoption",
    resumeLastVerified: null,
    resumeLastProbeStatus: null,
    status: "running",
    ...over,
  };
}

const NOW = Date.parse("2026-07-02T12:00:00Z");
const FRESH = "2026-07-02 11:59:00"; // 1 min ago (< 1h threshold)
const OLD = "2026-07-02 10:00:00";   // 2h ago (> 1h threshold)

describe("FR-6 restore-plan token state", () => {
  it.each([
    ["claude-code", "claude_id", false, "resume-original"],
    ["claude-code", "claude_name", false, "resume-original"],
    ["codex", "codex_id", false, "resume-original"],
    ["codex", "codex_last", false, "resume-original"],
    ["pi", "pi_session_file", false, "resume-original"],
    ["omp", "omp_session_file", false, "resume-original"],
    ["stub", "stub_id", false, "resume-original"],
    ["stub", "stub_session", false, "resume-original"],
    ["claude-code", "codex_id", false, "resume-original"],
    ["codex", "claude_id", false, "resume-original"],
    ["pi", "omp_session_file", false, "resume-original"],
    ["omp", "pi_session_file", false, "resume-original"],
    ["claude-code", "codex_id", true, "fresh-primed"],
  ])("forecasts %s with %s and fresh=%s as %s", (runtime, resumeType, fresh, action) => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime }]);
    const forecast = buildRestorePlanPreview(rig, null, [row("n1", { resumeType })], fresh ? ["a"] : undefined);
    expect(forecast.nodes[0]!.intendedAction).toBe(action);
  });

  it.each([false, true])("saved startup mismatch refuses even with fresh=%s", (fresh) => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const rows = [row("n1", { resumeType: "codex_id" })];
    const snapshot = { id: "snap", kind: "manual", createdAt: "now", data: {
      sessions: rows, activeSessionIdByNode: { n1: "s-n1" },
      nodeStartupContext: { n1: { runtime: "codex" } },
    } } as unknown as Snapshot;
    const result = buildRestorePlanPreview(rig, snapshot, rows, fresh ? ["a"] : undefined).nodes[0]!;
    expect(result.intendedAction).toBe("awaiting-decision");
    expect(result.reason).toBe("No session was started for this seat. Restore a snapshot whose saved startup runtime matches the seat's current runtime.");
  });

  it.each([undefined, null, { runtime: null }, { runtime: "claude-code" }])("does not refuse legacy token with missing, unknown, or matching startup context: %j", (context) => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const rows = [row("n1", { resumeType: "codex_id" })];
    const snapshot = { id: "snap", kind: "manual", createdAt: "now", data: {
      sessions: rows, activeSessionIdByNode: { n1: "s-n1" }, nodeStartupContext: { n1: context },
    } } as unknown as Snapshot;
    expect(buildRestorePlanPreview(rig, snapshot, rows).nodes[0]!.intendedAction).toBe("resume-original");
  });

  it.each([
    [false, false, "tok"], [true, false, "tok"],
    [false, true, "tok"], [true, true, "tok"],
    [false, false, null], [true, false, null],
    [false, true, null], [true, true, null],
  ])("regrown snapshot history stays visible and mismatch is not fresh-able: fresh=%s legacy=%s token=%s", (fresh, legacy, token) => {
    const rig = rigWith([{ id: "new-node", logicalId: "a", runtime: "codex" }]);
    const rows = [row("old-node", { resumeToken: token })];
    const data = {
      nodes: [{ id: "old-node", logicalId: "a", runtime: "claude-code" }], sessions: rows,
      nodeStartupContext: { "old-node": { runtime: "claude-code" } },
      ...(legacy ? {} : { activeSessionIdByNode: { "old-node": "s-old-node" } }),
    };
    const snapshot = { id: "snap", kind: "manual", createdAt: "now", data } as unknown as Snapshot;
    expect(buildRestorePlanPreview(rig, snapshot, rows, fresh ? ["a"] : undefined).nodes[0]).toMatchObject({
      hasHistory: true, intendedAction: "awaiting-decision", freshRequired: false,
    });
  });

  it.each([false, true])("same-ID mismatch does not suggest fresh for a missing token, fresh=%s", (fresh) => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "codex" }]);
    const rows = [row("n1", { resumeToken: null })];
    const snapshot = { id: "snap", kind: "manual", createdAt: "now", data: {
      sessions: rows, nodeStartupContext: { n1: { runtime: "claude-code" } },
    } } as unknown as Snapshot;
    expect(buildRestorePlanPreview(rig, snapshot, rows, fresh ? ["a"] : undefined).nodes[0]).toMatchObject({
      hasHistory: true, tokenState: "missing", intendedAction: "awaiting-decision", freshRequired: false,
    });
  });

  it.each([false, true])("forecasts a seat joined with rig attach as an external CLI as leave-attached, as restore leaves it, with fresh=%s", (fresh) => {
    const rig = {
      rig: { id: "rig-1", name: "test-rig" },
      nodes: [{ id: "n1", logicalId: "desk", runtime: "claude-code", binding: { attachmentType: "external_cli", externalSessionName: "desk-app@test-rig" } }],
      edges: [],
    } as unknown as RigWithRelations;
    const node = buildRestorePlanPreview(rig, null, [row("n1", { resumeType: null, resumeToken: null })], fresh ? ["desk"] : undefined).nodes[0]!;
    expect(node).toMatchObject({ intendedAction: "leave-attached", freshRequired: false });
    expect(node.reason).toContain("rig unclaim desk-app@test-rig");
    expect(node.runtimePrompt).toBeUndefined();
  });

  it("forecasts a seat whose stored kind is neither tmux nor external CLI on OpenRig's own path, as restore takes it today", () => {
    const rig = {
      rig: { id: "rig-1", name: "test-rig" },
      nodes: [{ id: "n1", logicalId: "desk", runtime: "claude-code", binding: { attachmentType: "herdr", externalSessionName: null } }],
      edges: [],
    } as unknown as RigWithRelations;
    const node = buildRestorePlanPreview(rig, null, [row("n1", { resumeType: null, resumeToken: null })]).nodes[0]!;
    expect(node.intendedAction).not.toBe("leave-attached");
  });

  it("explicit fresh preview reports added/removed startup paths without changing saved context", async () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "codex" }]);
    const file = (path: string) => ({ path, absolutePath: `/spec/${path}`, ownerRoot: "/spec", deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const] });
    const snapshot = { id: "s", data: { sessions: [row("n1")], nodes: [{ id: "n1", logicalId: "a" }], nodeStartupContext: { n1: {
      runtime: "codex", resolvedStartupFiles: [file("old.md")], projectionEntries: [], startupActions: [],
    } } } } as unknown as Snapshot;
    const original = structuredClone(snapshot);
    const preview = buildRestorePlanPreview(rig, snapshot, [row("n1")], ["a"]);
    const resolve = vi.fn(async () => ({ ok: true as const, files: [file("new.md")], guidance: [], actions: [] }));
    const db = { prepare: vi.fn(() => { throw Error("must use snapshot"); }) };
    const out = await withFreshStartupSelection(preview, rig, snapshot, resolve, db as any, ["a"]);
    expect(out.nodes[0].startupSelection).toEqual({ source: "current", added: ["/spec/new.md"], removed: ["/spec/old.md"], warnings: [] });
    expect(snapshot).toEqual(original);
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it("presents a never-occupied current seat as new, without a history warning", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "codex" }]);
    const result = buildRestorePlanPreview(rig, null, []).nodes[0]!;
    expect(result).toMatchObject({ hasHistory: false, intendedAction: "fresh-primed" });
    expect(result.reason).toBeUndefined();
  });
  it("honors explicit snapshot occupant state over the legacy relation", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const rows = [row("n1")];
    const snapshot = { id: "snap", kind: "manual", createdAt: "now", data: {
      sessions: rows, activeSessionIdByNode: { n1: "s-n1" },
      activeOccupantsByNode: { n1: { kind: "ambiguous", candidateIds: ["s-n1", "other"] } },
    } } as unknown as Snapshot;
    const result = buildRestorePlanPreview(rig, snapshot, rows).nodes[0]!;
    expect(result.intendedAction).toBe("awaiting-decision");
    expect(result.freshRequired).toBe(false);
    expect(result.reason).toContain("multiple live occupant");
  });
  it("missing: no token → freshRequired, --fresh would be needed", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeToken: null, resumeType: null, resumeProvenance: null })], undefined, NOW);
    expect(p.nodes[0]!.tokenState).toBe("missing");
    expect(p.nodes[0]!.freshRequired).toBe(true);
    expect(p.mutated).toBe(false);
  });

  it("starts a seat declared fresh, whatever its Pi session file holds (#5224)", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "pi" }]);
    const rows = [row("n1", { restorePolicy: "relaunch_fresh", resumeType: null, resumeToken: null })];
    const result = buildRestorePlanPreview(rig, null, rows, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      () => ({ written: true, record: null }));
    expect(result.nodes[0]!.intendedAction).toBe("fresh-primed");
  });

  it.each(["relaunch_fresh", "resume_if_possible"] as const)("tokenless declaration decides whether fresh is required (%s)", policy => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    rig.nodes[0]!.restorePolicy = policy;
    const preview = buildRestorePlanPreview(rig, null, [row("n1", { resumeToken: null, resumeType: null,
      resumeProvenance: null, restorePolicy: "resume_if_possible" })], undefined, NOW);
    expect(preview.nodes[0]).toMatchObject({ tokenState: "missing", freshRequired: policy === "resume_if_possible",
      intendedAction: policy === "relaunch_fresh" ? "fresh-primed" : "awaiting-decision" });
    expect(preview.mutated).toBe(false);
  });

  it("forecasts a tokenless Pi occupant's written session file as restore does: resumed, not a decision (#5224)", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "pi" }, { id: "n2", logicalId: "b", runtime: "pi" }]);
    const tokenless = { resumeToken: null, resumeType: null, resumeProvenance: null };
    const written = vi.fn((occupant: PreviewSessionRow, runtime: string | null) =>
      ({ written: occupant.nodeId === "n1" && runtime === "pi", record: null }));
    const preview = buildRestorePlanPreview(rig, null, [row("n1", tokenless), row("n2", tokenless)], undefined, NOW,
      {}, undefined, undefined, undefined, undefined, written);
    expect(preview.nodes[0]).toMatchObject({ intendedAction: "resume-original", freshRequired: false,
      reason: expect.stringContaining("session file Pi wrote") });
    // No evidence: restore's own rule, as before.
    expect(preview.nodes[1]).toMatchObject({ intendedAction: "awaiting-decision", freshRequired: true });
    expect(written).toHaveBeenCalledWith(expect.objectContaining({ id: "s-n1" }), "pi");
  });

  it("unverified: a present token that was never probed", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: null, resumeLastProbeStatus: null })], undefined, NOW);
    expect(p.nodes[0]!.tokenState).toBe("unverified");
    expect(p.nodes[0]!.freshRequired).toBe(false);
  });

  it("degrades malformed saved verification metadata to unverified without changing valid token rules", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "codex" }]);
    const malformed = buildRestorePlanPreview(rig, null, [row("n1", { resumeType: "codex_id",
      resumeLastProbeStatus: "resumable", resumeLastVerified: 123 as never })]);
    expect(malformed.nodes[0]).toMatchObject({ intendedAction: "resume-original", tokenState: "unverified" });
  });

  it("present: probe resumable + verified within the freshness threshold", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: FRESH, resumeLastProbeStatus: "resumable" })], undefined, NOW);
    expect(p.nodes[0]!.tokenState).toBe("present");
    expect(p.nodes[0]!.provenance).toBe("adoption");
    expect(p.nodes[0]!.lastVerified).toBe(FRESH);
    // Claude is resumed by its conversation's id, so no session list is forecast for it.
    expect(p.nodes[0]!.runtimePrompt).toBeUndefined();
  });

  // THE survival-critical case (§2.4): a present token whose last probe returned
  // not_resumable (e.g. a rolled Claude adoption token FR-4 leaves present) MUST
  // render `stale`, NEVER `missing` or only `--fresh required`.
  it("stale (failed probe): present + not_resumable renders STALE, not missing", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: FRESH, resumeLastProbeStatus: "not_resumable" })], undefined, NOW);
    expect(p.nodes[0]!.tokenState).toBe("stale");
    expect(p.nodes[0]!.tokenState).not.toBe("missing");
    expect(p.nodes[0]!.freshRequired).toBe(false); // still has a token to try
  });

  it("stale (age): a resumable token verified past the threshold renders STALE", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: OLD, resumeLastProbeStatus: "resumable" })], undefined, NOW);
    expect(p.nodes[0]!.tokenState).toBe("stale");
  });

  it("stale (age): an already-zoned ISO last-verified stamp is aged too, not skipped as unparseable", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeLastVerified: "2026-07-02T10:00:00.000Z", resumeLastProbeStatus: "resumable" })], undefined, NOW);
    expect(p.nodes[0]!.tokenState).toBe("stale");
  });

  it("codex runtime prompt surfaced for a resumable Codex seat", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "codex" }]);
    const p = buildRestorePlanPreview(rig, null, [row("n1", { resumeType: "codex_id", resumeLastProbeStatus: "resumable", resumeLastVerified: FRESH })], undefined, NOW);
    expect(p.nodes[0]!.runtimePrompt).toMatch(/Codex auth/);
  });

  it("read-only: mutated stays false across all seat states", () => {
    const rig = rigWith([
      { id: "n1", logicalId: "a", runtime: "claude-code" },
      { id: "n2", logicalId: "b", runtime: "codex" },
    ]);
    const p = buildRestorePlanPreview(rig, null, [
      row("n1", { resumeToken: null }),
      row("n2", { resumeLastProbeStatus: "not_resumable" }),
    ], undefined, NOW);
    expect(p.mutated).toBe(false);
    expect(p.nodes).toHaveLength(2);
  });

  it("degrades: a snapshot session serialized pre-45 (no freshness fields) → unverified, no crash", () => {
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
    // Simulate an old snapshot row lacking the FR-6 fields entirely.
    const legacy = { nodeId: "n1", id: "s-n1", restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: "tok", status: "running" } as unknown as PreviewSessionRow;
    const p = buildRestorePlanPreview(rig, null, [legacy], undefined, NOW);
    expect(p.nodes[0]!.tokenState).toBe("unverified");
  });
});

// End-to-end LIVE path (the primary FR-6 survival proof): DB stamping → the live
// SELECT (collectPreviewSessionRows) → the plan surfaces stale-present, WHILE running.
describe("FR-6 live path — DB → collectPreviewSessionRows → plan state", () => {
  it("a present token marked not_resumable surfaces as STALE in the live plan (not missing)", () => {
    const db = createFullTestDb();
    db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-1", "t");
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES (?,?,?,?,?)").run("n1", "rig-1", "a", "worker", "claude-code");
    const reg = new SessionRegistry(db);
    const s = reg.registerSession("n1", "r01-a");
    reg.updateStatus(s.id, "running");
    reg.updateResumeToken(s.id, "claude_id", "tok-1", "adoption"); // stamps verified + resumable
    reg.markResumeProbeResult(s.id, "not_resumable");              // mark stale, keep the token
    const rig = { rig: { id: "rig-1", name: "t" }, nodes: [{ id: "n1", logicalId: "a", runtime: "claude-code" }], edges: [] } as unknown as RigWithRelations;
    const rows = collectPreviewSessionRows(db, rig, null);
    const r = rows.find((x) => x.nodeId === "n1")!;
    // the live SELECT carries provenance + freshness columns from the DB
    expect(r.resumeToken).toBe("tok-1");
    expect(r.resumeProvenance).toBe("adoption");
    expect(r.resumeLastProbeStatus).toBe("not_resumable");
    expect(r.resumeLastVerified).not.toBeNull();
    // and the plan surfaces it as stale-present (survives, not nulled)
    const p = buildRestorePlanPreview(rig, null, rows);
    expect(p.nodes[0]!.tokenState).toBe("stale");
    expect(p.mutated).toBe(false);
    db.close();
  });
});

describe("restore plan permission per seat", () => {
  const snapshotOf = (nodes: Array<{ id: string; logicalId: string; runtime: string; podId: string | null }>, startup: Record<string, { runtime: string }>) =>
    ({ id: "snap", kind: "manual", createdAt: "now", data: {
      nodes, sessions: [row("n1")], activeSessionIdByNode: { n1: "s-n1" }, nodeStartupContext: startup,
    } } as unknown as Snapshot);

  it("asks for each seat restore launches, with the facts restore reads from the snapshot, and none for an attached seat", () => {
    const rig = rigWith([{ id: "n1", logicalId: "dev.impl", runtime: "claude-code" }, { id: "n2", logicalId: "dev.qa", runtime: "codex" },
      { id: "n3", logicalId: "dev.old", runtime: "claude-code" }]);
    (rig.nodes[1] as unknown as { binding: unknown }).binding = { attachmentType: "external_cli", externalSessionName: "qa-cli", tmuxSession: null };
    const snapshot = snapshotOf([{ id: "n1", logicalId: "dev.impl", runtime: "claude-code", podId: "pod-1" },
      { id: "n2", logicalId: "dev.qa", runtime: "codex", podId: "pod-1" }, { id: "n3", logicalId: "dev.old", runtime: "claude-code", podId: null }],
    { n1: { runtime: "codex" } });
    const seen: RestorePermissionSeat[] = [];
    const preview = buildRestorePlanPreview(rig, snapshot, [row("n1")], undefined, NOW, {}, undefined, (seat) => {
      seen.push(seat);
      return { basis: "unknown", runtime: seat.runtime, summary: `planned ${seat.logicalId}` };
    });
    // n1's saved startup context names Codex while it runs Claude now: restore stops for that decision before launch
    // (restoreRuntimeCompatibilityError), so its seat carries restore's own reason, and the plan awaits the decision.
    expect(preview.nodes[0]).toMatchObject({ intendedAction: "awaiting-decision" });
    expect(seen).toEqual([
      { nodeId: "n1", logicalId: "dev.impl", seat: "dev-impl@test-rig", runtime: "codex", podAware: true, startupContext: true,
        runtimeError: "No session was started for this seat. Restore a snapshot whose saved startup runtime matches the seat's current runtime." },
      { nodeId: "n3", logicalId: "dev.old", seat: "dev-old@test-rig", runtime: "claude-code", podAware: false, startupContext: false },
    ]);
    expect(preview.nodes.map((n) => n.permission?.summary)).toEqual(["planned dev.impl", undefined, "planned dev.old"]);
  });

  it("plans a live Claude seat whose saved startup runtime is Codex as unknown with restore's reason, beside its awaiting decision", () => {
    const rig = rigWith([{ id: "n1", logicalId: "dev.impl", runtime: "claude-code" }]);
    const snapshot = snapshotOf([{ id: "n1", logicalId: "dev.impl", runtime: "codex", podId: "pod-1" }], { n1: { runtime: "codex" } });
    const db = createFullTestDb();
    try {
      // The same planner `rig up --existing --plan` passes; no explicit choice is stored for the seat.
      const preview = buildRestorePlanPreview(rig, snapshot, [row("n1")], undefined, NOW, {}, undefined,
        (seat) => planRestorePermission(db, { ...seat, restorePosture: () => "floor" }));
      expect(preview.nodes[0]).toMatchObject({ intendedAction: "awaiting-decision", permission: { basis: "unknown" } });
      expect(preview.nodes[0]!.permission!.summary).toContain("restore stops for a runtime decision before it starts this seat.");
      expect(preview.nodes[0]!.permission!.summary).not.toContain("On restore");
    } finally { db.close(); }
  });

  it("carries no permission when the caller doesn't plan one, so the other plan callers are unchanged", () => {
    const rig = rigWith([{ id: "n1", logicalId: "dev.impl", runtime: "claude-code" }]);
    const preview = buildRestorePlanPreview(rig, snapshotOf([{ id: "n1", logicalId: "dev.impl", runtime: "claude-code", podId: "pod-1" }], {}), [row("n1")], undefined, NOW);
    expect(preview.nodes[0]).not.toHaveProperty("permission");
  });

  it("leaves the path facts unset for a seat no saved snapshot names", () => {
    const rig = rigWith([{ id: "n1", logicalId: "dev.impl", runtime: "claude-code" }]);
    const seen: RestorePermissionSeat[] = [];
    buildRestorePlanPreview(rig, null, [row("n1")], undefined, NOW, {}, undefined, (seat) => { seen.push(seat); return { basis: "unknown", runtime: null, summary: "x" }; });
    expect(seen).toEqual([{ nodeId: "n1", logicalId: "dev.impl", seat: "dev-impl@test-rig", runtime: "claude-code" }]);
  });
});

describe("whole-rig drained pool forecast", () => {
  it.each([false, true])("keeps a drained logical identity down across node replacement, with fresh=%s", fresh => {
    const rig = rigWith([{ id: "new-node", logicalId: "a", runtime: "claude-code" }]);
    const rows = [row("old-node")];
    const snapshot = { id: "snap", kind: "manual", createdAt: "now", data: {
      nodes: [{ id: "old-node", logicalId: "a", runtime: "claude-code" }],
      sessions: rows, activeSessionIdByNode: { "old-node": "s-old-node" },
    } } as unknown as Snapshot;
    const pool = { drainedByLogicalId: new Map([["a", "new-node"]]), warnings: [] };
    const permission = vi.fn();
    const forecast = buildRestorePlanPreview(rig, snapshot, rows, fresh ? ["a"] : undefined, NOW, {}, undefined, permission, pool).nodes[0]!;
    expect(forecast).toMatchObject({ logicalId: "a", intendedAction: "kept-down", freshRequired: false, reason: "drained pool agent, not started" });
    expect(forecast.runtimePrompt).toBeUndefined();
    expect(permission).not.toHaveBeenCalled();
    // Explicit single-seat history forecasts do not supply the whole-rig pool observation.
    expect(buildRestorePlanPreview(rig, snapshot, rows, fresh ? ["a"] : undefined).nodes[0]!.intendedAction).toBe(fresh ? "fresh-primed" : "resume-original");
  });

  it("pool read failure retains the ordinary-seat forecast and apply's warning", () => {
    const db = createFullTestDb();
    const read = vi.spyOn(SeatPoolSlotsRepository.prototype, "isDrainedPoolNode").mockImplementation(() => { throw new Error("fixture read failed"); });
    try {
      const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "claude-code" }]);
      const pool = readRestorePoolState(db, rig.nodes);
      const plan = buildRestorePlanPreview(rig, null, [row("n1")], undefined, NOW, {}, undefined, undefined, pool);
      expect(plan.nodes[0]!.intendedAction).toBe("resume-original");
      expect(plan.warnings).toEqual(["Restore: the seat pool read failed for a (fixture read failed); restore treats it as ordinary seats."]);
    } finally { read.mockRestore(); db.close(); }
  });
});

describe("#5224 the preview's conversation record line", () => {
  const tokenless = { resumeToken: null, resumeType: null, resumeProvenance: null };
  const today = "Prior occupant has no usable native resume identity. No session will be started without a fresh-start decision.";
  const preview = (runtime: string, over: Partial<PreviewSessionRow>, record: "known-unused" | "used" | "unknown" | null, rig = rigWith([{ id: "n1", logicalId: "a", runtime }])) =>
    buildRestorePlanPreview(rig, null, [row("n1", over)], undefined, NOW, {}, undefined, undefined, undefined, undefined,
      () => ({ written: false, record })).nodes[0]!;

  it.each([["known-unused", "unused"], ["used", "used"], ["unknown", "unknown"]] as const)("adds a %s record after today's reason", (answer, word) => {
    const node = preview("pi", tokenless, answer);
    expect(node.intendedAction).toBe("awaiting-decision");
    expect(node.reason).toBe(`${today} Conversation record: ${word}.`);
  });

  it("leaves the reason as it is when there is no record to state", () => {
    expect(preview("claude-code", tokenless, null).reason).toBe(today);
  });

  it("adds nothing for a seat with a token or an attached seat", () => {
    expect(preview("pi", {}, "known-unused").reason ?? "").not.toContain("Conversation record");
    const rig = rigWith([{ id: "n1", logicalId: "a", runtime: "pi" }]);
    (rig.nodes[0] as { binding?: unknown }).binding = { attachmentType: "external_cli", externalSessionName: "x" };
    expect(preview("pi", tokenless, "known-unused", rig).reason).not.toContain("Conversation record");
  });

  it.each([
    ["a runtime mismatch", { activeSessionIdByNode: { n1: "s-n1" }, nodeStartupContext: { n1: { runtime: "claude-code" } } }],
    ["an ambiguous occupant", { activeOccupantsByNode: { n1: { kind: "ambiguous", candidateIds: ["s-n1", "other"] } } }],
  ])("adds nothing for %s", (_name, data) => {
    const rows = [row("n1", tokenless)];
    const snapshot = { id: "snap", kind: "manual", createdAt: "now", data: { sessions: rows, ...data } } as unknown as Snapshot;
    const node = buildRestorePlanPreview(rigWith([{ id: "n1", logicalId: "a", runtime: "pi" }]), snapshot, rows, undefined, NOW, {}, undefined, undefined, undefined, undefined,
      () => ({ written: false, record: "known-unused" })).nodes[0]!;
    expect(node.intendedAction).toBe("awaiting-decision");
    expect(node.reason).not.toContain("Conversation record");
  });

  it("adds nothing for a seat restore keeps down", () => {
    const node = buildRestorePlanPreview(rigWith([{ id: "n1", logicalId: "a", runtime: "pi" }]), null, [row("n1", tokenless)], undefined, NOW, {}, undefined, undefined, undefined,
      new Set(["n1"]), () => ({ written: false, record: "known-unused" })).nodes[0]!;
    expect(node.reason ?? "").not.toContain("Conversation record");
    expect(node.intendedAction).not.toBe("awaiting-decision");
  });
});
