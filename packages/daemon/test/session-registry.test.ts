import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { resumeMetadataSchema } from "../src/db/migrations/006_resume_metadata.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { externalCliAttachmentSchema } from "../src/db/migrations/019_external_cli_attachment.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { launchFenceVerdict } from "../src/domain/claude-launch-fence.js";
import { createFullTestDb } from "./helpers/test-app.js";

function setupDb(): Database.Database {
  return createFullTestDb();
}

function seedRig(db: Database.Database) {
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(
    "rig-1",
    "test-rig"
  );
  db.prepare(
    "INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES (?, ?, ?, ?, ?)"
  ).run("node-1", "rig-1", "dev1-impl", "worker", "claude-code");
  db.prepare(
    "INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES (?, ?, ?, ?, ?)"
  ).run("node-2", "rig-1", "dev1-qa", "qa", "codex");
}

describe("SessionRegistry", () => {
  let db: Database.Database;
  let registry: SessionRegistry;

  beforeEach(() => {
    db = setupDb();
    registry = new SessionRegistry(db);
    seedRig(db);
  });

  it.each(["relaunch_fresh", "checkpoint_only", "resume_if_possible", null])("new registrations retain declared restore policy %s", policy => {
    db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = 'node-1'").run(policy);
    expect(registry.registerSession("node-1", "r99-worker").restorePolicy).toBe(policy ?? "resume_if_possible");
    expect(registry.registerClaimedSession("node-1", "adopted-worker").restorePolicy).toBe(policy ?? "resume_if_possible");
  });

  afterEach(() => {
    db.close();
  });

  it("registerSession persists and returns typed Session", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");
    expect(session.id).toBeDefined();
    expect(typeof session.id).toBe("string");
    expect(session.nodeId).toBe("node-1");
    expect(session.sessionName).toBe("r01-dev1-impl");
    expect(session.status).toBe("unknown");
    expect(session.createdAt).toBeDefined();
  });

  it("#2895 (a): senderIsSendable follows rig send's own resolution", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    expect(registry.senderIsSendable("r01-dev1-impl")).toBe(true);
    expect(registry.senderIsSendable("planner@global")).toBe(false);
    // A three-part origin is a cross-host sender; rig send forwards it, so it stays sendable.
    expect(registry.senderIsSendable("dev@rig@other-host")).toBe(true);
  });

  it("registerSession with invalid nodeId throws", () => {
    expect(() =>
      registry.registerSession("nonexistent", "r01-dev1-impl")
    ).toThrow();
  });

  it("registerSession accepts r01-orchestrator (valid under relaxed pattern)", () => {
    expect(() =>
      registry.registerSession("node-1", "r01-orchestrator")
    ).not.toThrow();
  });

  it("registerSession rejects invalid session name (no rNN- prefix)", () => {
    expect(() =>
      registry.registerSession("node-1", "random-session-name")
    ).toThrow(/session name/i);

    expect(() =>
      registry.registerSession("node-1", "my-tmux-session")
    ).toThrow(/session name/i);

    // Missing rNN- prefix
    expect(() =>
      registry.registerSession("node-1", "orchestrator")
    ).toThrow(/session name/i);

    // Valid names should not throw
    expect(() =>
      registry.registerSession("node-2", "r01-dev1-impl")
    ).not.toThrow();
  });

  // NS-T04: updateResumeToken
  it("updateResumeToken persists type and token", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");
    registry.updateResumeToken(session.id, "claude_id", "abc-123-def");

    const sessions = registry.getSessionsForRig("rig-1");
    const updated = sessions.find((s) => s.id === session.id);
    expect(updated!.resumeType).toBe("claude_id");
    expect(updated!.resumeToken).toBe("abc-123-def");
  });

  it("recordResumeAttempt preserves unverified lineage without certifying it", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");

    expect(registry.recordResumeAttempt(session.id, " claude_id ", " attempted-token ")).toBe(true);

    const updated = registry.getSessionsForRig("rig-1").find((s) => s.id === session.id)!;
    expect(updated.resumeType).toBe("claude_id");
    expect(updated.resumeToken).toBe("attempted-token");
    expect(updated.resumeProvenance).toBeNull();
    expect(updated.resumeLastVerified).toBeNull();
    expect(updated.resumeLastProbeStatus).toBeNull();
  });

  it("recordResumeAttempt does not overwrite stronger live evidence", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");
    registry.updateResumeToken(session.id, "codex_id", "hook-token", "hook");

    expect(registry.recordResumeAttempt(session.id, "codex_id", "attempted-token")).toBe(false);

    const updated = registry.getSessionsForRig("rig-1").find((s) => s.id === session.id)!;
    expect(updated.resumeToken).toBe("hook-token");
    expect(updated.resumeProvenance).toBe("hook");
    expect(updated.resumeLastVerified).not.toBeNull();
    expect(updated.resumeLastProbeStatus).toBe("resumable");
  });

  // OPR.0.4.0.22 — operator/attested provenance OUTRANKS hook + scrape.
  function provenanceOf(sessionId: string): string | null {
    const row = db.prepare("SELECT resume_provenance FROM sessions WHERE id = ?").get(sessionId) as { resume_provenance: string | null } | undefined;
    return row?.resume_provenance ?? null;
  }
  function tokenOf(sessionId: string): string | null {
    const row = db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(sessionId) as { resume_token: string | null } | undefined;
    return row?.resume_token ?? null;
  }

  it("operator provenance overwrites an existing hook token", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "hook-tok", "hook");
    registry.updateResumeToken(s.id, "claude_id", "operator-tok", "operator");
    expect(tokenOf(s.id)).toBe("operator-tok");
    expect(provenanceOf(s.id)).toBe("operator");
  });

  it("operator provenance overwrites an existing scrape token", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "scrape-tok", "scrape");
    registry.updateResumeToken(s.id, "claude_id", "operator-tok", "operator");
    expect(tokenOf(s.id)).toBe("operator-tok");
    expect(provenanceOf(s.id)).toBe("operator");
  });

  it("a hook write does NOT clobber an existing operator token (operator outranks hook)", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "operator-tok", "operator");
    registry.updateResumeToken(s.id, "claude_id", "hook-tok", "hook");
    expect(tokenOf(s.id)).toBe("operator-tok");
    expect(provenanceOf(s.id)).toBe("operator");
  });

  it("a scrape write does NOT clobber an existing operator token", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "operator-tok", "operator");
    registry.updateResumeToken(s.id, "claude_id", "scrape-tok", "scrape");
    expect(tokenOf(s.id)).toBe("operator-tok");
    expect(provenanceOf(s.id)).toBe("operator");
  });

  it("preserves the existing rule: scrape does NOT clobber hook", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "hook-tok", "hook");
    registry.updateResumeToken(s.id, "claude_id", "scrape-tok", "scrape");
    expect(tokenOf(s.id)).toBe("hook-tok");
    expect(provenanceOf(s.id)).toBe("hook");
  });

  // OPR.0.4.3.20 FR-6 — verification freshness stamping + mark-stale-not-clear.
  function verifiedOf(sessionId: string): string | null {
    const row = db.prepare("SELECT resume_last_verified FROM sessions WHERE id = ?").get(sessionId) as { resume_last_verified: string | null } | undefined;
    return row?.resume_last_verified ?? null;
  }
  function probeStatusOf(sessionId: string): string | null {
    const row = db.prepare("SELECT resume_last_probe_status FROM sessions WHERE id = ?").get(sessionId) as { resume_last_probe_status: string | null } | undefined;
    return row?.resume_last_probe_status ?? null;
  }

  it("FR-6: updateResumeToken stamps last_verified + probe_status=resumable on write", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    expect(verifiedOf(s.id)).toBeNull();
    registry.updateResumeToken(s.id, "claude_id", "tok-1", "adoption");
    expect(verifiedOf(s.id)).not.toBeNull();
    expect(probeStatusOf(s.id)).toBe("resumable");
  });

  it("FR-6: equal-value refresh re-verifies a token previously marked stale", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "tok-1", "hook");
    registry.markResumeProbeResult(s.id, "not_resumable");
    expect(probeStatusOf(s.id)).toBe("not_resumable");
    // Same token value, same rank — the write still runs and re-verifies freshness.
    registry.updateResumeToken(s.id, "claude_id", "tok-1", "hook");
    expect(tokenOf(s.id)).toBe("tok-1");
    expect(probeStatusOf(s.id)).toBe("resumable");
  });

  it("FR-6: markResumeProbeResult(not_resumable) marks stale WITHOUT clearing the token", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "tok-1", "adoption");
    registry.markResumeProbeResult(s.id, "not_resumable");
    expect(tokenOf(s.id)).toBe("tok-1");          // survival-critical: token SURVIVES (§2.1b)
    expect(probeStatusOf(s.id)).toBe("not_resumable");
    expect(provenanceOf(s.id)).toBe("adoption");  // provenance preserved
  });

  it("FR-6: markResumeProbeResult(inconclusive) marks stale; a later resumable stamps verified", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "tok-1", "hook");
    registry.markResumeProbeResult(s.id, "inconclusive");
    expect(probeStatusOf(s.id)).toBe("inconclusive");
    registry.markResumeProbeResult(s.id, "resumable");
    expect(probeStatusOf(s.id)).toBe("resumable");
    expect(verifiedOf(s.id)).not.toBeNull();
    expect(tokenOf(s.id)).toBe("tok-1");
  });

  it("FR-6: clearResumeToken nulls the freshness columns too", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "tok-1", "adoption");
    registry.clearResumeToken(s.id);
    expect(tokenOf(s.id)).toBeNull();
    expect(verifiedOf(s.id)).toBeNull();
    expect(probeStatusOf(s.id)).toBeNull();
  });

  // OPR.0.4.3.20 FR-3 — the `adoption` rung: scrape < adoption < hook < operator.
  it("adoption overwrites an existing scrape token (adoption outranks scrape)", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "codex_id", "scrape-tok", "scrape");
    registry.updateResumeToken(s.id, "codex_id", "adoption-tok", "adoption");
    expect(tokenOf(s.id)).toBe("adoption-tok");
    expect(provenanceOf(s.id)).toBe("adoption");
  });

  it("a hook self-report REFRESHES an adoption token (hook outranks adoption — freshest live token wins)", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "codex_id", "adoption-tok", "adoption");
    registry.updateResumeToken(s.id, "codex_id", "hook-tok", "hook");
    expect(tokenOf(s.id)).toBe("hook-tok");
    expect(provenanceOf(s.id)).toBe("hook");
  });

  it("an adoption write does NOT clobber an existing hook token", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "codex_id", "hook-tok", "hook");
    registry.updateResumeToken(s.id, "codex_id", "adoption-tok", "adoption");
    expect(tokenOf(s.id)).toBe("hook-tok");
    expect(provenanceOf(s.id)).toBe("hook");
  });

  it("an adoption write does NOT clobber an existing operator token", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "claude_id", "operator-tok", "operator");
    registry.updateResumeToken(s.id, "claude_id", "adoption-tok", "adoption");
    expect(tokenOf(s.id)).toBe("operator-tok");
    expect(provenanceOf(s.id)).toBe("operator");
  });

  it("adoption refreshes an equal-rank adoption token (equal rank overwrites — idempotent re-capture)", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "codex_id", "adoption-tok-1", "adoption");
    registry.updateResumeToken(s.id, "codex_id", "adoption-tok-2", "adoption");
    expect(tokenOf(s.id)).toBe("adoption-tok-2");
    expect(provenanceOf(s.id)).toBe("adoption");
  });

  // OPR.0.4.3.20 FR-3 — validity-before-rank guard: an empty/whitespace token
  // is a SKIP, never a write, and can never clobber a valid stored token even
  // from a higher-provenance source ("flakiness = missing = no-write").
  it("an empty token is a no-op write (leaves an existing valid token untouched, even from a higher provenance)", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "codex_id", "adoption-tok", "adoption");
    registry.updateResumeToken(s.id, "codex_id", "", "operator"); // higher provenance, but empty
    expect(tokenOf(s.id)).toBe("adoption-tok");
    expect(provenanceOf(s.id)).toBe("adoption");
  });

  it("a whitespace-only token is a no-op write", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "codex_id", "hook-tok", "hook");
    registry.updateResumeToken(s.id, "codex_id", "   ", "hook");
    expect(tokenOf(s.id)).toBe("hook-tok");
  });

  it("an empty token never populates a fresh (null) session", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    registry.updateResumeToken(s.id, "codex_id", "", "adoption");
    expect(tokenOf(s.id)).toBeNull();
    expect(provenanceOf(s.id)).toBeNull();
  });

  // OPR.0.4.3.20 FR-3 — updateResumeToken reports whether it actually wrote, so
  // the adoption-capture audit event never falsely claims a captured write when
  // the provenance guard refused it.
  it("updateResumeToken returns true on a real write, false on a rank-blocked no-op", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    expect(registry.updateResumeToken(s.id, "codex_id", "adoption-tok", "adoption")).toBe(true);
    expect(registry.updateResumeToken(s.id, "codex_id", "hook-tok", "hook")).toBe(true); // hook > adoption
    expect(registry.updateResumeToken(s.id, "codex_id", "adoption-tok-2", "adoption")).toBe(false); // refused
    expect(tokenOf(s.id)).toBe("hook-tok");
  });

  it("updateResumeToken returns false on an empty/whitespace-token no-op", () => {
    const s = registry.registerSession("node-1", "dev-impl@test-rig");
    expect(registry.updateResumeToken(s.id, "codex_id", "", "adoption")).toBe(false);
    registry.updateResumeToken(s.id, "codex_id", "hook-tok", "hook");
    expect(registry.updateResumeToken(s.id, "codex_id", "   ", "hook")).toBe(false);
  });

  it("clearResumeToken clears stored resume metadata", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");
    registry.updateResumeToken(session.id, "claude_id", "abc-123-def");

    registry.clearResumeToken(session.id);

    const sessions = registry.getSessionsForRig("rig-1");
    const updated = sessions.find((s) => s.id === session.id);
    expect(updated!.resumeType).toBeNull();
    expect(updated!.resumeToken).toBeNull();
  });

  it("registerSession accepts canonical session name with @", () => {
    const session = registry.registerSession("node-1", "dev-impl@auth-feats");
    expect(session.sessionName).toBe("dev-impl@auth-feats");
    expect(session.nodeId).toBe("node-1");
  });

  it("updateStatus changes status", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");
    registry.updateStatus(session.id, "running");

    const rows = db
      .prepare("SELECT status FROM sessions WHERE id = ?")
      .get(session.id) as { status: string };
    expect(rows.status).toBe("running");
  });

  it("markDetached sets status to detached", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");
    registry.updateStatus(session.id, "running");
    registry.markDetached(session.id);

    const row = db
      .prepare("SELECT status FROM sessions WHERE id = ?")
      .get(session.id) as { status: string };
    expect(row.status).toBe("detached");
  });

  it("getSessionsForRig returns all sessions across nodes in rig", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    registry.registerSession("node-2", "r01-dev1-qa");

    const sessions = registry.getSessionsForRig("rig-1");
    expect(sessions).toHaveLength(2);
    const names = sessions.map((s) => s.sessionName);
    expect(names).toContain("r01-dev1-impl");
    expect(names).toContain("r01-dev1-qa");
  });

  it("getSessionsForRig preserves insertion order for timestamp ties with the session indexes installed", () => {
    const indexes = db.prepare("PRAGMA index_list(sessions)").all() as { name: string }[];
    expect(indexes.map((index) => index.name)).toContain("idx_sessions_node_latest_id");
    const insert = db.prepare("INSERT INTO sessions(id, node_id, session_name, created_at) VALUES (?, ?, ?, ?)");
    // Non-monotonic ids distinguish insertion order from either id ordering.
    insert.run("m-first", "node-1", "first@rig", "2026-01-02");
    insert.run("z-second", "node-1", "second@rig", "2026-01-02");
    insert.run("a-third", "node-1", "third@rig", "2026-01-02");
    insert.run("n-fourth", "node-2", "fourth@rig", "2026-01-02");
    // Timestamp remains the primary order even when this row was inserted last.
    insert.run("earlier", "node-2", "earlier@rig", "2026-01-01");

    expect(registry.getSessionsForRig("rig-1").map((session) => session.id)).toEqual([
      "earlier", "m-first", "z-second", "a-third", "n-fourth",
    ]);
  });

  it("getBindingForNode returns null when unbound", () => {
    const binding = registry.getBindingForNode("node-1");
    expect(binding).toBeNull();
  });

  it("updateBinding inserts new binding, returns typed Binding", () => {
    const binding = registry.updateBinding("node-1", {
      tmuxSession: "r01-dev1-impl",
    });
    expect(binding.id).toBeDefined();
    expect(binding.nodeId).toBe("node-1");
    expect(binding.tmuxSession).toBe("r01-dev1-impl");
    expect(binding.cmuxSurface).toBeNull();
  });

  it("updateBinding partial update preserves existing fields", () => {
    // First: set tmux fields
    registry.updateBinding("node-1", {
      tmuxSession: "r01-dev1-impl",
      tmuxWindow: "0",
      tmuxPane: "%1",
    });

    // Second: set cmux fields only — tmux fields must survive
    const updated = registry.updateBinding("node-1", {
      cmuxWorkspace: "review",
      cmuxSurface: "surface-42",
    });

    expect(updated.tmuxSession).toBe("r01-dev1-impl");
    expect(updated.tmuxWindow).toBe("0");
    expect(updated.tmuxPane).toBe("%1");
    expect(updated.cmuxWorkspace).toBe("review");
    expect(updated.cmuxSurface).toBe("surface-42");
  });

  it("updateBinding keeps exactly one row per node after multiple upserts", () => {
    registry.updateBinding("node-1", { tmuxSession: "r01-dev1-impl" });
    registry.updateBinding("node-1", { cmuxSurface: "surface-42" });
    registry.updateBinding("node-1", { tmuxPane: "%3" });

    const rows = db
      .prepare("SELECT * FROM bindings WHERE node_id = ?")
      .all("node-1");
    expect(rows).toHaveLength(1);
  });

  // -- P2-T02b: Resume metadata mapping --

  it("registerSession returns session with default resume metadata", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");
    expect(session.resumeType).toBeNull();
    expect(session.resumeToken).toBeNull();
    expect(session.restorePolicy).toBe("resume_if_possible");
  });

  it("getSessionsForRig returns populated resume metadata after update", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");
    db.prepare(
      "UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?"
    ).run("claude_name", "my-session", "checkpoint_only", session.id);

    const sessions = registry.getSessionsForRig("rig-1");
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.resumeType).toBe("claude_name");
    expect(sessions[0]!.resumeToken).toBe("my-session");
    expect(sessions[0]!.restorePolicy).toBe("checkpoint_only");
  });

  // -- P2-T07: Stale-state repair methods --

  it("clearBinding removes binding row for node", () => {
    registry.updateBinding("node-1", { tmuxSession: "r01-dev1-impl" });
    expect(registry.getBindingForNode("node-1")).not.toBeNull();

    registry.clearBinding("node-1");
    expect(registry.getBindingForNode("node-1")).toBeNull();
  });

  it("markSuperseded sets session status to 'superseded'", () => {
    const session = registry.registerSession("node-1", "r01-dev1-impl");
    registry.updateStatus(session.id, "running");

    registry.markSuperseded(session.id);

    const sessions = registry.getSessionsForRig("rig-1");
    expect(sessions[0]!.status).toBe("superseded");
  });
});

