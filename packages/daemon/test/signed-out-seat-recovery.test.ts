// A seat whose agent is signed out of its provider (provider_auth_error) can't act on a finding until someone signs it in:
// one handed to it only fails at once. The stuck sweep sends that seat's stall finding to its parent route instead, saying the
// seat waits for sign-in. Not knowing the seat's sign-in state keeps the finding with the seat, as before.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { runStuckSweep, createStuckSweepStatus } from "../src/domain/queue-stuck-sweep.js";
import { seatSignedOut } from "../src/domain/agent-activity-store.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "lead@team";
const PARENT = "orch@team";

describe("stall recovery for a seat signed out of its provider", () => {
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    repo.attachActivityReader(() => ({ activity: "idle", needsInput: { count: 0, reason: null }, decidedBy: "self-report" }) as never);
  });
  afterEach(() => db.close());

  async function stalledClaim(): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: "person@team", destinationSession: SEAT, body: "the work", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: SEAT });
    const past = new Date(Date.now() - 60 * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(past, past, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, row.qitemId);
    return row;
  }
  const sweep = (signedOut: (session: string) => boolean) => runStuckSweep({ db, queueRepo: repo, status: createStuckSweepStatus(),
    resolveOrchestrator: (s) => s === SEAT ? PARENT : null, unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false,
    seatSignedOut: signedOut, resolveRecoveryAgentSeat: () => "recovery@team", resolveOperatorSeat: () => "operator@team" });
  const findingFor = (qitemId: string) => repo.list({ limit: 500 })
    .find(r => (r.tags ?? []).includes(`stuck-sweep:stalled-after-claim:${qitemId}`));

  it("sends the stall finding to the parent route, saying the seat waits for sign-in", async () => {
    const work = await stalledClaim();
    await sweep((s) => s === SEAT);
    const finding = findingFor(work.qitemId);
    expect(finding?.destinationSession).toBe(PARENT);
    expect(finding?.body).toContain(`${SEAT} is signed out of its provider (provider_auth_error) and waiting for sign-in, so this finding goes to its parent route ${PARENT}`);
  });

  it("keeps the finding with the seat when its sign-in state can't be read, as before", async () => {
    const work = await stalledClaim();
    await sweep(() => { throw new Error("activity store unreadable"); });
    expect(findingFor(work.qitemId)?.destinationSession).toBe(SEAT);
  });

  it.each([
    [[SEAT, PARENT], "recovery@team"],
    [[SEAT, PARENT, "recovery@team"], "operator@team"],
    [[SEAT, PARENT, "recovery@team", "operator@team"], "person@team"],
    [[SEAT, PARENT, "recovery@team", "operator@team", "person@team"], SEAT],
  ] as const)("skips confirmed signed-out recipients %j, choosing %s", async (unavailable, expected) => {
    const work = await stalledClaim();
    await sweep(s => (unavailable as readonly string[]).includes(s));
    expect(findingFor(work.qitemId)?.destinationSession).toBe(expected);
  });

  it("keeps a parent whose sign-in state is unknown eligible", async () => {
    const work = await stalledClaim();
    await sweep(s => { if (s === PARENT) throw new Error("unreadable"); return s === SEAT; });
    expect(findingFor(work.qitemId)?.destinationSession).toBe(PARENT);
  });

  it("reads signed out only from a current sign-in failure, and unknown otherwise", () => {
    const failure = (reason: string | null) => ({ latestUnsupersededProviderFailure: () => reason ? { reason } as never : null });
    expect(seatSignedOut(failure("provider_auth_error"), SEAT)).toBe(true);
    expect(seatSignedOut(failure("provider_billing_error"), SEAT)).toBe(false);
    expect(seatSignedOut(failure(null), SEAT)).toBe(false);
    expect(seatSignedOut({ latestUnsupersededProviderFailure: () => { throw new Error("unreadable"); } }, SEAT)).toBe(false);
    expect(seatSignedOut(undefined, SEAT)).toBe(false);
  });
});
