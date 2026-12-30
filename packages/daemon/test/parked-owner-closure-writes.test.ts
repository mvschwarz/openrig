import { describe, it, expect, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { QueueRepository, isBlockerLive } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { configureSyncSiteRecorder } from "../src/domain/sync-site-wrap.js";
import {
  makeParkedOwnerConsumerPolicy, makeRigAnchor, RESERVE_PREFIX, DELIVERED_PREFIX, CLOSE_PREFIX, PARKED_OWNER_POLICY_NAME,
  PARKED_OWNER_EVALUATE_SITE, type ParkedOwnerConsumerDeps, type ParkedSeatDiagnosisView,
} from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { PersistedEvent } from "../src/domain/types.js";

// A seat that held a row for days leaves thousands of open reserve keys on it; when the seat is next seen working, one
// evaluation closes them all. Each close is a durable note. Written one update at a time, every note re-read the row's
// whole history, so the closing pass held the loop for a time that grew with the square of the keys.

const SEAT = "editor@closure-rig";
const BLOCKER = "qitem-claim-gate";

function job(): PolicyJob {
  return {
    jobId: "job-closure", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor("closure-rig") }, intervalSeconds: 120,
    activeWakeIntervalSeconds: null, scanIntervalSeconds: null, context: {}, lastEvaluationAt: null, lastFireAt: null,
    registeredBySession: "daemon@kernel", registeredAt: "2026-12-01T00:00:00.000Z",
  } as PolicyJob;
}

/** A claimed row carrying `keys` reserve/delivered pairs, as the consumer leaves them, newest transition in progress
 *  with the claim's retained gate. */
async function heldRow(db: Database.Database, repo: QueueRepository, keys: number): Promise<{ qitemId: string; keys: string[] }> {
  const { qitemId } = await repo.create({ sourceSession: "sender@closure-rig", destinationSession: SEAT, body: "obligation", nudge: false });
  const insert = db.prepare(`INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session, closure_target)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const made: string[] = [];
  db.transaction(() => {
    db.prepare("UPDATE queue_items SET state = 'in-progress' WHERE qitem_id = ?").run(qitemId);
    insert.run(qitemId, new Date(Date.UTC(2026, 11, 13)).toISOString(), "in-progress", "claimed", SEAT, BLOCKER);
    for (let i = 0; i < keys; i++) {
      const key = `${SEAT}|0123456789abcdef#00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      made.push(key);
      const at = Date.UTC(2026, 11, 13) + (i + 1) * 120_000;
      insert.run(qitemId, new Date(at).toISOString(), "in-progress", `${RESERVE_PREFIX} ${key}; generation g1; retention-state AA; obligations ${qitemId}`, "watchdog@system", BLOCKER);
      insert.run(qitemId, new Date(at + 1000).toISOString(), "in-progress", `${DELIVERED_PREFIX} ${key}`, "watchdog@system", BLOCKER);
    }
  })();
  return { qitemId, keys: made };
}

/** The consumer's row surfaces as the daemon wires them (startup.ts), with or without the many-note write. */
function wiredDeps(repo: QueueRepository, qitemId: string, batched: boolean): ParkedOwnerConsumerDeps {
  const seat: ParkedSeatDiagnosisView = {
    sessionName: SEAT, parked: false, activity: { value: "working", needsInput: { count: 0, reason: null } },
    obligations: { items: [{ qitemId, state: "in-progress", summary: null }], held: [] },
  };
  return {
    diagnoseRig: () => ({ seats: [seat] }),
    history: { listForJob: () => [], countForJob: () => 0 },
    rows: {
      listTransitions: (q) => repo.listTransitions(q).map(t => ({ ts: t.ts, transitionNote: t.transitionNote ?? null,
        actorSession: t.actorSession, state: t.state, transitionId: t.transitionId })),
      appendNote: (q, note) => {
        const row = repo.getById(q, { waiting: false });
        if (!row || !isBlockerLive(row.state)) return { ok: false };
        repo.update({ qitemId: q, actorSession: "watchdog@system", transitionNote: note });
        return { ok: true };
      },
      ...(batched ? { appendNotes: (q: string, notes: string[]) => repo.appendNotesIfLive(q, "watchdog@system", notes) } : {}),
      recordNudgeResult: () => undefined,
      listOpenIds: () => [qitemId],
    },
  };
}

/** The longest synchronous stretch of the evaluation, as the slow-operations recorder names it. */
function recordLongest(): { longest: () => number } {
  let longest = 0;
  configureSyncSiteRecorder({ recordSlowSync: (site, ms) => { if (site === PARKED_OWNER_EVALUATE_SITE) longest = Math.max(longest, ms); } });
  return { longest: () => longest };
}