// GHOST-STAGE atom-B (P12 3548d8eb) — the occupant-generation TENURE ledger. A sessions row is a
// REGISTRATION; the tenure is minted per OCCUPANT GENERATION at the register verbs, callers declare
// kind, and a RELAUNCH (same native session) is a CONTINUATION (no new generation).
describe("SessionRegistry — atom-B occupant tenures", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  beforeEach(() => {
    db = createFullTestDb();
    registry = new SessionRegistry(db);
    seedRig(db);
  });
  afterEach(() => { db.close(); });

  it("registerSession mints an INITIAL generation-1 tenure; currentOccupantTenure returns it", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    const t = registry.currentOccupantTenure("node-1");
    expect(t).not.toBeNull();
    expect(t!.generationOrdinal).toBe(1);
    expect(t!.kind).toBe("initial");
    expect(t!.generationUuid).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("registerClaimedSession declares kind; successive registers on a node increment the generation ordinal", () => {
    registry.registerSession("node-1", "r01-dev1-impl"); // gen 1, initial
    registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover"); // gen 2, handover
    const t = registry.currentOccupantTenure("node-1");
    expect(t!.generationOrdinal).toBe(2);
    expect(t!.kind).toBe("handover");
    const rows = db.prepare("SELECT generation_uuid FROM occupant_tenures WHERE node_id = ?").all("node-1") as { generation_uuid: string }[];
    expect(new Set(rows.map((r) => r.generation_uuid)).size).toBe(2); // unique per generation
  });

  it("RELAUNCH is a CONTINUATION: the same native session id re-mints nothing (same generation)", () => {
    const first = registry.mintOccupantTenure("node-1", "initial", "native-abc");
    const relaunch = registry.mintOccupantTenure("node-1", "initial", "native-abc"); // same native = relaunch
    expect(relaunch.generationUuid).toBe(first.generationUuid); // continuation, not a new generation
    expect(relaunch.generationOrdinal).toBe(first.generationOrdinal);
    expect((db.prepare("SELECT COUNT(*) AS c FROM occupant_tenures WHERE node_id = ?").get("node-1") as { c: number }).c).toBe(1);
  });

  it("a NEW native session id mints the NEXT generation", () => {
    const g1 = registry.mintOccupantTenure("node-1", "initial", "native-abc");
    const g2 = registry.mintOccupantTenure("node-1", "handover", "native-xyz"); // different native = new occupant
    expect(g2.generationOrdinal).toBe(g1.generationOrdinal + 1);
    expect(g2.generationUuid).not.toBe(g1.generationUuid);
  });

  it("ordinals are per-node; a node with no tenure returns null", () => {
    registry.mintOccupantTenure("node-1", "initial");
    registry.mintOccupantTenure("node-1", "handover");
    registry.mintOccupantTenure("node-2", "initial");
    expect(registry.currentOccupantTenure("node-1")!.generationOrdinal).toBe(2);
    expect(registry.currentOccupantTenure("node-2")!.generationOrdinal).toBe(1);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES ('node-3','rig-1','dev1-x','worker','claude-code')").run();
    expect(registry.currentOccupantTenure("node-3")).toBeNull();
  });
});

