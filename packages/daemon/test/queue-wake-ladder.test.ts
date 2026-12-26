// S01 (OPR.0.5.5.1) — WAKE OR ESCALATE ON BATONS, RED-first. "A handoff whose wake fails
// must never silently park." Today one failed nudge is recorded and nothing follows (the
// measured dominant 0.5.3 failure class). After this slice a failed baton wake RETRIES on a
// bounded config-keyed schedule, then ESCALATES through named rungs (destination's
// orchestrator, then the operator surface), every step a recorded transition, none silent.
//
// NAMED INVARIANT (mini-req 7): THE ROW CARRIES THE OBLIGATION EXACTLY-ONCE; THE WAKE IS
// AT-LEAST-ONCE. The ladder retries the NUDGE, never the content — no mechanism here mints
// a duplicate obligation row (the single aggregate escalation row per destination is a NEW
// obligation to the orchestrator, deduped and refreshed).
//
// The ladder's state IS the transition log (AM-P3-F6): attempts, rungs, and suspension are
// derived from markers at every tick, so a daemon restart resumes at the exact position —
// forgotten-ladder and reset-count are both REDs below.
import { afterAll, beforeAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { renderQueueHandoffNudge } from "../src/domain/queue-nudge-text.js";
import { migrate } from "../src/db/migrate.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { USAGE_LIMIT_BLOCKER_TAG } from "../src/domain/queue-wake-repository.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import nodePath from "node:path";
import { ProviderServiceImpl } from "../src/domain/provider/provider-service-impl.js";
import { CodexUsageWindows } from "../src/domain/provider/codex-usage-windows.js";
import { codexUsageReader } from "../src/domain/provider/codex-usage-reader.js";
import { ACCOUNT_ANSWER, makeFakeCodex, rateLimitsAnswer } from "./helpers/fake-codex-usage.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { LADDER_ATTEMPT_PREFIX, LADDER_RUNG_PREFIX, LADDER_EXHAUSTED_PREFIX, STUCK_SWEEP_FINDING_TAG, runStuckSweep, createStuckSweepStatus } from "../src/domain/queue-stuck-sweep.js";
// An ambient suspension window is an operator override. These tests drive their own windows, so clear it
// for the file and restore it afterwards, including after a failed test.
beforeAll(() => { vi.stubEnv("OPENRIG_WAKE_SUSPEND", undefined); });
afterAll(() => { vi.unstubAllEnvs(); });

const ladderMod = () => import("../src/domain/queue-wake-ladder.js");

interface WakeCall {
  qitemId: string;
  target: string;
}

describe("S01 wake-or-escalate — retry ladder, named rungs, derived suspension", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let calls: WakeCall[];
  /** Scripted outcomes by target session; default failed. */
  let outcomes: Record<string, string>;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    calls = [];
    outcomes = {};
    delete process.env.OPENRIG_WAKE_SUSPEND;
  });
  afterEach(() => {
    delete process.env.OPENRIG_WAKE_SUSPEND;
    db.close();
  });

  const attemptWake = async (qitemId: string, target: string): Promise<string> => {
    calls.push({ qitemId, target });
    return outcomes[target] ?? "failed:tmux session not found";
  };

  async function mkBaton(dest = "worker@r"): Promise<QueueItem> {
    const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
    const { created } = await repo.handoff({
      qitemId: src.qitemId,
      fromSession: "relay@r",
      toSession: dest,
      nudge: false,
    });
    return created;
  }

  function setNudgeResult(qitemId: string, result: string, minutesAgo = 0): void {
    const ts = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?").run(
      ts,
      result,
      qitemId,
    );
  }

  function ageCreated(qitemId: string, minutes: number): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, qitemId);
  }

  /** Back-date every ladder marker so the next tick sees the interval elapsed. */
  function ageMarkers(qitemId: string, minutes: number): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare(
      "UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND (transition_note LIKE 'wake-attempt:%' OR transition_note LIKE 'escalation-rung:%' OR transition_note LIKE 'ladder-suspend:%')",
    ).run(past, qitemId);
  }

  function markersOf(qitemId: string, prefix: string): string[] {
    const rows = db
      .prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY ts, rowid")
      .all(qitemId) as Array<{ transition_note: string | null }>;
    return rows.map((r) => r.transition_note ?? "").filter((n) => n.startsWith(prefix));
  }

  /** Real managed-seat shape: the canonical session (dash form) and the node's
   *  logical_id (dotted form) are DEFINED INDEPENDENTLY — live topology has zero cases
   *  where they match, so any fixture deriving one from the other is fixture-blind.
   *  The durable link is the sessions-table binding, never a string transform. */
  let nodeSeq = 0;
  function bindSeat(sessionName: string, dottedLogicalId: string, rigName = "r"): string {
    const nodeId = `node-${++nodeSeq}`;
    db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES (?, ?)").run(`rig-${rigName}`, rigName);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, ?)").run(
      nodeId,
      `rig-${rigName}`,
      dottedLogicalId,
    );
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')",
    ).run(`sess-${nodeId}`, nodeId, sessionName);
    return nodeId;
  }

  function setHandoverAt(dest: string, secondsAgo: number): void {
    const existing = db
      .prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1")
      .get(dest) as { node_id: string } | undefined;
    const nodeId = existing?.node_id ?? bindSeat(dest, `fixture.swap-${nodeSeq}`);
    db.prepare("UPDATE nodes SET handover_at = ? WHERE id = ?").run(
      new Date(Date.now() - secondsAgo * 1000).toISOString(),
      nodeId,
    );
  }

  async function tick(overrides: Record<string, unknown> = {}) {
    const mod = await ladderMod();
    return mod.runWakeLadderTick({
      db,
      queueRepo: repo,
      attemptWake,
      resolveOrchestrator: () => "orch@r",
      retryIntervalSeconds: 300,
      retryCap: 3,
      unconfirmedWindowMinutes: 30,
      swapGraceSeconds: 180,
      log: () => {},
      ...overrides,
    });
  }

  async function escalationRowsFor(dest: string): Promise<QueueItem[]> {
    const mod = await ladderMod();
    return repo
      .list({ limit: 500 })
      .filter((i) => (i.tags ?? []).includes(mod.escalationDedupTag(dest)));
  }

  // ── G1: RETRY RECORDED, RED-FIRST ────────────────────────────────────────────

  it("RETRY RECORDED: a failed baton wake re-attempts on schedule; every attempt lands as a transition marker with its outcome", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 10);
    await tick();
    expect(calls).toEqual([{ qitemId: baton.qitemId, target: "worker@r" }]);
    let attempts = markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatch(/1\/3/);
    expect(attempts[0]).toMatch(/failed/); // the attempt's outcome is on the marker
    ageMarkers(baton.qitemId, 10);
    await tick();
    ageMarkers(baton.qitemId, 10);
    await tick();
    attempts = markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX);
    expect(attempts).toHaveLength(3);
    expect(attempts[2]).toMatch(/3\/3/); // counted from transitions, not memory
  });

  it("SCHEDULE HONORED: a tick inside the retry interval makes no attempt (bounded, never a hot loop)", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 10);
    await tick();
    expect(calls).toHaveLength(1);
    await tick(); // marker is fresh — interval not elapsed
    expect(calls).toHaveLength(1);
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(1);
  });

  // ── G2: ESCALATION RUNGS FIRE IN ORDER ───────────────────────────────────────

  it("RUNGS IN ORDER: past the cap the orchestrator rung lands as a recorded transition with the reason, one aggregate escalation row, no duplicate baton rows", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    for (let i = 0; i < 3; i++) {
      await tick();
      ageMarkers(baton.qitemId, 10);
    }
    const before = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    await tick(); // past cap → orchestrator rung
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs).toHaveLength(1);
    expect(rungs[0]).toMatch(/orchestrator/);
    expect(rungs[0]).toMatch(/wake failed 3 times over \d+ min/i); // the reason, named
    const escRows = await escalationRowsFor("worker@r");
    expect(escRows).toHaveLength(1);
    expect(escRows[0]!.destinationSession).toBe("orch@r");
    expect(escRows[0]!.body).toContain(baton.qitemId);
    const after = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    expect(after).toBe(before + 1); // exactly the one aggregate row — the baton is never duplicated
  });

  it("VIEW SURFACES IT: `view show escalations` returns the open wake-escalation aggregate", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    for (let i = 0; i < 4; i++) {
      await tick();
      ageMarkers(baton.qitemId, 10);
    }
    const projector = new ViewProjector(db);
    const view = projector.show("escalations");
    const escRows = await escalationRowsFor("worker@r");
    expect(escRows).toHaveLength(1);
    expect(view.rows.map((r) => r.qitem_id)).toContain(escRows[0]!.qitemId);
  });

  // ── G3: F1 — UNCONFIRMED NEVER RETRIES, YET NEVER PARKS ──────────────────────

  it("UNCONFIRMED NEVER RE-NUDGES (negative control): a delivered-ack-pending baton inside the window gets zero wake attempts", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "delivered-ack-pending", 5);
    await tick();
    expect(calls).toHaveLength(0);
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0);
  });

  it("UNCONFIRMED + NO PICKUP ESCALATES DIRECTLY: past the window with no pickup evidence, the ladder skips the retry rung — the destination is NEVER re-sent to", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "delivered-ack-pending", 45);
    ageCreated(baton.qitemId, 45);
    await tick();
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0); // no retry rung
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs).toHaveLength(1);
    expect(rungs[0]).toMatch(/orchestrator/);
    expect(rungs[0]).toMatch(/unconfirmed/i);
    // Escalation is not a re-send: every delivery attempt went to the orchestrator, none to the destination.
    expect(calls.every((c) => c.target === "orch@r")).toBe(true);
    expect(calls.some((c) => c.target === "worker@r")).toBe(false);
  });

  it("UNCONFIRMED + PICKUP ACTIVITY NEVER ENTERS (negative control): a claimed baton past the window is left alone", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "delivered-ack-pending", 45);
    ageCreated(baton.qitemId, 45);
    repo.claim({ qitemId: baton.qitemId, destinationSession: "worker@r" }); // pickup evidence
    await tick();
    expect(calls).toHaveLength(0);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(0);
  });

  it("INDETERMINATE OUTCOMES RIDE THE SAME CONFIRMATION PATH: an indeterminate: baton with no pickup escalates without any re-send", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "indeterminate:wake send timed out", 45);
    ageCreated(baton.qitemId, 45);
    await tick();
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(1);
    expect(calls.some((c) => c.target === "worker@r")).toBe(false);
  });

  it("WITHHELD PASTE NAMED: an indeterminate baton whose seat's input holds OpenRig's own unsubmitted paste escalates naming it, its ids and what to do", async () => {
    const nodeId = bindSeat("worker@r", "work.worker");
    const baton = await mkBaton();
    const id = `wake-intent-${baton.qitemId}`;
    const pastedAt = new Date(Date.now() - 45 * 60_000).toISOString();
    const withheldPaste = { attemptId: "attempt-fixture", recordedAt: pastedAt, pastedAt, sha256: "ab".repeat(32), bytes: 300, newlines: 6,
      recordedLabel: null, reading: { state: "text", label: "[Pasted text #20 +6 lines]", cursorAtEnd: true, frameMatched: false, rows: 1 },
      reason: "draft_input_changed" };
    // The wake's delivery receipt, as the draft-aware guard leaves it when it withholds the Enter.
    db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, delivery_state, audit_pointer,
      guard_binding, guard_delivery) VALUES (?, 'relay@r', 'worker@r', 'wake', ?, 'indeterminate', ?, ?, ?)`).run(id, pastedAt, baton.qitemId,
      JSON.stringify({ nodeId, session: "worker@r", occupant: null, pane: null }),
      JSON.stringify({ ids: [id], withheldPaste, result: { ok: false, sent: true, reason: "draft_input_changed", withheldPaste } }));
    setNudgeResult(baton.qitemId, `indeterminate:Text was pasted into 'worker@r', but Enter was not sent. The input holds OpenRig's unsubmitted message ${id} since ${pastedAt}.`, 45);
    ageCreated(baton.qitemId, 45);
    await tick();
    const [rung, ...more] = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(more).toHaveLength(0);
    expect(rung).toContain(`OpenRig pasted wake ${id} (attempt attempt-fixture, 300 bytes, sha256 ${"ab".repeat(8)}) into worker@r's input at ${pastedAt}`);
    expect(rung).toContain("withheld Enter because the input didn't hold only that text");
    expect(rung).toContain("rig capture worker@r");
    expect(calls.some((c) => c.target === "worker@r")).toBe(false);
  });

  it("UNKNOWN READS UNKNOWN: a baton whose recorded wake result no reader recognises escalates past the window, never re-sent, and the notice says the outcome is unknown", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "accepted-by-some-new-route", 45);
    ageCreated(baton.qitemId, 45);
    await tick();
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0);
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs).toHaveLength(1);
    expect(rungs[0]).toMatch(/wake outcome unknown \(unrecognised result "accepted-by-some-new-route"\)/);
    expect(calls.some((c) => c.target === "worker@r")).toBe(false);
  });

  it("UNKNOWN READS UNKNOWN (negative controls): inside the window, or once claimed, an unrecognised result gets nothing", async () => {
    const fresh = await mkBaton();
    setNudgeResult(fresh.qitemId, "accepted-by-some-new-route", 5);
    const claimed = await mkBaton("other@r");
    setNudgeResult(claimed.qitemId, "accepted-by-some-new-route", 45);
    ageCreated(claimed.qitemId, 45);
    repo.claim({ qitemId: claimed.qitemId, destinationSession: "other@r" });
    await tick();
    expect(calls).toHaveLength(0);
    expect(markersOf(fresh.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(0);
    expect(markersOf(claimed.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(0);
  });

  it("KNOWN OUTCOMES KEEP THEIR PATH: a verified wake, a hosted trigger's accepted ring and an unroutable address never enter the ladder", async () => {
    const batons = [];
    for (const [idx, result] of ["verified", "wake-accepted:webhook (hook) answered 202; pickup is the member's claim on this row",
      "unroutable: 'w2@r' has no terminal transport on this daemon"].entries()) {
      const baton = await mkBaton(`w${idx}@r`);
      setNudgeResult(baton.qitemId, result, 45);
      ageCreated(baton.qitemId, 45);
      batons.push(baton);
    }
    await tick();
    expect(calls).toHaveLength(0);
    for (const baton of batons) {
      expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0);
      expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(0);
    }
  });

  it("A WEBHOOK FAILURE AFTER THE POST KEEPS THE FAILED PATH: its effect is unknown, but it is retried as it always was", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:webhook (hook) answered 500", 10);
    await tick();
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(1);
    expect(calls).toEqual([{ qitemId: baton.qitemId, target: "worker@r" }]);
  });

  it("DELIVERY MACHINERY IS NOT PICKUP: a relay-owner-notification-transport-failed note on an unconfirmed or held baton does not count as pickup evidence", async () => {
    const mod = await ladderMod();
    for (const [idx, result] of ["gateway-owned: virtual destination", "retained:typing_guard"].entries()) {
      const baton = await mkBaton(`worker-${idx}@r`);
      setNudgeResult(baton.qitemId, result, 45);
      ageCreated(baton.qitemId, 45);
      repo.transitionLog.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "daemon@kernel",
        transitionNote: `relay-owner-notification-transport-failed notification_key=${baton.qitemId}:1 connector_ref=wa-main class=http-503 error=http 503`,
      });
      expect(mod.readWakeLadderBackstop(db, baton.qitemId)).not.toBeNull();
      await tick();
      expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(1);
      expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)[0]).toMatch(/orchestrator/);
    }
  });

  // ── G4: F2 — SUSPENSION DERIVES FROM THE SWAP STATE ──────────────────────────

  it("SWAP SUSPENDS THE LADDER: a destination inside the post-swap grace gets ZERO wake attempts and one recorded suspend marker (the stale-wake-burst specimen)", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    setHandoverAt("worker@r", 10); // swap completed 10s ago — inside the 180s grace
    await tick();
    await tick(); // the burst shape: repeated due ticks during the swap window
    expect(calls).toHaveLength(0); // zero attempts during the grace
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(0);
    expect(markersOf(baton.qitemId, "ladder-suspend:")).toHaveLength(1); // recorded once, not per tick
  });

  it("RESUME IS RECORDED: after the grace passes the ladder resumes with a recorded resume marker and the retry proceeds", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    setHandoverAt("worker@r", 10);
    await tick(); // suspended
    setHandoverAt("worker@r", 600); // grace (180s) has passed
    await tick();
    expect(markersOf(baton.qitemId, "ladder-resume:")).toHaveLength(1);
    expect(calls).toEqual([{ qitemId: baton.qitemId, target: "worker@r" }]);
  });

  it("DECLARED WINDOW IS OPERATOR OVERRIDE ONLY: OPENRIG_WAKE_SUSPEND suspends a destination with no swap in sight", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    process.env.OPENRIG_WAKE_SUSPEND = `worker@r:${new Date(Date.now() + 3600_000).toISOString()}`;
    await tick();
    expect(calls).toHaveLength(0);
    expect(markersOf(baton.qitemId, "ladder-suspend:")).toHaveLength(1);
    expect(markersOf(baton.qitemId, "ladder-suspend:")[0]).toMatch(/operator/i); // named as the override
  });

  it("DECLARED WINDOW PARSES EXTERNAL DESTINATIONS: a colon in the session does not disable the override", async () => {
    const baton = await mkBaton("slack:U123@external");
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    process.env.OPENRIG_WAKE_SUSPEND = `slack:U123@external:${new Date(Date.now() + 3600_000).toISOString()}`;
    await tick();
    expect(calls).toHaveLength(0);
    expect(markersOf(baton.qitemId, "ladder-suspend:")).toHaveLength(1);
  });

  // Any form Date.parse reads keeps suspending: `date -u '+%Y-%m-%d %H:%M'` prints the space form. (A comma can't
  // appear: entries are comma-separated, so the textual form drops toUTCString's weekday.)
  it.each([
    ["the space form", "worker@r", (d: Date) => d.toISOString().replace("T", " ")],
    ["the space form", "slack:U123@external", (d: Date) => d.toISOString().replace("T", " ")],
    ["a textual date", "worker@r", (d: Date) => d.toUTCString().replace(/^\w+, /, "")],
    ["a textual date", "slack:U123@external", (d: Date) => d.toUTCString().replace(/^\w+, /, "")],
  ])("DECLARED WINDOW KEEPS EVERY DATE FORM Date.parse reads: %s suspends %s", async (_form, destination, format) => {
    const baton = await mkBaton(destination);
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    process.env.OPENRIG_WAKE_SUSPEND = `${destination}:${format(new Date(Date.now() + 3600_000))}`;
    await tick();
    expect(calls).toHaveLength(0);
    expect(markersOf(baton.qitemId, "ladder-suspend:")).toHaveLength(1);
  });

  // ── G5: F3 — STORMS AGGREGATE ────────────────────────────────────────────────

  it("STORMS AGGREGATE: one dead destination x five stuck batons yields ONE aggregated escalation naming all five, refreshed not duplicated", async () => {
    const batons: QueueItem[] = [];
    for (let i = 0; i < 5; i++) {
      const b = await mkBaton();
      setNudgeResult(b.qitemId, "failed:tmux session not found", 120);
      // Pre-lay the exhausted retry history so all five are in the escalation phase.
      for (let a = 1; a <= 3; a++) {
        repo.transitionLog.append({
          qitemId: b.qitemId,
          state: "pending",
          actorSession: "wake-ladder@system",
          transitionNote: `${LADDER_ATTEMPT_PREFIX} ${a}/3 outcome=failed:tmux session not found`,
        });
      }
      ageMarkers(b.qitemId, 30);
      batons.push(b);
    }
    await tick();
    const escRows = await escalationRowsFor("worker@r");
    expect(escRows).toHaveLength(1); // five separate escalations is the RED
    for (const b of batons) expect(escRows[0]!.body).toContain(b.qitemId);
    await tick(); // re-detection refreshes the aggregate
    expect(await escalationRowsFor("worker@r")).toHaveLength(1);
    const refreshNotes = db
      .prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?")
      .all(escRows[0]!.qitemId) as Array<{ transition_note: string | null }>;
    expect(refreshNotes.some((n) => /refresh/i.test(n.transition_note ?? ""))).toBe(false);
  });

  it("DESTINATION RATE-BOUND: wake attempts across all ladders to one destination stay within the per-window bound", async () => {
    for (let i = 0; i < 5; i++) {
      const b = await mkBaton();
      setNudgeResult(b.qitemId, "failed:tmux session not found", 60);
    }
    await tick();
    const toWorker = calls.filter((c) => c.target === "worker@r");
    expect(toWorker.length).toBeLessThanOrEqual(3); // the cap doubles as the per-destination window bound
    expect(toWorker.length).toBeGreaterThan(0);
  });

  // ── G6: F4 — RUNGS DELIVER AND ADVANCE ───────────────────────────────────────

  it("RUNG FAILURE ADVANCES: an orchestrator-rung wake failure advances to the operator rung — recorded, bounded, no cycle — and the operator floor is stated honestly with the S11 citation", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      repo.transitionLog.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${a}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    outcomes["orch@r"] = "failed:tmux session not found"; // the orchestrator rung's own wake fails
    await tick(); // orchestrator rung (fails)
    ageMarkers(baton.qitemId, 30);
    await tick(); // advances to operator rung
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs).toHaveLength(2);
    expect(rungs[0]).toMatch(/orchestrator/);
    expect(rungs[1]).toMatch(/operator/);
    expect(rungs[1]).toMatch(/escalation view/i); // the floor, honestly stated
    // OPR.0.5.6.1 fixture update (enumerated): the S11 cited-not-built pointer
    // RETIRED — with no engine port wired (this fixture), the marker states the
    // unwired floor honestly instead of citing a future slice.
    expect(rungs[1]).toMatch(/delivery engine not wired/);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1); // finite — the ladder ends
    const before = calls.length;
    ageMarkers(baton.qitemId, 30);
    await tick(); // no cycle: an exhausted ladder never re-fires
    expect(calls.length).toBe(before);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(2);
  });

  it("DELIVERED ESCALATION COMPLETES THE LADDER: a successful orchestrator wake ends the ladder without an operator rung", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      repo.transitionLog.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${a}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    outcomes["orch@r"] = "verified";
    await tick();
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(1);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)[0]).toMatch(/delivered/i);
  });

  it("RUNG 1 SELF-SKIPS: when the orchestrator resolves to the destination itself, the ladder goes straight to the operator rung", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      repo.transitionLog.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${a}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    await tick({ resolveOrchestrator: () => "worker@r" }); // resolves to the destination itself
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs.some((r) => /orchestrator/.test(r) && /self-skip/i.test(r))).toBe(true);
    expect(rungs.some((r) => /operator/.test(r))).toBe(true);
    expect(calls.some((c) => c.target === "worker@r")).toBe(false); // never escalated INTO the dead seat
  });

  // #811 — queue.wake_human_rung: "explicit-only" keeps agent-to-agent escalations
  // out of a person's channel; the default posts exactly as before.
  async function exhaustToSelfSkip(dest = "worker@r"): Promise<QueueItem> {
    const baton = await mkBaton(dest);
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      repo.transitionLog.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${a}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    return baton;
  }
  function recordingEngine(posted: string[]) {
    return {
      dispatchEscalation: async (row: QueueItem) => {
        posted.push(row.qitemId);
        return { decision: "post", resolved: true, dispatched: true };
      },
    };
  }

  const founderRegistry = () => ({ ok: true as const, entities: [{
    entityId: "human-founder", class: "human" as const, displayName: "Founder", address: "human-founder@external",
    connectorBindings: [], prefs: { deliveryClass: "B" as const, availability: "available" as const },
  }] });

  it.each([false, true])("an inadmissible sender cannot abort a failed baton escalation (consumed hop=%s)", async consumed => {
    const baton = await exhaustToSelfSkip();
    const staleSource = "sender@remote@retired-host";
    db.prepare("UPDATE queue_items SET source_session=?, tags=? WHERE qitem_id=?")
      .run(staleSource, JSON.stringify(consumed ? ["escalation-route:one-hop"] : []), baton.qitemId);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: target => target !== staleSource });
    const posted: string[] = [];
    const overrides = { resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "always" };
    const result = await tick(overrides);
    expect(result.outcome).not.toBe("failed");
    expect(posted).toEqual([baton.qitemId]);
    expect(calls).toEqual([]);
    const tag = consumed ? `consumed-hop:${baton.qitemId}` : (await ladderMod()).escalationDedupTag(baton.destinationSession);
    const carriers = repo.list({ limit: 500 }).filter(row => row.tags?.includes(tag));
    expect(carriers).toHaveLength(1);
    expect(carriers[0]).toMatchObject({ sourceSession: "daemon@kernel", destinationSession: baton.destinationSession });
    await tick(overrides);
    expect(posted).toEqual([baton.qitemId]);
  });

  it("HUMAN RUNG DEFAULT: with the engine wired and no setting, the operator rung posts the escalation as before", async () => {
    const baton = await exhaustToSelfSkip();
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted) });
    expect(posted).toEqual([baton.qitemId]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => /dispatched-to-engine/.test(r))).toBe(true);
  });

  it("OPERATOR RUNG RELAY RECEIPT: pending dispatch resolves on matching post-marker relay-owner-notification-accepted", async () => {
    const baton = await exhaustToSelfSkip();
    const notificationKey = "notif-key-123";
    let dispatchCount = 0;
    const pendingEngine = {
      dispatchEscalation: async (row: QueueItem) => {
        dispatchCount++;
        return { decision: "post", resolved: false, dispatched: true, notificationKey };
      },
    };

    // Pre-marker receipt in history (simulates receipt from a previous episode before dispatch):
    // Must NOT resolve the upcoming dispatch.
    repo.transitionLog.append({
      qitemId: baton.qitemId,
      state: "pending",
      actorSession: "daemon@kernel",
      transitionNote: `relay-owner-notification-accepted notification_key=${notificationKey} delivery_id=d-pre`,
    });

    // 1. Initial tick with pending deliveryEngine outcome (resolved: false).
    await tick({ resolveOrchestrator: () => null, deliveryEngine: pendingEngine });
    expect(dispatchCount).toBe(1);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => /dispatched-to-engine.*notification_key=notif-key-123/.test(r))).toBe(true);
    // Pre-marker matching receipt did not resolve it; ladder not exhausted yet, underlying baton remains pending.
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(0);
    expect(repo.getById(baton.qitemId)!.state).toBe("pending");

    // 2. Wrong key post-marker relay receipt -> no resolution.
    repo.transitionLog.append({
      qitemId: baton.qitemId,
      state: "pending",
      actorSession: "daemon@kernel",
      transitionNote: "relay-owner-notification-accepted notification_key=wrong-key delivery_id=d-1",
    });
    ageMarkers(baton.qitemId, 30);
    await tick({ resolveOrchestrator: () => null, deliveryEngine: pendingEngine });
    expect(dispatchCount).toBe(1); // No second dispatch/resume!
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(0);

    // 3. Matching post-marker relay receipt -> exhausts operator rung without second dispatch and without closing pending work.
    repo.transitionLog.append({
      qitemId: baton.qitemId,
      state: "pending",
      actorSession: "daemon@kernel",
      transitionNote: `relay-owner-notification-accepted notification_key=${notificationKey} delivery_id=d-2`,
    });
    ageMarkers(baton.qitemId, 30);
    await tick({ resolveOrchestrator: () => null, deliveryEngine: pendingEngine });
    expect(dispatchCount).toBe(1); // Exactly-once dispatch preserved
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)[0]).toContain("engine outcome resolved");
    // Underlying blocked/pending work is NOT closed/cancelled
    expect(repo.getById(baton.qitemId)!.state).toBe("pending");
  });

  it("HUMAN RUNG EXPLICIT-ONLY: an agent-to-agent baton ends at the escalation row and nothing is posted to a person", async () => {
    const baton = await exhaustToSelfSkip();
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([]);
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs.some((r) => /operator floor=escalation view \(human rung explicit-only/.test(r))).toBe(true);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
    const escRows = await escalationRowsFor("worker@r");
    expect(escRows).toHaveLength(1);
    expect(escRows[0]!.state).toBe("pending");
    ageMarkers(baton.qitemId, 30);
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([]); // exhausted: never posts later either
  });

  it("HUMAN RUNG EXPLICIT-ONLY: after a failed orchestrator rung, the operator rung still posts nothing", async () => {
    const baton = await exhaustToSelfSkip();
    const posted: string[] = [];
    outcomes["orch@r"] = "failed:tmux session not found";
    await tick({ deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    ageMarkers(baton.qitemId, 30);
    await tick({ deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX)[1]).toMatch(/human rung explicit-only/);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: a handoff to a registry alias of a person still posts to that person", async () => {
    const baton = await exhaustToSelfSkip("human-founder@r");
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([baton.qitemId]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => /human rung explicit-only/.test(r))).toBe(false);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: a handoff to a one-off @external address the registry does not know still posts", async () => {
    const baton = await exhaustToSelfSkip("slack:U012AB3CD@external");
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([baton.qitemId]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => /human rung explicit-only/.test(r))).toBe(false);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: a person-shaped address the registry does not know is agent-to-agent", async () => {
    const baton = await exhaustToSelfSkip("human-stranger@r");
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only", loadHumanRegistry: founderRegistry });
    expect(posted).toEqual([]);
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => /human rung explicit-only/.test(r))).toBe(true);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: an unreadable registry is not evidence of agent-to-agent work, so the rung posts", async () => {
    const baton = await exhaustToSelfSkip();
    const posted: string[] = [];
    await tick({ resolveOrchestrator: () => null, deliveryEngine: recordingEngine(posted), humanRung: "explicit-only",
      loadHumanRegistry: () => ({ ok: false as const, error: "registry projection missing" }) });
    expect(posted).toEqual([baton.qitemId]);
  });

  it("HUMAN RUNG SETTING: defaults to always; explicit-only resolves from the env; other values are refused", async () => {
    const mod = await ladderMod();
    const missingConfig = `/tmp/openrig-811-missing-${process.pid}-${Date.now()}.json`;
    const store = new SettingsStore(missingConfig);
    expect(store.resolveOne("queue.wake_human_rung" as never)).toMatchObject({ value: "always", source: "default" });
    expect(mod.DEFAULT_WAKE_HUMAN_RUNG).toBe("always");
    process.env.OPENRIG_QUEUE_WAKE_HUMAN_RUNG = "explicit-only";
    try {
      expect(store.resolveOne("queue.wake_human_rung" as never)).toMatchObject({ value: "explicit-only", source: "env" });
      expect(() => store.set("queue.wake_human_rung" as never, "never")).toThrow(/always.*explicit-only/);
    } finally {
      delete process.env.OPENRIG_QUEUE_WAKE_HUMAN_RUNG;
    }
  });

  // ── G7: F5 — THE S02 SEAM HOLDS ──────────────────────────────────────────────

  it("SEAM (live ladder): a baton under a live ladder produces ZERO S02 undelivered findings", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 10);
    await tick(); // one attempt marker → live ladder
    await runStuckSweep({
      db,
      queueRepo: repo,
      status: createStuckSweepStatus(),
      resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60,
      log: () => {},
    });
    const findings = repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG));
    expect(findings.filter((f) => (f.tags ?? []).some((t) => t.endsWith(`:${baton.qitemId}`)))).toHaveLength(0);
  });

  it("SEAM: the existing aggregate owns recovery after exhaustion; two sweeps do not create another obligation", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      repo.transitionLog.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${a}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    outcomes["orch@r"] = "failed:tmux session not found";
    await tick(); // orchestrator rung fails
    ageMarkers(baton.qitemId, 30);
    await tick(); // operator rung + exhausted
    const sweep = () =>
      runStuckSweep({
        db,
        queueRepo: repo,
        status: createStuckSweepStatus(),
        resolveOrchestrator: () => null,
        unclaimedAgeMinutes: 60,
        log: () => {},
      });
    await sweep();
    await sweep();
    const findings = repo
      .list({ limit: 500 })
      .filter(
        (i) =>
          (i.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG) &&
          (i.tags ?? []).some((t) => t.endsWith(`:${baton.qitemId}`)),
      );
    expect(findings).toHaveLength(0);
    expect(await escalationRowsFor("worker@r")).toHaveLength(1);
  });

  // ── G8: F6 — THE LADDER SURVIVES RESTART BY DERIVATION ───────────────────────

  it("RESTART KEEPS THE COUNT: two recorded attempts survive a restart — the next attempt is 3/3, never 1/3 (reset-count RED)", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 60);
    await tick();
    ageMarkers(baton.qitemId, 10);
    await tick();
    // "Restart": the tick holds NO memory — everything derives from the transitions.
    ageMarkers(baton.qitemId, 10);
    await tick();
    const attempts = markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX);
    expect(attempts).toHaveLength(3);
    expect(attempts[2]).toMatch(/3\/3/);
  });

  it("RESTART KEEPS THE RUNG: a recorded orchestrator rung survives a restart — the ladder advances to operator, never forgets (forgotten-ladder RED)", async () => {
    const baton = await mkBaton();
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      repo.transitionLog.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${a}/3 outcome=failed:tmux session not found`,
      });
    }
    repo.transitionLog.append({
      qitemId: baton.qitemId,
      state: "pending",
      actorSession: "wake-ladder@system",
      transitionNote: `${LADDER_RUNG_PREFIX} orchestrator -> orch@r outcome=failed:tmux session not found reason=wake failed 3 times over 45 min`,
    });
    ageMarkers(baton.qitemId, 30);
    await tick(); // fresh derivation: must advance to operator, not restart retries
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(3); // no new attempts
    const rungs = markersOf(baton.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs).toHaveLength(2);
    expect(rungs[1]).toMatch(/operator/);
  });

  // ── S16 — PROVIDER LIMITS PARK ON ONE SHARED TIMER ─────────────────────────

  it("#48: a held created row that isn't an agent's held wake keeps its own path at a usage limit: it isn't parked", async () => {
    const now = new Date();
    const jobs = new WatchdogJobsRepository(db, () => now);
    repo.attachWatchdogJobsRepository(jobs);
    const raised = await repo.create({ sourceSession: "daemon@kernel", destinationSession: "dev-a@r", body: "an OpenRig notice", nudge: false });
    setNudgeResult(raised.qitemId, "retained:typing_guard", 45);
    ageCreated(raised.qitemId, 45);
    await tick({
      now,
      usageLimitJitterSeconds: 0,
      getProviderReadModel: async () => ({
        bindings: [],
        signals: [{
          provider: "claude" as const,
          seatSession: "dev-a@r",
          sourceClass: "provider_statusline" as const,
          authority: "account_cross_device" as const,
          window: "five_hour",
          usedPercent: 100,
          resetsAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
          asOf: now.toISOString(),
          staleAfter: new Date(now.getTime() + 30 * 60_000).toISOString(),
          supportsNotification: false,
          automationUse: "allow_switch_decision" as const,
        }],
      }),
    });
    expect(repo.getById(raised.qitemId)!.state).toBe("pending");
    expect(markersOf(raised.qitemId, LADDER_RUNG_PREFIX)).toHaveLength(0);
  });

  it("USAGE LIMIT SUPPRESSES WRONG RUNGS: three Claude seats share one blocker timer and zero retry/escalation attempts", async () => {
    const now = new Date();
    const reset = new Date(now.getTime() + 15 * 60_000).toISOString();
    const staleAfter = new Date(now.getTime() + 30 * 60_000).toISOString();
    const jobs = new WatchdogJobsRepository(db, () => now);
    repo.attachWatchdogJobsRepository(jobs);
    const batons = await Promise.all([
      mkBaton("dev-a@r"),
      mkBaton("dev-b@r"),
      mkBaton("dev-c@r"),
    ]);
    for (const baton of batons) setNudgeResult(baton.qitemId, "failed:provider usage limit", 10);

    const result = await tick({
      now,
      usageLimitJitterSeconds: 0,
      getProviderReadModel: async () => ({
        bindings: [],
        signals: ["dev-a@r", "dev-b@r", "dev-c@r"].map((seatSession, index) => ({
          provider: "claude" as const,
          seatSession,
          sourceClass: "provider_statusline" as const,
          authority: "account_cross_device" as const,
          window: "five_hour",
          usedPercent: index === 0 ? 100 : 75,
          resetsAt: reset,
          asOf: now.toISOString(),
          staleAfter,
          supportsNotification: false,
          automationUse: "allow_switch_decision" as const,
        })),
      }),
    });

    expect(calls).toEqual([]);
    expect(result.actions).toHaveLength(3);
    expect(result.actions.every((action) => action.action === "park-usage-limit")).toBe(true);
    const blockers = repo.list({ limit: 500 }).filter((row) => row.tags?.includes(USAGE_LIMIT_BLOCKER_TAG));
    expect(blockers).toHaveLength(1);
    expect(batons.map((row) => repo.getById(row.qitemId)?.state)).toEqual(["blocked", "blocked", "blocked"]);
    expect(new Set(batons.map((row) => repo.getById(row.qitemId)?.blockedOn))).toEqual(new Set([blockers[0]!.qitemId]));
    expect((db.prepare("SELECT COUNT(*) AS n FROM watchdog_jobs WHERE state = 'active'").get() as { n: number }).n).toBe(1);
    for (const baton of batons) {
      expect(repo.getParkWakeStatus(baton.qitemId)).toMatchObject({
        kind: "blocker",
        ref: blockers[0]!.qitemId,
        live: true,
        expiresAt: reset,
      });
    }

    await tick({
      now,
      usageLimitJitterSeconds: 0,
      getProviderReadModel: async () => ({ bindings: [], signals: [] }),
    });
    expect(repo.list({ limit: 500 }).filter((row) => row.tags?.includes(USAGE_LIMIT_BLOCKER_TAG))).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it("slice 01: a ladder tick over the real provider service with usage windows on starts no native read", async () => {
    const fake = makeFakeCodex();
    fake.setPlan({ mode: "ok", account: ACCOUNT_ANSWER, rateLimits: rateLimitsAnswer({ secondaryUsed: 100 }) });
    const windows = new CodexUsageWindows({
      read: codexUsageReader({ launchPath: `${fake.binDir}${nodePath.delimiter}${process.env.PATH}`, codexHome: fake.codexHome, deadlineMs: 5_000 }),
    });
    const svc = new ProviderServiceImpl({
      db,
      listRigs: () => [],
      env: { CODEX_HOME: fake.codexHome } as NodeJS.ProcessEnv,
      usageWindows: { enabled: () => true, windows },
    });
    let reads = 0;
    const getProviderReadModel = () => { reads += 1; return svc.getReadModel(); };
    await tick({ now: new Date(), usageLimitJitterSeconds: 0, getProviderReadModel });
    await tick({ now: new Date(), usageLimitJitterSeconds: 0, getProviderReadModel });
    expect(reads).toBe(2);
    expect(fake.spawns()).toBe(0);
  });

  it("A FAILED EXPIRY WAKE RESUMES the shipped ladder after the provider reset", async () => {
    const now = new Date();
    const resetDate = new Date(now.getTime() + 60_000);
    const reset = resetDate.toISOString();
    const staleAfter = new Date(now.getTime() + 5 * 60_000).toISOString();
    const jobs = new WatchdogJobsRepository(db, () => now);
    repo.attachWatchdogJobsRepository(jobs);
    repo.attachOutbox(new OutboxHandler(db));
    repo.attachTransport({
      async send() {
        return { ok: false, error: "still usage-limited" };
      },
    });
    const baton = await mkBaton("dev-a@r");
    setNudgeResult(baton.qitemId, "failed:provider usage limit", 10);
    const model = {
      bindings: [],
      signals: [{
        provider: "claude" as const,
        seatSession: "dev-a@r",
        sourceClass: "provider_statusline" as const,
        authority: "account_cross_device" as const,
        window: "five_hour",
        usedPercent: 100,
        resetsAt: reset,
        asOf: now.toISOString(),
        staleAfter,
        supportsNotification: false,
        automationUse: "allow_switch_decision" as const,
      }],
    };

    await tick({
      now,
      usageLimitJitterSeconds: 0,
      getProviderReadModel: async () => model,
    });
    const blockerId = repo.getById(baton.qitemId)?.blockedOn;
    const timerId = blockerId ? repo.getParkWakeStatus(blockerId)?.ref : undefined;
    expect(timerId).toBeTruthy();

    repo.recordWatchdogWakeAttempt(timerId!, "failed:synthetic timer target");
    await repo.drainPendingWakeIntents();
    expect(repo.getById(baton.qitemId)).toMatchObject({
      state: "pending",
      lastNudgeResult: "failed:still usage-limited",
    });

    const afterReset = new Date(resetDate.getTime() + 6 * 60_000);
    await tick({
      now: afterReset,
      usageLimitJitterSeconds: 0,
      getProviderReadModel: async () => model,
    });
    expect(calls).toEqual([{ qitemId: baton.qitemId, target: "dev-a@r" }]);
    expect(markersOf(baton.qitemId, LADDER_ATTEMPT_PREFIX)).toHaveLength(1);
  });

  it("UNKNOWN STAYS UNKNOWN: unparseable provider evidence takes the shipped retry path unchanged", async () => {
    const baton = await mkBaton("dev-unknown@r");
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 10);
    await tick({
      getProviderReadModel: async () => ({
        bindings: [],
        signals: [{
          provider: "claude" as const,
          seatSession: "dev-unknown@r",
          sourceClass: "unknown" as const,
          authority: "unknown" as const,
          asOf: new Date().toISOString(),
          unknownReason: "no reset fidelity",
          automationUse: "do_not_automate" as const,
        }],
      }),
    });

    expect(calls).toEqual([{ qitemId: baton.qitemId, target: "dev-unknown@r" }]);
    expect(repo.getById(baton.qitemId)?.state).toBe("pending");
  });

  // ── Production identity resolution (fix round: review-r2 NOT-CLEAR) ─────────

  it("DEFAULT ORCHESTRATOR RESOLUTION: production identity shapes resolve through the session binding — dotted logical ids, dash-form canonical sessions, no string derivation", async () => {
    // The live-fleet shape: `orch-lead@r` binds a node whose logical_id is `orch.lead`.
    const orchNode = bindSeat("orch-lead@r", "orch.lead");
    const workerNode = bindSeat("worker-b2@r", "worker.b2");
    db.prepare(
      "INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES ('e1', 'rig-r', ?, ?, 'delegates_to')",
    ).run(orchNode, workerNode);
    const row = await mkBaton("worker-b2@r");
    setNudgeResult(row.qitemId, "failed:tmux session not found", 120);
    // Past the cap so the escalation resolves the orchestrator via the default resolver.
    for (let a = 1; a <= 3; a++) {
      repo.transitionLog.append({
        qitemId: row.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${a}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(row.qitemId, 30);
    await tick({ resolveOrchestrator: undefined }); // exercise the default
    const escRows = await escalationRowsFor("worker-b2@r");
    expect(escRows).toHaveLength(1);
    // The parent's CURRENT canonical session binding — never a synthesized logical_id@rig.
    expect(escRows[0]!.destinationSession).toBe("orch-lead@r");
    const rungs = markersOf(row.qitemId, LADDER_RUNG_PREFIX);
    expect(rungs.some((r) => /orchestrator -> orch-lead@r/.test(r))).toBe(true);
  });

  it("SELF-SKIP IS VISIBLE (operator floor end-to-end): with no orchestrator, the operator rung produces an OPEN escalation row exposed by the escalations view and the health status", async () => {
    const baton = await mkBaton("worker-c3@r");
    bindSeat("worker-c3@r", "worker.c3"); // bound seat, but no delegates_to parent
    setNudgeResult(baton.qitemId, "failed:tmux session not found", 120);
    for (let a = 1; a <= 3; a++) {
      repo.transitionLog.append({
        qitemId: baton.qitemId,
        state: "pending",
        actorSession: "wake-ladder@system",
        transitionNote: `${LADDER_ATTEMPT_PREFIX} ${a}/3 outcome=failed:tmux session not found`,
      });
    }
    ageMarkers(baton.qitemId, 30);
    const mod = await ladderMod();
    const status = mod.createWakeLadderStatus();
    await tick({ resolveOrchestrator: undefined, status });
    // The rungs recorded and the ladder ended...
    expect(markersOf(baton.qitemId, LADDER_RUNG_PREFIX).some((r) => /operator/.test(r))).toBe(true);
    expect(markersOf(baton.qitemId, LADDER_EXHAUSTED_PREFIX)).toHaveLength(1);
    // ...and the escalation OBJECT exists: an open row, visible on both floor surfaces.
    const escRows = await escalationRowsFor("worker-c3@r");
    expect(escRows).toHaveLength(1);
    expect(escRows[0]!.state).toBe("pending");
    expect(escRows[0]!.destinationSession).not.toBe("worker-c3@r"); // never INTO the dead seat
    const view = new ViewProjector(db).show("escalations");
    expect(view.rows.map((r) => r.qitem_id)).toContain(escRows[0]!.qitemId);
    expect(status.snapshot().escalationsOpen).toBeGreaterThanOrEqual(1);
  });

  // ── Config surface ───────────────────────────────────────────────────────────

  it("FOUNDER DEFAULTS: retry cadence 300s, cap 3, unconfirmed window 30min, swap grace 180s — daemon store and module constants twinned", async () => {
    const mod = await ladderMod();
    expect(mod.DEFAULT_WAKE_RETRY_INTERVAL_SECONDS).toBe(300);
    expect(mod.DEFAULT_WAKE_RETRY_CAP).toBe(3);
    expect(mod.DEFAULT_WAKE_UNCONFIRMED_WINDOW_MINUTES).toBe(30);
    expect(mod.DEFAULT_WAKE_SWAP_GRACE_SECONDS).toBe(180);
    expect(mod.drawUsageLimitJitterSeconds(() => 0)).toBe(30);
    expect(mod.drawUsageLimitJitterSeconds(() => 0.999_999)).toBe(90);
    const missingConfig = `/tmp/openrig-s01-missing-${process.pid}-${Date.now()}.json`;
    const store = new SettingsStore(missingConfig);
    expect(store.resolveOne("queue.wake_retry_interval_seconds" as never)).toMatchObject({ value: 300, source: "default" });
    expect(store.resolveOne("queue.wake_retry_cap" as never)).toMatchObject({ value: 3, source: "default" });
    expect(store.resolveOne("queue.wake_unconfirmed_window_minutes" as never)).toMatchObject({ value: 30, source: "default" });
    expect(store.resolveOne("queue.wake_swap_grace_seconds" as never)).toMatchObject({ value: 180, source: "default" });
  });

  // ── Permission prompt read clear: the alert each seat's clear bounds ─────────

  const CLEARED_NOTE = "prompt escalation: the seat's prompt read clear";
  const clearMarks = (qitemId: string) => repo.listTransitions(qitemId)
    .filter(t => t.actorSession === "wake-ladder@system" && t.transitionNote === CLEARED_NOTE).length;
  const readClear = (...seats: Array<[string, string]>) => (only?: string) => seats
    .filter(([dest]) => !only || dest === only)
    .map(([destination, episode]) => ({ destination, episode, state: "clear" as const,
      observedAt: new Date().toISOString(), evidenceRef: "retained hook" }));
  async function closedAlert(tags: string[], minutesAgo: number): Promise<string> {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "desk@r", body: "alert", tags, nudge: false });
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?")
      .run(new Date(Date.UTC(2026, 0, 1, 12) - minutesAgo * 60_000).toISOString(), row.qitemId);
    repo.update({ qitemId: row.qitemId, actorSession: "desk@r", state: "done", closureReason: "no-follow-on" } as never);
    return row.qitemId;
  }

  it("seats read clear in one tick with no prompt alert: nothing is marked and no row appears", async () => {
    await tick({ readPermissionPrompts: readClear(["a-seat@r", "e1"], ["b-seat@r", "e1"]) });
    expect(repo.list({ limit: 100 })).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM queue_transitions WHERE transition_note = ?").get(CLEARED_NOTE)).toEqual({ n: 0 });
  });

  it("seats read clear in one tick: each marks only its newest closed alert of that episode, ties to the higher id", async () => {
    const { PROMPT_ALERT_TAG: alert } = await ladderMod();
    const episode = (dest: string, ep: string, rest = "after:start") => `prompt-episode:${dest}|permission-hook:${ep}|${rest}`;
    const aOld = await closedAlert([alert, episode("a-seat@r", "e1")], 30);
    const aTie = [
      await closedAlert([alert, episode("a-seat@r", "e1", "prompt:2026-01-01T11:50:00.000Z|after:start")], 10),
      await closedAlert([alert, episode("a-seat@r", "e1", "prompt:2026-01-01T11:50:00.000Z|after:start")], 10),
    ];
    // Newer, but not the seat's episode: another episode that shares its text, another seat that shares its name,
    // a row without the alert tag, and a seat that read nothing.
    const others = [
      await closedAlert([alert, episode("a-seat@r", "e10")], 5),
      await closedAlert([alert, episode("a-seat@r2", "e1")], 4),
      await closedAlert([episode("a-seat@r", "e1")], 3),
      await closedAlert([alert, episode("c-seat@r", "e1")], 1),
    ];
    // Seat b's newest alert already carries the clear: its older one stays unmarked.
    const bOld = await closedAlert([alert, episode("b-seat@r", "e1")], 20);
    const bNew = await closedAlert(["owner-decision", alert, episode("b-seat@r", "e1")], 2);
    repo.transitionLog.append({ qitemId: bNew, state: "done", actorSession: "wake-ladder@system", transitionNote: CLEARED_NOTE });

    await tick({ readPermissionPrompts: readClear(["a-seat@r", "e1"], ["b-seat@r", "e1"]) });

    const aPick = [...aTie].sort().at(-1)!;
    expect(clearMarks(aPick)).toBe(1);
    for (const id of [aOld, ...aTie.filter(id => id !== aPick), ...others, bOld]) expect(clearMarks(id)).toBe(0);
    expect(clearMarks(bNew)).toBe(1);
    // A second clear tick finds the same alerts already marked.
    await tick({ readPermissionPrompts: readClear(["a-seat@r", "e1"], ["b-seat@r", "e1"]) });
    expect(clearMarks(aPick)).toBe(1);
    expect(clearMarks(bNew)).toBe(1);
  });

  it("open newer alert keeps an older closed alert of the same episode unmarked", async () => {
    const { PROMPT_ALERT_TAG: alert } = await ladderMod();
    const tag = "prompt-episode:a-seat@r|permission-hook:e1|after:start";
    const older = await closedAlert([alert, tag], 20);
    const open = await repo.create({ sourceSession: "sender@r", destinationSession: "desk@r", body: "alert", tags: [alert, tag], nudge: false });
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(Date.UTC(2026, 0, 1, 12) - 60_000).toISOString(), open.qitemId);
    await tick({ readPermissionPrompts: readClear(["a-seat@r", "e1"]) });
    expect(repo.getById(open.qitemId)?.state).toBe("pending");
    expect(clearMarks(older)).toBe(0);
    expect(clearMarks(open.qitemId)).toBe(0);
  });

  it("an episode containing '|' still matches by prefix", async () => {
    const { PROMPT_ALERT_TAG: alert } = await ladderMod();
    const mine = await closedAlert([alert, "prompt-episode:a-seat@r|permission-hook:g|1|after:start"], 10);
    const other = await closedAlert([alert, "prompt-episode:a-seat@r|permission-hook:g|2|after:start"], 5);
    await tick({ readPermissionPrompts: readClear(["a-seat@r", "g|1"]) });
    expect(clearMarks(mine)).toBe(1);
    expect(clearMarks(other)).toBe(0);
  });

  it("alert-row reads per tick do not grow with the number of clear seats", async () => {
    const { PROMPT_ALERT_TAG: alert } = await ladderMod();
    const seats = ["s1@r", "s2@r", "s3@r", "s4@r", "s5@r", "s6@r"];
    for (const s of seats) await closedAlert([alert, `prompt-episode:${s}|permission-hook:e1|after:start`], 10);
    const reads = async (n: number) => {
      let count = 0;
      const spied = db as unknown as { prepare: (sql: string) => Record<string, (...a: unknown[]) => unknown> };
      const original = spied.prepare;
      spied.prepare = function (sql: string) {
        const st = original.call(db, sql);
        if (sql.includes('"wake-prompt-refusal"')) for (const m of ["get", "all", "iterate"]) {
          const f = st[m].bind(st);
          st[m] = (...a: unknown[]) => { count++; return f(...a); };
        }
        return st;
      };
      try { await tick({ readPermissionPrompts: readClear(...seats.slice(0, n).map(s => [s, "e1"] as [string, string])) }); }
      finally { spied.prepare = original; }
      return count;
    };
    const one = await reads(1);
    const six = await reads(6);
    expect(one).toBeGreaterThan(0);
    expect(six).toBe(one);
  });
});

describe("wake ladder retry — envelope sender", () => {
  it("a default ladder retry is sent as OpenRig and keeps the row's source visible in the body", async () => {
    const db = cloneAllMigrationsTestDb();
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
    const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@r", toSession: "worker@r", nudge: false });
    db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?").run(
      new Date(Date.now() - 10 * 60_000).toISOString(),
      "failed:tmux session not found",
      created.qitemId,
    );
    const maybeNudge = vi.spyOn(repo, "maybeNudge").mockResolvedValue();
    const mod = await ladderMod();
    await mod.runWakeLadderTick({
      db,
      queueRepo: repo,
      resolveOrchestrator: () => "orch@r",
      retryIntervalSeconds: 300,
      retryCap: 3,
      unconfirmedWindowMinutes: 30,
      swapGraceSeconds: 180,
      log: () => {},
    });
    // The body is the default handoff nudge text, plus only the row-source suffix.
    expect(maybeNudge).toHaveBeenCalledWith(
      created.qitemId,
      "worker@r",
      true,
      "daemon@kernel",
      `${renderQueueHandoffNudge(created.qitemId, null)} Row source: relay@r.`,
      "openrig",
    );
    db.close();
  });
});