function closeRows(db: Database.Database, qitemId: string) {
  return db.prepare(`SELECT transition_note AS note, state, actor_session AS actor, closure_target AS target
    FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE 'parked-owner episode closed:%' ORDER BY transition_id`)
    .all(qitemId) as Array<{ note: string; state: string; actor: string; target: string | null }>;
}

function updatedEvents(db: Database.Database, qitemId: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM events WHERE type = 'queue.updated' AND json_extract(payload, '$.qitemId') = ?`)
    .get(qitemId) as { n: number }).n;
}

afterEach(() => configureSyncSiteRecorder(undefined));

describe("closing a long-held row's parked-owner episodes", () => {
  it("closes 3,100 open keys in one short stretch, one durable note and event per key, exactly once", async () => {
    const db = cloneAllMigrationsTestDb();
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true } as never);
    const { qitemId, keys } = await heldRow(db, repo, 3_100);
    const events = updatedEvents(db, qitemId);
    const timing = recordLongest();

    const policy = makeParkedOwnerConsumerPolicy(wiredDeps(repo, qitemId, true));
    const evaluation = await policy.evaluate(job());

    // Written one update per note, this pass held the loop for minutes (about 19 s at 1,000 keys on the test host).
    expect(timing.longest()).toBeLessThan(3_000);
    expect(evaluation).toMatchObject({ action: "skip", reason: "episode-ended" });
    expect((evaluation.notes as { episodeClosures: string[] }).episodeClosures).toHaveLength(3_100);
    const closes = closeRows(db, qitemId);
    expect(closes.map(c => c.note)).toEqual([...keys].reverse().map(key => `${CLOSE_PREFIX} ${key} (no longer observed parked)`));
    expect(closes.every(c => c.state === "in-progress" && c.actor === "watchdog@system" && c.target === BLOCKER)).toBe(true);
    expect(updatedEvents(db, qitemId) - events).toBe(3_100);
    expect(repo.getById(qitemId, { waiting: false })?.state).toBe("in-progress");

    // Nothing is left open, so the next pass writes nothing.
    await policy.evaluate(job());
    expect(closeRows(db, qitemId)).toHaveLength(3_100);
  });

  it("writes each note exactly as the per-note update does", async () => {
    const db = cloneAllMigrationsTestDb();
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true } as never);
    const one = await heldRow(db, repo, 4);
    const many = await heldRow(db, repo, 4);
    await makeParkedOwnerConsumerPolicy(wiredDeps(repo, one.qitemId, false)).evaluate(job());
    await makeParkedOwnerConsumerPolicy(wiredDeps(repo, many.qitemId, true)).evaluate(job());
    const shape = (q: string, keys: string[]) => closeRows(db, q).map(c => ({ ...c, note: keys.reduce((n, k, i) => n.replace(k, `key${i}`), c.note) }));
    expect(shape(many.qitemId, many.keys)).toEqual(shape(one.qitemId, one.keys));
    expect(updatedEvents(db, many.qitemId)).toBe(updatedEvents(db, one.qitemId));
  });

  it("writes nothing on a row that is no longer live", async () => {
    const db = cloneAllMigrationsTestDb();
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true } as never);
    const { qitemId } = await heldRow(db, repo, 3);
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(qitemId);
    expect(repo.appendNotesIfLive(qitemId, "watchdog@system", ["a", "b"])).toBe(0);
    const evaluation = await makeParkedOwnerConsumerPolicy(wiredDeps(repo, qitemId, true)).evaluate(job());
    expect(closeRows(db, qitemId)).toHaveLength(0);
    expect(evaluation).not.toMatchObject({ reason: "episode-ended" });
  });

  it("writes nothing and announces nothing when a note fails mid-batch, and the next pass closes every key", async () => {
    const db = cloneAllMigrationsTestDb();
    const bus = new EventBus(db);
    const repo = new QueueRepository(db, bus, { validateRig: () => true } as never);
    const { qitemId } = await heldRow(db, repo, 5);
    const events = updatedEvents(db, qitemId);
    const seen: number[] = [];
    bus.subscribe(event => { if ((event as { qitemId?: string }).qitemId === qitemId) seen.push(event.seq); });
    const append = repo.transitionLog.append.bind(repo.transitionLog);
    let calls = 0;
    const spy = vi.spyOn(repo.transitionLog, "append").mockImplementation((input) => {
      if (++calls === 3) throw new Error("disk full");
      return append(input);
    });
    const policy = makeParkedOwnerConsumerPolicy(wiredDeps(repo, qitemId, true));
    await policy.evaluate(job());
    expect(closeRows(db, qitemId)).toHaveLength(0);
    expect(updatedEvents(db, qitemId)).toBe(events);
    expect(seen).toEqual([]);
    spy.mockRestore();
    await policy.evaluate(job());
    expect(closeRows(db, qitemId)).toHaveLength(5);
  });

  it("writes a blocked or pending row's notes as the per-note update does", async () => {
    const db = cloneAllMigrationsTestDb();
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true } as never);
    for (const [state, blockedOn] of [["blocked", "qitem-blocker-row"], ["pending", null]] as const) {
      const rows = [await heldRow(db, repo, 3), await heldRow(db, repo, 3)];
      for (const { qitemId } of rows) db.prepare("UPDATE queue_items SET state = ?, blocked_on = ? WHERE qitem_id = ?").run(state, blockedOn, qitemId);
      const [one, many] = rows as [{ qitemId: string; keys: string[] }, { qitemId: string; keys: string[] }];
      await makeParkedOwnerConsumerPolicy(wiredDeps(repo, one.qitemId, false)).evaluate(job());
      await makeParkedOwnerConsumerPolicy(wiredDeps(repo, many.qitemId, true)).evaluate(job());
      const shape = (q: string, keys: string[]) => closeRows(db, q).map(c => ({ ...c, note: keys.reduce((n, k, i) => n.replace(k, `key${i}`), c.note) }));
      expect(shape(many.qitemId, many.keys), state).toEqual(shape(one.qitemId, one.keys));
      expect(closeRows(db, many.qitemId).every(c => c.state === state && c.target === blockedOn), state).toBe(true);
    }
  });
});

/** A subscriber that, handling the first close note, writes on another row through the real update (as the daemon's
 *  own subscribers can). The batch's notes must still reach every subscriber in commit order, each once. */
async function subscriberWritesDuringClose(db: Database.Database, bus: EventBus) {
  const repo = new QueueRepository(db, bus, { validateRig: () => true } as never);
  const { qitemId } = await heldRow(db, repo, 3);
  const other = (await repo.create({ sourceSession: "sender@closure-rig", destinationSession: "other@closure-rig", body: "other", nudge: false })).qitemId;
  let wrote = false;
  bus.subscribe(event => {
    if (!wrote && event.type === "queue.updated" && (event as { qitemId?: string }).qitemId === qitemId) {
      wrote = true;
      repo.update({ qitemId: other, actorSession: "other@closure-rig", transitionNote: "written while the close note was delivered" });
    }
  });
  return { repo, qitemId, other };
}

describe("the closing pass's notifications", () => {
  it("reach subscribers in commit order when a subscriber writes while handling a close note", async () => {
    const db = cloneAllMigrationsTestDb();
    const bus = new EventBus(db);
    const { repo, qitemId, other } = await subscriberWritesDuringClose(db, bus);
    const delivered: PersistedEvent[] = [];
    bus.subscribe(event => { if (!event.transient) delivered.push(event); });
    expect(repo.appendNotesIfLive(qitemId, "watchdog@system", ["n1", "n2", "n3"].map(n => `${CLOSE_PREFIX} ${n}`))).toBe(3);
    const seqs = delivered.map(e => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(delivered.map(e => (e as { qitemId?: string }).qitemId)).toEqual([qitemId, qitemId, qitemId, other]);
  });

  it("all reach an event stream that is replaying when the pass runs", async () => {
    const db = createFullTestDb();
    const { app, eventBus } = createTestApp(db);
    const { repo, qitemId, other } = await subscriberWritesDuringClose(db, eventBus);
    const from = eventBus.maxSeq();
    const replayPage = eventBus.replayPage.bind(eventBus);
    let ran = false;
    vi.spyOn(eventBus, "replayPage").mockImplementation((...args) => {
      if (!ran) { ran = true; repo.appendNotesIfLive(qitemId, "watchdog@system", ["n1", "n2", "n3"].map(n => `${CLOSE_PREFIX} ${n}`)); }
      return replayPage(...args);
    });
    const res = await app.request("/api/events", { headers: { "Last-Event-ID": String(from) } });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 2_000;
    while ((text.match(/^id:/gm) ?? []).length < 4 && Date.now() < deadline) {
      const { value, done } = await Promise.race([reader.read(),
        new Promise<{ value: undefined; done: true }>(r => setTimeout(() => r({ value: undefined, done: true }), 100))]);
      if (value) text += decoder.decode(value, { stream: true });
      else if (done && ran) await new Promise(r => setTimeout(r, 10));
    }
    reader.cancel().catch(() => {});
    const ids = [...text.matchAll(/^id:\s*(\d+)/gm)].map(m => Number(m[1]));
    const rows = [...text.matchAll(/^data:\s*(.*)$/gm)].map(m => (JSON.parse(m[1]!) as { qitemId?: string }).qitemId);
    expect(ids).toHaveLength(4);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(rows).toEqual([qitemId, qitemId, qitemId, other]);
    db.close();
  });
});