// A failed tenure mint must not leave the previous occupant's generation reading as current. The registration
// still succeeds (a handover completes, as upstream pins), but the node's generation reads as UNKNOWN (null)
// until a later registration mints. The row is inserted marked and a successful mint clears it, so a failed
// mint needs no second write. Only a db without the ledger (pre-060) registers with no mark.
describe("SessionRegistry — tenure mint failure with the ledger present", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let warn: ReturnType<typeof vi.spyOn>;
  const failMints = () => db.exec(
    "CREATE TRIGGER fail_mint BEFORE INSERT ON occupant_tenures BEGIN SELECT RAISE(ABORT, 'mint refused'); END;",
  );
  const sessionCount = () => (db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE node_id = 'node-1'").get() as { c: number }).c;
  beforeEach(() => {
    db = createFullTestDb();
    registry = new SessionRegistry(db);
    seedRig(db);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => { warn.mockRestore(); db.close(); });

  it.each(["registerSession", "registerClaimedSession"] as const)(
    "%s still registers, marks the session, and the generation reads as unknown, not the previous one", (verb) => {
      registry.registerSession("node-1", "r01-dev1-impl");
      expect(registry.currentOccupantTenure("node-1")).not.toBeNull();
      failMints();
      const s = verb === "registerSession"
        ? registry.registerSession("node-1", "r01-dev1-impl", "fresh")
        : registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
      expect(sessionCount()).toBe(2);
      expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(s.id) as { u: number }).u).toBe(1);
      expect(registry.currentOccupantTenure("node-1")).toBeNull();
      expect(registry.currentOccupantGenerationForSession("r01-dev1-impl")).toBeNull();
    });

  it("the next successful registration mints and the generation is known again", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    failMints();
    registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
    db.exec("DROP TRIGGER fail_mint");
    registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
    expect(registry.currentOccupantTenure("node-1")).toMatchObject({ generationOrdinal: 2, kind: "handover" });
  });

  it("a failed mint needs no second write: registration succeeds even when every write to the mark fails", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    failMints();
    db.exec("CREATE TRIGGER fail_mark BEFORE UPDATE OF occupant_tenure_unknown ON sessions BEGIN SELECT RAISE(ABORT, 'mark refused'); END;");
    const s = registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
    expect(sessionCount()).toBe(2);
    expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(s.id) as { u: number }).u).toBe(1);
    expect(registry.currentOccupantTenure("node-1")).toBeNull();
    // Inside a caller's own transaction the registration commits too.
    db.transaction(() => {
      const t = registry.registerSession("node-1", "r01-dev1-impl", "fresh");
      registry.updateStatus(t.id, "running");
    })();
    expect(sessionCount()).toBe(3);
  });

  it("a successful mint clears the mark; a failed clear leaves it (unknown) and never fails the registration", () => {
    const first = registry.registerSession("node-1", "r01-dev1-impl");
    expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(first.id) as { u: number }).u).toBe(0);
    db.exec("CREATE TRIGGER fail_clear BEFORE UPDATE OF occupant_tenure_unknown ON sessions BEGIN SELECT RAISE(ABORT, 'clear refused'); END;");
    const s = registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
    expect(sessionCount()).toBe(2);
    expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(s.id) as { u: number }).u).toBe(1);
    expect(registry.currentOccupantTenure("node-1")).toBeNull();
  });

  it("a reserved generation that is already the node's newest tenure is not unknown (handover recovery)", () => {
    const gen = "11111111-2222-4333-8444-555555555555";
    registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover", gen);
    // Re-registration carrying the same reserved generation: the mint fails on generation_uuid UNIQUE.
    const again = registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover", gen);
    expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(again.id) as { u: number }).u).toBe(0);
    expect(registry.currentOccupantTenure("node-1")).toMatchObject({ generationUuid: gen, generationOrdinal: 1 });
    expect(warn).not.toHaveBeenCalled();
  });

  it("a reserved generation in the ledger that is NOT the newest tenure stays unknown", () => {
    const gen = "11111111-2222-4333-8444-555555555555";
    registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover", gen);
    registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover"); // a newer generation
    const stale = registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover", gen);
    expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(stale.id) as { u: number }).u).toBe(1);
    expect(registry.currentOccupantTenure("node-1")).toBeNull();
  });

  it("a mark that can't be READ on a migrated schema is an error: not unknown, not 'no tenure', not the previous generation", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("newest_session_mark")) throw new Error("disk I/O error");
      return prepare(sql);
    }) as typeof db.prepare);
    try {
      expect(() => registry.currentOccupantTenure("node-1")).toThrow("disk I/O error");
    } finally {
      spy.mockRestore();
    }
    expect(registry.currentOccupantTenure("node-1")).not.toBeNull();
  });

  /** Registers once with every statement containing `probe` (other than an INSERT) throwing, as a schema read on a failing disk would. */
  function registerWithProbeError(probe: string) {
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes(probe) && !sql.includes("INSERT")
        && (probe !== "sqlite_master" || sql.includes("occupant_tenures"))) throw new Error("disk I/O error");
      return prepare(sql);
    }) as typeof db.prepare);
    try {
      return registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
    } finally {
      spy.mockRestore();
    }
  }

  it("a COLUMN probe that errors inserts without the column; a failed mint then marks the row, so the generation is unknown", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    failMints();
    const s = registerWithProbeError("pragma_table_info");
    expect(sessionCount()).toBe(2);
    // The INSERT never named the column, but it exists here: the failed mint marks the row after the fact (#4405 review).
    expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(s.id) as { u: number }).u).toBe(1);
    expect(registry.currentOccupantTenure("node-1")).toBeNull();
  });

  it("a COLUMN probe that errors and a SUCCESSFUL mint leave the row unmarked: its own tenure is current", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    const s = registerWithProbeError("pragma_table_info");
    expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(s.id) as { u: number }).u).toBe(0);
    expect(registry.currentOccupantTenure("node-1")).toMatchObject({ generationOrdinal: 2 });
  });

  it("a COLUMN probe that errors and a failed mint on a pre-209 schema still register (the late mark has no column)", () => {
    db.exec("ALTER TABLE sessions DROP COLUMN occupant_tenure_unknown");
    registry.registerSession("node-1", "r01-dev1-impl");
    failMints();
    expect(() => registerWithProbeError("pragma_table_info")).not.toThrow();
    expect(sessionCount()).toBe(2);
  });

  it("a COLUMN probe that errors on a pre-209 schema still registers (the INSERT names no missing column)", () => {
    db.exec("ALTER TABLE sessions DROP COLUMN occupant_tenure_unknown");
    registry.registerSession("node-1", "r01-dev1-impl");
    registerWithProbeError("pragma_table_info");
    expect(sessionCount()).toBe(2);
    expect(registry.currentOccupantTenure("node-1")).toMatchObject({ generationOrdinal: 2 });
  });

  it("a LEDGER probe that errors once the column is confirmed still inserts the row marked", () => {
    registry.registerSession("node-1", "r01-dev1-impl");
    failMints();
    const s = registerWithProbeError("sqlite_master");
    expect(sessionCount()).toBe(2);
    expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(s.id) as { u: number }).u).toBe(1);
    expect(registry.currentOccupantTenure("node-1")).toBeNull();
  });

  // #4405 review (CodeRabbit 12-07 21:19Z): an UNKNOWN generation must not retire the launch fence; only a KNOWN
  // different generation does. Otherwise a delayed report from the earlier process of the same occupant meets no fence.
  describe("the launch fence while the generation is unknown", () => {
    const markNewest = (unknown: 0 | 1) => db.prepare(
      "UPDATE sessions SET occupant_tenure_unknown = ? WHERE rowid = (SELECT MAX(rowid) FROM sessions WHERE node_id = 'node-1')",
    ).run(unknown);

    it("is kept while the generation is unknown, so a report still meets the fence", () => {
      registry.registerSession("node-1", "r01-dev1-impl");
      const gen = registry.currentOccupantTenure("node-1")!.generationUuid;
      registry.enterLaunchFence("node-1", gen);
      expect(registry.launchFence("node-1")).toMatchObject({ state: "pending", generation: gen });
      markNewest(1);
      expect(registry.currentOccupantTenure("node-1")).toBeNull();
      const kept = registry.launchFence("node-1");
      expect(kept).toMatchObject({ state: "pending", generation: gen });
      // With the fence kept, a report is held for retry, not accepted as an unfenced seat's would be.
      expect(launchFenceVerdict(kept, 4242, { pid: 4242, startedAt: "x" })).toMatchObject({ ok: false, retry: true });
      expect(launchFenceVerdict(null, 4242, { pid: 4242, startedAt: "x" })).toEqual({ ok: true });
    });

    it("is retired by a KNOWN different generation", () => {
      registry.registerSession("node-1", "r01-dev1-impl");
      registry.enterLaunchFence("node-1", registry.currentOccupantTenure("node-1")!.generationUuid);
      registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover"); // a new occupant, minted
      expect(registry.currentOccupantTenure("node-1")!.generationOrdinal).toBe(2);
      expect(registry.launchFence("node-1")).toBeNull();
    });

    it("is kept for the matching known generation (the normal process check applies)", () => {
      registry.registerSession("node-1", "r01-dev1-impl");
      const gen = registry.currentOccupantTenure("node-1")!.generationUuid;
      registry.enterLaunchFence("node-1", gen);
      markNewest(1); markNewest(0);
      expect(registry.launchFence("node-1")).toMatchObject({ state: "pending", generation: gen });
    });
  });

  // #4405 round 5: callers must tell an UNKNOWN generation on a seat with tenures from a genuinely unrecorded one.
  describe("isOccupantGenerationUnknown", () => {
    it("is true after a failed mint on a seat with tenures, and false once a mint succeeds again", () => {
      registry.registerSession("node-1", "r01-dev1-impl");
      expect(registry.isOccupantGenerationUnknown("node-1")).toBe(false);
      failMints();
      registry.registerSession("node-1", "r01-dev1-impl");
      expect(registry.currentOccupantTenure("node-1")).toBeNull();
      expect(registry.isOccupantGenerationUnknown("node-1")).toBe(true);
      db.exec("DROP TRIGGER fail_mint");
      registry.registerSession("node-1", "r01-dev1-impl");
      expect(registry.isOccupantGenerationUnknown("node-1")).toBe(false);
    });

    it("is false on a seat with no tenure at all, even when its newest session is marked", () => {
      failMints();
      registry.registerSession("node-1", "r01-dev1-impl"); // marked, and the ledger has nothing for this node
      expect(registry.currentOccupantTenure("node-1")).toBeNull();
      expect(registry.isOccupantGenerationUnknown("node-1")).toBe(false);
    });

    it("is false on a schema known to lack the mark (pre-209), where nothing can be marked", () => {
      registry.registerSession("node-1", "r01-dev1-impl");
      db.exec("ALTER TABLE sessions DROP COLUMN occupant_tenure_unknown");
      expect(registry.isOccupantGenerationUnknown("node-1")).toBe(false);
    });

    it("throws on any other ledger fault, so callers keep their resolver-error answer", () => {
      registry.registerSession("node-1", "r01-dev1-impl");
      db.exec("DROP TABLE occupant_tenures");
      expect(() => registry.isOccupantGenerationUnknown("node-1")).toThrow();
    });
  });

  describe("the newest mark is chosen by insertion order (rowid), not the clock or the id", () => {
    const setCreatedAt = (id: string, at: string) => db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run(at, id);

    // Every row's created_at is pinned: a row left at the real time would be "newest by clock" by accident.
    it("clock stepped back before a MARKED registration: it is still the newest, so the generation is unknown", () => {
      const older = registry.registerSession("node-1", "r01-dev1-impl");
      failMints();
      const newer = registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover"); // mint fails: marked
      setCreatedAt(older.id, "2026-12-04 12:00:00");
      setCreatedAt(newer.id, "2026-12-04 11:00:00"); // later registration, earlier clock
      expect(registry.currentOccupantTenure("node-1")).toBeNull();
    });

    it("clock stepped back before an UNMARKED registration: its own tenure is current, not unknown", () => {
      const first = registry.registerSession("node-1", "r01-dev1-impl");
      failMints();
      const marked = registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
      db.exec("DROP TRIGGER fail_mint");
      const newest = registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover"); // mints generation 2, unmarked
      setCreatedAt(first.id, "2026-12-04 10:00:00");
      setCreatedAt(marked.id, "2026-12-04 12:00:00");
      setCreatedAt(newest.id, "2026-12-04 11:00:00");
      expect(registry.currentOccupantTenure("node-1")).toMatchObject({ generationOrdinal: 2 });
    });

    it("a restart with the clock set back (a later MARKED row with a LOWER id) is still the newest", () => {
      // The ULID factory is monotonic only within one process: after a restart with the clock set back, a new
      // registration can get an id below an older session's. Modelled by inserting the later, marked row directly
      // with an id that sorts below the earlier one's.
      const older = registry.registerSession("node-1", "r01-dev1-impl");
      expect(registry.currentOccupantTenure("node-1")).not.toBeNull();
      const lowerId = "00000000000000000000000000";
      expect(lowerId < older.id).toBe(true);
      db.prepare("INSERT INTO sessions (id, node_id, session_name, occupant_tenure_unknown) VALUES (?, ?, ?, 1)")
        .run(lowerId, "node-1", "r01-dev1-impl");
      expect(registry.currentOccupantTenure("node-1")).toBeNull();
    });

    it("equal timestamps: the later registration decides, in both directions", () => {
      const first = registry.registerSession("node-1", "r01-dev1-impl");
      failMints();
      const marked = registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
      setCreatedAt(first.id, "2026-12-04 12:00:00");
      setCreatedAt(marked.id, "2026-12-04 12:00:00");
      expect(registry.currentOccupantTenure("node-1")).toBeNull();
      db.exec("DROP TRIGGER fail_mint");
      const known = registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
      setCreatedAt(known.id, "2026-12-04 12:00:00");
      expect(registry.currentOccupantTenure("node-1")).toMatchObject({ generationOrdinal: 2 });
    });
  });

  it("a db without migration 209 registers and reads the newest tenure as before", () => {
    db.exec("ALTER TABLE sessions DROP COLUMN occupant_tenure_unknown");
    registry.registerSession("node-1", "r01-dev1-impl");
    registry.registerClaimedSession("node-1", "r01-dev1-impl", "handover");
    expect(sessionCount()).toBe(2);
    expect(registry.currentOccupantTenure("node-1")).toMatchObject({ generationOrdinal: 2 });
  });

  it("a db WITHOUT the ledger still registers with no mark (pre-060 behaviour kept)", () => {
    db.exec("DROP TABLE occupant_tenures");
    const s = registry.registerSession("node-1", "r01-dev1-impl");
    expect((db.prepare("SELECT occupant_tenure_unknown AS u FROM sessions WHERE id = ?").get(s.id) as { u: number }).u).toBe(0);
  });
});

