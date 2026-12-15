import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { runWakeLadderTick, PROMPT_ALERT_TAG } from "../src/domain/queue-wake-ladder.js";
import { runStuckSweep, createStuckSweepStatus } from "../src/domain/queue-stuck-sweep.js";
import { nativeAskHoldsPrompt } from "../src/domain/runner-permissions.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "review@team";
const LEAD = "lead@team";
describe("a seat's permission wait, from a verified prompt to its answer or an unreadable state", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let needsInput: { count: number; reason: string | null };
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    needsInput = { count: 1, reason: "permission_prompt" };
    repo.attachActivityReader(() => ({ activity: "idle", needsInput, decidedBy: "self-report" }) as never);
  });
  afterEach(() => db.close());
  async function work(): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: LEAD, destinationSession: SEAT, body: "review", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: SEAT });
    const past = new Date(Date.now() - 60 * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(past, past, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, row.qitemId);
    return row;
  }
  const observe = (state: "blocked" | "clear" | "unknown") => repo.attachPermissionPromptReader(() => [{ destination: SEAT, episode: "e1", state,
    observedAt: new Date().toISOString(), evidenceRef: "isolated fixture" }]);
  const ladder = (state: "blocked" | "clear" | "unknown") => {
    observe(state);
    return runWakeLadderTick({ db, queueRepo: repo,
    resolveOrchestrator: () => LEAD, readPermissionPrompts: destination => repo.readPermissionPrompts(destination),
    attemptWake: async () => "failed:inert", retryIntervalSeconds: 300, retryCap: 3,
    unconfirmedWindowMinutes: 30, swapGraceSeconds: 0, log: () => {} });
  };
  const sweep = () => runStuckSweep({ db, queueRepo: repo, status: createStuckSweepStatus(),
    resolveOrchestrator: () => LEAD, unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false });
  const findings = (id: string) => repo.list({ limit: 500 }).filter(r => r.tags?.includes(`stuck-sweep:stalled-after-claim:${id}`));
  const alerts = () => repo.list({ limit: 500 }).filter(r => r.tags?.includes(PROMPT_ALERT_TAG));

  it("control: a verified prompt suspends the claim and a clear prompt restores ordinary recovery", async () => {
    const row = await work();
    await ladder("blocked"); await sweep();
    expect(alerts()).toHaveLength(1); expect(findings(row.qitemId)).toHaveLength(0);
    needsInput = { count: 0, reason: null };
    await ladder("clear"); await sweep();
    expect(findings(row.qitemId)).toHaveLength(1);
  });
  it("an active native question also suspends stall recovery without a duplicate prompt alert", async () => {
    const row = await work();
    await repo.create({ sourceSession: SEAT, destinationSession: LEAD, body: "person's pending decision", nudge: false,
      tags: ["runner-permission", "permission-native-hook:claude-code",
        `permission-answer-by:${new Date(Date.now() + 60 * 60_000).toISOString()}`] });
    expect(nativeAskHoldsPrompt(db, SEAT)).toBe(true);
    await ladder("blocked"); await sweep();
    expect(alerts()).toHaveLength(0);
    expect(repo.waitingView(row.qitemId)?.nextBackstop.mechanism).toBe("waiting on the person at a permission prompt");
    expect(findings(row.qitemId)).toHaveLength(0);
    needsInput = { count: 0, reason: null };
    await ladder("clear"); await sweep();
    expect(findings(row.qitemId)).toHaveLength(1);
  });
  it("control: unreadable prompt state with no alert keeps ordinary recovery", async () => {
    const row = await work();
    needsInput = { count: 0, reason: null };
    await ladder("unknown"); await sweep();
    expect(findings(row.qitemId)).toHaveLength(1);
  });
  it("unreadable prompt state after a verified prompt also keeps ordinary recovery", async () => {
    const row = await work();
    await ladder("blocked");
    needsInput = { count: 0, reason: null };
    await ladder("unknown");
    expect(alerts()[0].state).not.toBe("done");
    expect(repo.waitingView(row.qitemId)?.nextBackstop.mechanism).not.toContain("permission prompt");
    await sweep();
    expect(findings(row.qitemId)).toHaveLength(1);
  });
  it("the view and both claim sweeps wait before the first ladder tick", async () => {
    const row = await work();
    db.prepare("UPDATE queue_items SET closure_required_at = ? WHERE qitem_id = ?")
      .run(new Date(Date.now() - 60 * 60_000).toISOString(), row.qitemId);
    observe("blocked");
    expect(repo.waitingView(row.qitemId)?.nextBackstop.mechanism).toBe("waiting on the person at a permission prompt");
    const result = await sweep();
    expect(result.findings.filter(f => f.qitemId === row.qitemId && f.action === "created")).toEqual([]);
    expect(alerts()).toHaveLength(0);
    observe("clear"); needsInput = { count: 0, reason: null };
    const after = await sweep();
    expect(after.findings.some(f => f.qitemId === row.qitemId && f.action === "created")).toBe(true);
  });
  it("a failed read preserves ordinary recovery without a false wait", async () => {
    const row = await work();
    needsInput = { count: 0, reason: null };
    repo.attachPermissionPromptReader(() => { throw new Error("fixture unreadable"); });
    expect(repo.waitingView(row.qitemId)?.nextBackstop.mechanism).not.toContain("permission prompt");
    await sweep();
    expect(findings(row.qitemId)).toHaveLength(1);
  });
});
