// #4443: a running Codex process isn't a verified resumed conversation.
//
// When a managed Codex resume can't be proven within its window, startup records attention with the failure's text and
// keeps the session. The context monitor then promotes startup to ready from the pane alone, which reads the runtime,
// not the conversation. The inventory keeps the failure as the receipt beside the ready runtime until later proof
// arrives through the existing paths (the snapshot refresher's `resumable` stamp, or a reconciled resume), and it never
// turns that into attention.
import { describe, it, expect } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { getNodeInventory, seatNeedsAttention } from "../src/domain/node-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UNPROVEN = "Codex resume could not be proven within the resume window: no_log_row. The session was preserved; nothing was restarted.";
const FAILED_AT = "2026-07-01 00:00:20";

function seedCodexSeat(db: Database.Database, opts: { runtime?: string; startupStatus?: string; sessionStatus?: string } = {}): void {
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1','test-rig')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n1','rig-1','dev.impl',?,'/tmp')").run(opts.runtime ?? "codex");
  db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, startup_status, resume_type, resume_token, created_at)
    VALUES ('sess1','n1','dev-impl@test-rig',?,?,'codex_id','thread-1','2026-07-01 00:00:00')`)
    .run(opts.sessionStatus ?? "running", opts.startupStatus ?? "ready");
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind1','n1','tmux','dev-impl@test-rig','%1')").run();
}

function startupEvent(db: Database.Database, type: string, extra: Record<string, unknown>, createdAt = FAILED_AT): void {
  db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('rig-1','n1',?,?,?)")
    .run(type, JSON.stringify({ type, rigId: "rig-1", nodeId: "n1", ...extra }), createdAt);
}

function unprovenFailure(db: Database.Database, extra: Record<string, unknown> = {}, createdAt = FAILED_AT): void {
  startupEvent(db, "node.startup_failed", { error: UNPROVEN, sessionId: "sess1", requestedResumeToken: "thread-1", requestedResumeType: "codex_id", ...extra }, createdAt);
}

const read = (db: Database.Database) => getNodeInventory(db, "rig-1")[0]!;

describe("a ready Codex runtime beside an unproven conversation (#4443)", () => {
  it("keeps the unproven receipt beside a ready, running seat, in the inventory and seat status, without attention", () => {
    const db = createFullTestDb();
    try {
      seedCodexSeat(db);
      unprovenFailure(db);
      const entry = read(db);
      expect(entry.conversationUnverified).toEqual({ since: "2026-07-01T00:00:20Z", detail: UNPROVEN });
      expect(entry).toMatchObject({ sessionStatus: "running", startupStatus: "ready", lifecycleState: "running", latestError: null });
      // A null proof alone isn't attention: nothing asks the person to act.
      expect(seatNeedsAttention(entry, null)).toBe(false);
      const status = new SeatStatusService({ rigRepo: new RigRepository(db) }).getStatusByNodeId("n1");
      expect(status.ok && status.status.conversation_unverified).toEqual(entry.conversationUnverified);
    } finally {
      db.close();
    }
  });

  it("keeps it after the context monitor promotes the pane to ready, and the monitor still promotes (no new stop)", async () => {
    const db = createFullTestDb();
    try {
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
    } finally {
      db.close();
    }
  });

  it("clears when the refresher stamps the exact conversation after the failure, and not for a stamp it can't order after it", () => {
    const db = createFullTestDb();
    try {
      seedCodexSeat(db);
      unprovenFailure(db);
      const stamp = (at: string) => db.prepare("UPDATE sessions SET resume_last_verified = ?, resume_last_probe_status = 'resumable' WHERE id = 'sess1'").run(at);
      // A stamp written before the failure (a launch-time token record) proves nothing about the running process.
      stamp("2026-07-01 00:00:01");
      expect(read(db).conversationUnverified).toBeDefined();
      // Inside the failure's own second the order is unknown: stays unverified until the next stamp.
      stamp(FAILED_AT);
      expect(read(db).conversationUnverified).toBeDefined();
      // The existing refresher path: an exact match in Codex's own records, later than the failure.
      new SessionRegistry(db).markResumeProbeResult("sess1", "resumable");
      expect(read(db).conversationUnverified).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("a refresher result that isn't a match leaves it unverified", () => {
    const db = createFullTestDb();
    try {
      seedCodexSeat(db);
      unprovenFailure(db);
      new SessionRegistry(db).markResumeProbeResult("sess1", "inconclusive");
      expect(read(db).conversationUnverified).toBeDefined();
    } finally {
      db.close();
    }
  });

  it("clears for a reconciled resume (continuity resumed)", () => {
    const db = createFullTestDb();
    try {
      seedCodexSeat(db);
      unprovenFailure(db);
      db.prepare("UPDATE nodes SET continuity_outcome = 'resumed' WHERE id = 'n1'").run();
      expect(read(db).continuityOutcome).toBe("resumed");
      expect(read(db).conversationUnverified).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it.each([
    ["a Claude seat (its promotion already checks the recorded conversation)", (db: Database.Database) => { seedCodexSeat(db, { runtime: "claude-code" }); unprovenFailure(db); }],
    ["a fresh launch's failure (no conversation was requested)", (db: Database.Database) => { seedCodexSeat(db); unprovenFailure(db, { requestedResumeToken: null }); }],
    ["an earlier session's failure", (db: Database.Database) => { seedCodexSeat(db); unprovenFailure(db, { sessionId: "sess0" }); }],
    ["a later startup event (a continue that completed)", (db: Database.Database) => {
      seedCodexSeat(db); unprovenFailure(db); startupEvent(db, "node.startup_ready", { sessionId: "sess1" }, "2026-07-01 00:01:00");
    }],
    ["a session that isn't running", (db: Database.Database) => { seedCodexSeat(db, { sessionStatus: "exited" }); unprovenFailure(db); }],
    ["no startup failure at all (a proven resume)", (db: Database.Database) => { seedCodexSeat(db); }],
  ])("claims nothing for %s", (_name, seed) => {
    const db = createFullTestDb();
    try {
      seed(db);
      expect(read(db).conversationUnverified).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
