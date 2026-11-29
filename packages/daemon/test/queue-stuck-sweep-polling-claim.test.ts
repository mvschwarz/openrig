// Reading 11: on a network hub, a connected OpenRig's seat claims its items and its connector reports their progress a
// batch at a time, so a claimed item can sit with no queue change while its result waits its turn. The connector reads
// the seat's pending queue every pass (a check-in, recorded by the list route), so the sweep files no stall for a claim
// whose owner keeps checking in. One that stopped checking in (a dead connector) is still raised, and so is a claim held
// past the working ceiling.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { queueRoutes } from "../src/routes/queue.js";
import { WORKING_ACTIVITY_CEILING_MINUTES } from "../src/domain/queue-pickup.js";
import { createStuckSweepStatus, runStuckSweep, STUCK_SWEEP_FINDING_TAG } from "../src/domain/queue-stuck-sweep.js";

import { SessionRegistry } from "../src/domain/session-registry.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { buildExecutionView } from "../src/domain/execution-view.js";

const MEMBER = "alex@hub";

describe("stuck sweep: a claim held by a seat that picks up its work by polling", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, {
      validateRig: () => true,
      resolveSessionAddresses: name => new SessionRegistry(db).sessionAddresses(name),
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
      isHostedMember: (d) => d === MEMBER,
      hostedWake: () => null,
      hostedMembers: () => [],
    });
    db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES ('rig-hub', 'hub')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-lead', 'rig-hub', 'lead', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-lead', 'node-lead', 'lead@hub', 'running', '2026-07-02 12:00:00')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-lead', 'node-lead', 'tmux', 'lead@hub', '%1')").run();
  });
  afterEach(() => db.close());

  /** The connector's pass: the seat reads its own queue through the list route, as the MCP list tool does. */
  async function connectorPass(): Promise<void> {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("eventBus" as never, bus as never);
      c.set("queueRepo" as never, repo as never);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    const res = await app.request(`/api/queue/list?as=${MEMBER}&activeOnly=1&compact=1&limit=100`, { headers: { "X-OpenRig-Session": MEMBER } });
    expect(res.status).toBe(200);
  }

  /** An item the seat claimed `minutes` ago, with no queue change since. */
  async function claimedItem(minutes: number): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: "lead@hub", destinationSession: MEMBER, body: "work", summary: "work", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: MEMBER });
    const at = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(at, at, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(at, row.qitemId);
    return repo.getById(row.qitemId)!;
  }

  async function sweep() {
    return runStuckSweep({ db, queueRepo: repo, status: createStuckSweepStatus(), resolveOrchestrator: () => null, unclaimedAgeMinutes: 60,
      log: () => {}, isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null });
  }
  const stallFindings = (row: QueueItem): QueueItem[] => repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG)
    && (i.body ?? "").startsWith("STUCK SWEEP FINDING (stalled-after-claim)") && (i.body ?? "").includes(`row: ${row.qitemId}`));

  it.each(["pickup", "execution-lane", "execution-park"].flatMap(surface => [false, true].map(reverse => ({surface, reverse}))))("alias check-in agrees at $surface (reverse=$reverse)", async ({surface, reverse}) => {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-alex', 'rig-hub', 'alex', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-alex', 'node-alex', 'r01-alex', 'running', '2026-07-02 12:00:00')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-alex', 'node-alex', 'tmux', 'r01-alex', '%2')").run();
    expect(new SessionRegistry(db).sessionAddresses(MEMBER)).toContain("r01-alex");
    const row = await claimedItem(10);
    const destination = reverse ? "r01-alex" : MEMBER;
    const sender = reverse ? MEMBER : "r01-alex";
    db.prepare("UPDATE queue_items SET destination_session = ? WHERE qitem_id = ?").run(destination, row.qitemId);
    repo.recordInboxCheckIn(destination, new Date(Date.now() - 20 * 60_000));
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(["mission:alias-qa", "slice:01-check"]), row.qitemId);
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("eventBus" as never, bus as never);
      c.set("queueRepo" as never, repo as never);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    const response = await app.request(`/api/queue/list?as=${destination}&activeOnly=1&compact=1`, { headers: { "X-OpenRig-Session": sender } });
    expect(response.status).toBe(200);
    expect(repo.getById(row.qitemId)!.pickup).toMatchObject({ state: "working", grace: "polling-check-in" });
    async function assertSurface(state: string) {
      if (surface === "pickup") {
        expect(new ViewProjector(db, bus).show("pickup").rows.find(r => r.qitem_id === row.qitemId)).toMatchObject({ pickup_state: state });
      } else {
        const doc = await buildExecutionView({db, slicesRoot: () => null}, {mission: "alias-qa"});
        const rows = doc[surface === "execution-lane" ? "q1_lanes" : "q5_park"] as Record<string, unknown>[];
        expect(rows.find(r => r.qitem_id === row.qitemId)).toMatchObject(surface === "execution-lane" ? {pickup: {state}} : {pickup_state: state});
      }
    }
    await assertSurface("working");
    db.prepare("UPDATE queue_inbox_checkins SET checked_at = ?").run(new Date(Date.now() - 20 * 60_000).toISOString());
    expect(repo.getById(row.qitemId)!.pickup?.state).toBe("stalled-after-claim");
    await assertSurface("stalled-after-claim");
  });

  it("fresh polling does not close an existing stall finding", async () => {
    const row = await claimedItem(30);
    await sweep();
    const [finding] = stallFindings(row);
    expect(finding).toBeDefined();
    await connectorPass();
    await sweep();
    expect(repo.getById(finding!.qitemId)!.state).not.toMatch(/done|cancelled/);
  });

  it("files no stall while the seat keeps checking in, and the row says why it reads working", async () => {
    const row = await claimedItem(10);
    expect(row.pickup?.state).toBe("stalled-after-claim");
    await connectorPass();
    expect(repo.getById(row.qitemId)!.pickup).toMatchObject({ state: "working", grace: "polling-check-in" });
    await sweep();
    expect(stallFindings(row)).toEqual([]);
  });

  it("still raises a claim whose seat stopped checking in (a dead connector), naming its last check-in", async () => {
    const row = await claimedItem(30);
    const last = new Date(Date.now() - 20 * 60_000);
    repo.recordInboxCheckIn(MEMBER, last);
    await sweep();
    const [finding, ...more] = stallFindings(row);
    expect(more).toEqual([]);
    expect(finding!.body).toContain(`owner last checked its queue at ${last.toISOString()}`);
  });

  it("still raises a claim held past the working ceiling, however often the seat checks in", async () => {
    const row = await claimedItem(WORKING_ACTIVITY_CEILING_MINUTES + 10);
    await connectorPass();
    await sweep();
    const [finding] = stallFindings(row);
    expect(finding!.body).toContain(`past its ${WORKING_ACTIVITY_CEILING_MINUTES} min ceiling`);
  });
});