// OPR.0.5.1 51-06 W2c — both live-seat mint verbs share one watchdog seam.
// The normal launch hook is intentionally observed while the just-inserted
// session is still `unknown`; NodeLauncher promotes it to running afterwards.
describe("SessionRegistry — W2c live-seat watchdog mint seam", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createFullTestDb();
    seedRig(db);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  type Observer = {
    ensure(nodeId: string, sessionName: string): void;
    assertCoverage(nodeId: string, sessionName: string): void;
  };

  function withObserver(observer: Observer): SessionRegistry {
    return new (SessionRegistry as unknown as new (
      db: Database.Database,
      observer: Observer,
    ) => SessionRegistry)(db, observer);
  }

  function statusAtHook(nodeId: string, sessionName: string): string | undefined {
    return (db.prepare(
      "SELECT status FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY created_at DESC LIMIT 1",
    ).get(nodeId, sessionName) as { status: string } | undefined)?.status;
  }

  it("registerSession calls ensure then coverage at status=unknown", () => {
    const seen: string[] = [];
    const registry = withObserver({
      ensure: (nodeId, sessionName) => seen.push(`ensure:${statusAtHook(nodeId, sessionName)}`),
      assertCoverage: (nodeId, sessionName) => seen.push(`coverage:${statusAtHook(nodeId, sessionName)}`),
    });
    const session = registry.registerSession("node-1", "dev-impl@test-rig");
    expect(session.status).toBe("unknown");
    expect(seen).toEqual(["ensure:unknown", "coverage:unknown"]);
  });

  it("registerClaimedSession calls the same ensure/coverage seam at status=running", () => {
    const seen: string[] = [];
    const registry = withObserver({
      ensure: (nodeId, sessionName) => seen.push(`ensure:${statusAtHook(nodeId, sessionName)}`),
      assertCoverage: (nodeId, sessionName) => seen.push(`coverage:${statusAtHook(nodeId, sessionName)}`),
    });
    const session = registry.registerClaimedSession("node-1", "dev-impl@test-rig");
    expect(session.status).toBe("running");
    expect(seen).toEqual(["ensure:running", "coverage:running"]);
  });

  it("watchdog failures never roll back the session; ensure warns once and coverage stays loud", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ensure = vi.fn(() => { throw new Error("injected ensure failure"); });
    const assertCoverage = vi.fn(() => { throw new Error("missing auto-registration"); });
    const registry = withObserver({ ensure, assertCoverage });

    expect(() => registry.registerSession("node-1", "dev-impl@test-rig")).not.toThrow();
    expect(() => registry.registerClaimedSession("node-2", "dev-qa@test-rig")).not.toThrow();
    expect(registry.getSessionsForRig("rig-1")).toHaveLength(2);
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(assertCoverage).toHaveBeenCalledTimes(2);

    const lines = warn.mock.calls.map((args) => args.map(String).join(" "));
    expect(lines.filter((line) => line.includes("injected ensure failure"))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("missing auto-registration"))).toHaveLength(2);
    expect(lines.some((line) => line.includes("node-1") && line.includes("dev-impl@test-rig"))).toBe(true);
    expect(lines.some((line) => line.includes("node-2") && line.includes("dev-qa@test-rig"))).toBe(true);
  });
});
