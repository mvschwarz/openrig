// A seat stopped at a permission prompt is waiting on the person, not stuck. The wake ladder's alert for it says so, asks
// whoever holds it to tell the person rather than answer, and carries the seat's own claimed work, so the stuck sweep leaves
// that work to the alert instead of calling it stalled. Once the prompt reads clear, the alert retires and the sweep takes
// the work back. A real queue and SQLite store; only the prompt reading is supplied.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { runWakeLadderTick, PROMPT_ALERT_TAG } from "../src/domain/queue-wake-ladder.js";
import { runStuckSweep, createStuckSweepStatus } from "../src/domain/queue-stuck-sweep.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "dev-review@starter";
const LEAD = "dev-build@starter";

describe("a permission prompt is the person's to answer", () => {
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

  /** Work the lead handed the seat, claimed an hour ago with nothing since: past the stall threshold. */
  async function claimedWork(): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: LEAD, destinationSession: SEAT, body: "review the change", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: SEAT });
    const past = new Date(Date.now() - 60 * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(past, past, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, row.qitemId);
    return row;
  }

  const prompt = (state: "blocked" | "clear") => () => [{ destination: SEAT, episode: "e1", state,
    observedAt: new Date().toISOString(), evidenceRef: "permission hook" }];
  const ladder = (state: "blocked" | "clear") => {
    repo.attachPermissionPromptReader(prompt(state));
    return runWakeLadderTick({ db, queueRepo: repo, resolveOrchestrator: () => LEAD,
    readPermissionPrompts: prompt(state), attemptWake: async () => "failed:inert", retryIntervalSeconds: 300, retryCap: 3,
    unconfirmedWindowMinutes: 30, swapGraceSeconds: 0, log: () => {} });
  };
  const sweep = () => runStuckSweep({ db, queueRepo: repo, status: createStuckSweepStatus(), resolveOrchestrator: () => LEAD,
    unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false });
  const alerts = () => repo.list({ limit: 500 }).filter(r => (r.tags ?? []).includes(PROMPT_ALERT_TAG)
    && (r.tags ?? []).includes(`prompt-destination:${SEAT}`));
  const sweepFindingsFor = (qitemId: string) => repo.list({ limit: 500 })
    .filter(r => (r.tags ?? []).includes(`stuck-sweep:stalled-after-claim:${qitemId}`));

  it("its alert asks the person while current permission evidence keeps claimed work out of the sweep", async () => {
    const work = await claimedWork();
    await ladder("blocked");
    const [alert] = alerts();
    expect(alert).toBeDefined();
    // The seat's lead holds it, as before, to tell the person; never the prompted seat itself.
    expect(alert!.destinationSession).toBe(LEAD);
    expect(alert!.summary).toMatch(/^Waiting on the person: Seat dev-review@starter is waiting on the person at a permission prompt/);
    expect(alert!.body).toContain("WAITING ON THE PERSON (a permission prompt)");
    expect(alert!.body).toContain("Tell them what it asks; don't answer it for them.");
    expect(alert!.body).not.toContain("WAKE ESCALATION");
    expect(repo.waitingView(work.qitemId)?.nextBackstop.mechanism).toBe("waiting on the person at a permission prompt");

    const result = await sweep();
    expect(result.findings.filter(f => f.qitemId === work.qitemId && f.action === "created")).toEqual([]);
    expect(sweepFindingsFor(work.qitemId)).toEqual([]);
  });

  it("once the prompt reads clear, the alert retires and the sweep takes the work back", async () => {
    const work = await claimedWork();
    await ladder("blocked");
    const [alert] = alerts();
    expect(alert).toBeDefined();

    needsInput = { count: 0, reason: null };
    await ladder("clear");
    expect(repo.getById(alert!.qitemId)?.state).toBe("done");
    // The retired alert no longer holds the seat's own work: a stall after the answer is ordinary stuck work.
    expect(repo.getById(alert!.qitemId)?.tags).not.toContain(`recovery-for:${work.qitemId}`);

    const result = await sweep();
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: "stalled-after-claim", qitemId: work.qitemId, action: "created" }));
  });
});
