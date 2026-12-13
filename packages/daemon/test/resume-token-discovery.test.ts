import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { discoverResumeToken, discoverClaudeConversationRecords } from "../src/domain/agent-images/resume-token-discovery.js";

// #4723: a fork resolves a Claude seat's conversation through discoverResumeToken. The status-line telemetry
// (context_usage) keeps the previous conversation's id once its feed stops, so it must not win over a token
// Claude's SessionStart hook recorded for the seat's current session.
describe("discoverResumeToken (claude-code)", () => {
  const SEAT = "dev-impl@seat-rig";
  const STALE = "7bf45bb4-0000-4000-8000-000000000000";
  const CURRENT = "3628fbc9-0000-4000-8000-000000000000";
  let db: Database.Database;
  let sessionRegistry: SessionRegistry;
  let nodeId: string;
  let sessionId: string;

  beforeEach(() => {
    db = createFullTestDb();
    const rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    const rig = rigRepo.createRig("seat-rig");
    nodeId = rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", cwd: "/project" }).id;
    sessionId = sessionRegistry.registerSession(nodeId, SEAT).id;
    sessionRegistry.updateStatus(sessionId, "running");
    db.prepare(`INSERT INTO context_usage (node_id, session_id, session_name, availability, source, sampled_at)
      VALUES (?, ?, ?, 'known', 'claude_statusline_json', '2026-12-09T10:33:40.682Z')`).run(nodeId, STALE, SEAT);
  });

  afterEach(() => db.close());

  function nativeId(): string | null {
    const outcome = discoverResumeToken(db, SEAT);
    if (!outcome.ok) throw new Error(outcome.failure.message);
    return outcome.result.nativeId;
  }

  it("prefers the hook-recorded resume token over stale status-line telemetry", () => {
    sessionRegistry.updateResumeToken(sessionId, "claude_id", CURRENT, "hook");
    expect(nativeId()).toBe(CURRENT);
  });

  it("keeps preferring telemetry over a resume token no hook recorded", () => {
    sessionRegistry.updateResumeToken(sessionId, "claude_id", CURRENT, "scrape");
    db.prepare("UPDATE context_usage SET occupant_generation = ? WHERE node_id = ?")
      .run(sessionRegistry.currentOccupantTenure(nodeId)!.generationUuid, nodeId);
    expect(nativeId()).toBe(STALE);
  });

  it("falls back to telemetry when no resume token is recorded", () => {
    db.prepare("UPDATE context_usage SET occupant_generation = ? WHERE node_id = ?")
      .run(sessionRegistry.currentOccupantTenure(nodeId)!.generationUuid, nodeId);
    expect(nativeId()).toBe(STALE);
  });
  it("does not recover an earlier writer from a fresh context row", () => {
    sessionRegistry.updateResumeToken(sessionId, "claude_id", CURRENT, "scrape");
    db.prepare("UPDATE context_usage SET occupant_generation = 'retired' WHERE node_id = ?").run(nodeId);
    expect(nativeId()).toBe(CURRENT);
    expect(discoverClaudeConversationRecords(db, SEAT)).toMatchObject({ telemetry: STALE, resumeToken: CURRENT });
  });
  it("leaves unidentified telemetry unknown when there is no current resume token", () => {
    expect(nativeId()).toBeNull();
  });
});
