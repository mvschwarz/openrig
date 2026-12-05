// A person reached in the Feed and Steering only (a registered person with no connector binding) keeps the original
// question and gets no recovery card about it. Nothing can be posted to them, at any level, so the unclaimed sweep has no
// receipt to wait for; the ask waits on them where they're asked, as an ask without an alert does. Positive evidence
// only: an unreadable registry, an unregistered address, a reroute, a person with a binding, and an orphaned quiet-hours
// hold keep the existing handling. Real SQLite (all migrations), the real queue and the real stuck sweep, wired as the
// daemon wires it (no route override). No Slack. Native: NOT RUN.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { createStuckSweepStatus, runStuckSweep, STUCK_SWEEP_FINDING_TAG } from "../src/domain/queue-stuck-sweep.js";
import { runWakeLadderTick } from "../src/domain/queue-wake-ladder.js";

const SLACK = { kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UCUSTOMER" };
let bindings: any[] = [];
let readable = true;
const registry = () => readable
  ? { ok: true as const, entities: [{ entityId: "customer", class: "human" as const, displayName: "Customer", address: "customer@external",
      connectorBindings: bindings, prefs: { deliveryClass: "B" as const, availability: "available" as const } }] }
  : { ok: false as const, error: "registry unreadable (test)" };
const TOUR_QUESTION = [{ id: "price", question: "Beta price?", options: [{ id: "paid", label: "$29 a month" }, { id: "free", label: "Free" }] }];

describe("a person reached in the Feed and Steering only gets no recovery card about their own question", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  beforeEach(() => {
    bindings = [];
    readable = true;
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => registry() as any });
  });
  afterEach(() => db.close());

  const age = (row: QueueItem, minutes = 65) => {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, row.qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, row.qitemId);
  };
  const sweep = () => runStuckSweep({ db, queueRepo: repo, status: createStuckSweepStatus(), log: () => {}, isRegisteredHost: () => false });
  const findingsFor = (row: QueueItem) => repo.list({ limit: 500 }).filter((item) => (item.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG)
    && (item.tags ?? []).includes(`recovery-for:${row.qitemId}`));
  const openFindings = (row: QueueItem) => findingsFor(row).filter((f) => ["pending", "in-progress", "blocked"].includes(f.state));
  const ask = (destinationSession: string, extra: Record<string, unknown> = {}) => repo.create({
    sourceSession: "lead@r", destinationSession, body: "Pick one", summary: "A decision", evidenceRef: "/proof/x.md", nudge: false, ...extra });
  /** The original stays the person's: still pending, in the one attention membership every reader uses, and on Steering. */
  const stillTheirs = (row: QueueItem) => {
    expect(repo.getById(row.qitemId)?.state).toBe("pending");
    expect(repo.isCurrentHumanAsk(row.qitemId)).toBe(true);
    expect(repo.listAttention({}).map((i) => i.qitemId)).toContain(row.qitemId);
  };

  describe("exempt: the ask waits on them where they're asked", () => {
    const cases: Array<[string, () => Promise<QueueItem>]> = [
      ["a plain ask (classified ALERT by the default every-ask preset)", () => ask("customer@external", { humanIntent: "decision" })],
      ["an explicit --alert ask", () => ask("customer@external", { humanIntent: "decision", humanAlert: true })],
      ["a tour item with questions", () => ask("customer@external", { humanIntent: "decision", tags: ["tour"], humanQuestions: TOUR_QUESTION })],
      ["an ask to a registered alias, with no humanIntent", () => ask("customer@r")],
    ];
    it.each(cases)("%s: no recovery card, and the original stays theirs", async (_label, make) => {
      const row = await make();
      expect(repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)).toMatchObject({ ownerNotificationKind: "human-required" });
      age(row);
      await sweep();
      expect(findingsFor(row)).toHaveLength(0);
      stillTheirs(row);
      expect(repo.waitingView(row.qitemId)?.nextBackstop?.mechanism).toMatch(/^none \(on Steering and in the Feed for a person with no connector binding/);
    });
  });

  describe("controls: the existing handling stays", () => {
    it("a person with a connector binding and no receipt yet still gets the unclaimed finding", async () => {
      bindings = [SLACK];
      const row = await ask("customer@external", { humanIntent: "decision" });
      age(row);
      await sweep();
      expect(openFindings(row)).toHaveLength(1);
    });

    it("an unreadable registry is not evidence: the finding is filed as before", async () => {
      const row = await ask("customer@external", { humanIntent: "decision" });
      age(row);
      readable = false;
      await sweep();
      expect(openFindings(row)).toHaveLength(1);
    });

    it("an address no registered person resolves is not exempt", async () => {
      const row = await ask("stranger@external", { humanIntent: "decision" });
      age(row);
      await sweep();
      expect(openFindings(row).length).toBeGreaterThan(0);
    });

    it("an ask rerouted to an agent returns to agent rules", async () => {
      const row = await ask("customer@external", { humanIntent: "decision" });
      repo.routeToFallback(row.qitemId, "dev@r", "the person is unavailable");
      age(row);
      await sweep();
      expect(openFindings(row).length).toBeGreaterThan(0);
    });

    it("a person who gains a connector binding returns to the receipt rule", async () => {
      const row = await ask("customer@external", { humanIntent: "decision" });
      bindings = [SLACK];
      age(row);
      await sweep();
      expect(openFindings(row)).toHaveLength(1);
    });

    it("an orphaned quiet-hours hold stays a finding", async () => {
      const row = await ask("customer@external", { humanIntent: "decision" });
      const owner = repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)!;
      repo.update({ qitemId: row.qitemId, actorSession: "gateway@system",
        transitionNote: `delivery-decision: quiet-hold window=w1 occurrence=o1 revision=1 notification_key=${row.qitemId}:${owner.transitionId}` });
      age(row);
      await sweep();
      expect(openFindings(row)).toHaveLength(1);
    });
  });

  it("an open card filed while the person had a binding is settled by recovery resolution, with the reason, once they're Feed-only", async () => {
    bindings = [SLACK];
    const row = await ask("customer@external", { humanIntent: "decision" });
    age(row);
    await sweep();
    const [card] = openFindings(row);
    expect(card).toBeDefined();
    bindings = [];
    await sweep();
    const settled = repo.getById(card!.qitemId)!;
    expect(["done", "canceled"]).toContain(settled.state);
    const closing = repo.listTransitions(card!.qitemId).at(-1)!;
    expect(closing.transitionNote ?? "").toContain("on Steering and in the Feed for a person with no connector binding");
    stillTheirs(row);
    expect(openFindings(row)).toHaveLength(0);
  });

  it("the wake ladder leaves a Feed-only person's handoffs where they're asked, while a Slack person's alerted one still escalates", async () => {
    const work = () => repo.create({ sourceSession: "lead@r", destinationSession: "dev@r", body: "work", nudge: false });
    const handTo = async (humanAlert: boolean) => (await repo.handoff({ qitemId: (await work()).qitemId, fromSession: "dev@r",
      toSession: "customer@external", body: `handed ${humanAlert}`, summary: "Pick", evidenceRef: "/proof/l.md", nudge: false,
      ...(humanAlert ? { humanAlert: true } : {}) })).created;
    const plain = await handTo(false);
    const alerted = await handTo(true);
    const escalated: string[] = [];
    const deliveryEngine = { dispatchEscalation: async (row: QueueItem) => { escalated.push(row.qitemId); return { decision: "post", resolved: true, dispatched: true }; } };
    const tick = async (rows: QueueItem[]) => {
      // The wake a handoff to a person records: the gateway owns it, so the ladder reads it as unconfirmed.
      for (const row of rows) {
        db.prepare("UPDATE queue_items SET last_nudge_result = ?, last_nudge_attempt = ? WHERE qitem_id = ?")
          .run("gateway-owned: 'customer@external' is a virtual @external destination", new Date().toISOString(), row.qitemId);
      }
      for (let k = 1; k <= 6; k++) {
        await runWakeLadderTick({ db, queueRepo: repo, deliveryEngine: deliveryEngine as never, resolveOrchestrator: () => null, humanRung: "always",
          attemptWake: async () => "gateway-owned: test", loadHumanRegistry: () => registry() as any, now: new Date(Date.now() + k * 40 * 60_000), log: () => {} });
      }
    };
    await tick([plain, alerted]);
    expect(escalated).not.toContain(plain.qitemId);
    expect(escalated).not.toContain(alerted.qitemId);
    stillTheirs(plain);
    stillTheirs(alerted);
    // Control: the same alerted handoff to a person with a Slack binding is escalated as before.
    bindings = [SLACK];
    const slackAlerted = await handTo(true);
    await tick([slackAlerted]);
    expect(escalated).toContain(slackAlerted.qitemId);
  });

  it("the predicate reads positive evidence only", async () => {
    const plain = await ask("customer@external", { humanIntent: "decision" });
    expect(repo.humanAskFeedOnly(plain.qitemId)).toBe(true);
    bindings = [SLACK];
    expect(repo.humanAskFeedOnly(plain.qitemId)).toBe(false);
    bindings = [];
    readable = false;
    expect(repo.humanAskFeedOnly(plain.qitemId)).toBe(false);
    readable = true;
    const agentRow = await ask("dev@r");
    expect(repo.humanAskFeedOnly(agentRow.qitemId)).toBe(false);
    const update = await ask("customer@external", { humanIntent: "update" });
    expect(repo.humanAskFeedOnly(update.qitemId)).toBe(false); // an update isn't an ask; its own exemption covers it
  });
});
