import { readFileSync } from "node:fs";
// Live's "usual" (src/domain/live-usual.ts): medians per agent from the queue's own history, no median without enough of it, and each
// team's steps per hour of day; GET /api/queue/usual serves it.
import { describe, it, expect } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { readUsual, teamOf, isAgentActor, MIN_SAMPLES } from "../src/domain/live-usual.js";

const NOW = Date.parse("2026-12-20T12:00:00.000Z"), MIN = 60_000;
function seed(db: ReturnType<typeof createFullTestDb>, repo: QueueRepository, to: string, createdAt: number, claimAfter: number | null, doneAfter: number | null) {
  const { qitemId } = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: to, body: "work", priority: "routine" });
  db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(createdAt).toISOString(), qitemId);
  db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(new Date(createdAt).toISOString(), qitemId);
  const add = (at: number, state: string) => db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, ?, ?)").run(qitemId, new Date(at).toISOString(), state, to);
  if (claimAfter != null) add(createdAt + claimAfter, "in-progress");
  if (claimAfter != null && doneAfter != null) add(createdAt + claimAfter + doneAfter, "done");
}

describe("Live's usual", () => {
  it("medians per agent once there's enough history; none before; steps per team per hour of day; old history left out", () => {
    const db = createFullTestDb(), repo = new QueueRepository(db, new EventBus(db));
    for (let i = 0; i < MIN_SAMPLES; i++) seed(db, repo, "build-maker1@orders", NOW - (i + 1) * 3_600_000, (i + 1) * MIN, 10 * MIN);
    seed(db, repo, "new-agent@orders", NOW - 3_600_000, 2 * MIN, 5 * MIN);           // one sample: no mark
    seed(db, repo, "build-maker1@orders", NOW - 9 * 86_400_000, 999 * MIN, 999 * MIN); // older than 7 days: left out
    const u = readUsual(db, { now: NOW });
    const maker = u.agents.find((a) => a.agent === "build-maker1@orders")!;
    expect([maker.pickupMs, maker.pickupN, maker.finishMs, maker.finishN]).toEqual([3 * MIN, MIN_SAMPLES, 10 * MIN, MIN_SAMPLES]);
    const fresh = u.agents.find((a) => a.agent === "new-agent@orders")!;
    expect([fresh.pickupMs, fresh.pickupN, fresh.finishMs]).toEqual([null, 1, null]);
    const team = u.teams.find((t) => t.team === "orders")!;
    expect(team.perHour).toHaveLength(24);
    expect(team.perHour.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    expect(u.truncated).toBe(false);
    expect(teamOf("pod-seat@rig@mac")).toBe("rig@mac");   // a rig belongs to one machine: its location is part of which team it is
    db.close();
  });

  it("counts only state changes, as Live's steps do; OpenRig's own actors are no team; a note on a claimed row is no pickup", () => {
    const db = createFullTestDb(), repo = new QueueRepository(db, new EventBus(db));
    seed(db, repo, "maker@orders", NOW - 3_600_000, 2 * MIN, null);
    const { qitemId } = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "maker@orders", body: "w", priority: "routine" });
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(NOW - 2 * 3_600_000).toISOString(), qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(new Date(NOW - 2 * 3_600_000).toISOString(), qitemId);
    const add = (at: number, state: string, actor: string) => db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, ?, ?)").run(qitemId, new Date(at).toISOString(), state, actor);
    add(NOW - 100 * MIN, "in-progress", "maker@orders");
    for (let i = 0; i < 40; i++) add(NOW - 90 * MIN + i * 1_000, "in-progress", "wake-ladder@system");   // notes and receipts keep the state
    add(NOW - 50 * MIN, "pending", "queue@system");                                                   // a system send-back is a step, but no team's
    const u = readUsual(db, { now: NOW });
    expect(u.teams.map((t) => t.team)).toEqual(["ops", "orders"]);
    const orders = u.teams.find((t) => t.team === "orders")!.perHour.reduce((a, b) => a + b, 0);
    expect(orders).toBeLessThan(1, "40 same-state transitions add nothing to the team's steps");
    expect(u.agents.find((a) => a.agent === "maker@orders")!.pickupN).toBe(2, "one pickup per request, never a note on a claimed row");
    expect(u.agents.some((a) => a.agent.endsWith("@system"))).toBe(false);
    expect([isAgentActor("wake-ladder@system"), isAgentActor("daemon@kernel"), isAgentActor("human@host"), isAgentActor("person@external"), isAgentActor("maker@orders")]).toEqual([false, false, false, false, true]);
    db.close();
  });

  it("a request claimed before the window and noted inside it is no pickup there, and adds no step", () => {
    const db = createFullTestDb(), repo = new QueueRepository(db, new EventBus(db));
    const { qitemId } = repo.createWithinTransaction({ sourceSession: "lead@ops", destinationSession: "maker@orders", body: "long", priority: "routine" });
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(NOW - 9 * 86_400_000).toISOString(), qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(new Date(NOW - 9 * 86_400_000).toISOString(), qitemId);
    const add = (at: number, state: string) => db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, ?, ?)").run(qitemId, new Date(at).toISOString(), state, "maker@orders");
    add(NOW - 8 * 86_400_000, "in-progress");   // claimed 8 days ago, before the 7-day window
    add(NOW - 2 * 86_400_000, "in-progress");   // a note 2 days ago keeps the state
    add(NOW - 3_600_000, "done");               // finished an hour ago: a step, but its claim is outside the window
    const u = readUsual(db, { now: NOW });
    const m = u.agents.find((a) => a.agent === "maker@orders");   // no pickup or finish sample at all: not listed
    expect(m?.pickupN ?? 0).toBe(0, "the note isn't read as a claim");
    expect(m?.finishN ?? 0).toBe(0, "no finish measured from a note");
    expect(u.teams.find((t) => t.team === "orders")!.perHour.reduce((a, b) => a + b, 0)).toBeCloseTo(1 / 7, 1);   // the finish only, one step over 7 days
    db.close();
  });

  it("a team is the rig, with its location for a seat on another machine (Core's parse): two machines' same-named rigs are two teams", () => {
    expect([teamOf("maker@orders"), teamOf("maker@orders@mac-mini"), teamOf("maker@orders@vps-2"), teamOf("rosa@external"), teamOf("daemon@kernel")])
      .toEqual(["orders", "orders@mac-mini", "orders@vps-2", "", ""]);
    const db = createFullTestDb(), repo = new QueueRepository(db, new EventBus(db));
    seed(db, repo, "maker@orders@mac-mini", NOW - 3_600_000, MIN, MIN);
    seed(db, repo, "maker@orders@vps-2", NOW - 3_600_000, MIN, MIN);
    expect(readUsual(db, { now: NOW }).teams.map((t) => t.team).filter((t) => t.startsWith("orders"))).toEqual(["orders@mac-mini", "orders@vps-2"]);
    db.close();
  });

  it("reads every address in the shared team table as Studio does (fixtures/live-team-parity.json)", () => {
    const table = JSON.parse(readFileSync(new URL("./fixtures/live-team-parity.json", import.meta.url), "utf8")) as { cases: [string, string][] };
    for (const [address, team] of table.cases) expect(teamOf(address), address).toBe(team);
  });

  it("a read past its cap keeps the NEWEST claims and says truncated", () => {
    const db = createFullTestDb(), repo = new QueueRepository(db, new EventBus(db));
    for (let i = 0; i < 6; i++) seed(db, repo, "maker@orders", NOW - (10 - i) * 3_600_000, (i + 1) * MIN, MIN);
    const u = readUsual(db, { now: NOW, cap: 4 });
    expect(u.truncated).toBe(true);
    const m = u.agents.find((a) => a.agent === "maker@orders")!;
    expect(m.pickupN + m.finishN).toBeLessThanOrEqual(4);
    db.close();
  });

  it("GET /api/queue/usual answers it, and caps days", async () => {
    const db = createFullTestDb(), bus = new EventBus(db), repo = new QueueRepository(db, bus);
    const { app } = createTestApp(db, { appDeps: { queueRepo: repo, eventBus: bus } as never });
    const res = await app.request("/api/queue/usual?days=99");
    expect(res.status).toBe(200);
    const body = await res.json() as { days: number; agents: unknown[]; minSamples: number };
    expect([body.days, body.agents, body.minSamples]).toEqual([7, [], MIN_SAMPLES]);
    db.close();
  });
});
