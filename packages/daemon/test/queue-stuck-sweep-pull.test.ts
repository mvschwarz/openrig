// #3269 — the stuck sweep and rows staged for a pull receiver. A staged row is not a queue row, so no
// undelivered/unroutable finding is made for it. One pull-wait notice goes to the source seat per (seat, receiver)
// while rows wait past the unclaimed age, and it closes once they are acknowledged. A receiver the registry no longer
// names gives a distinct pull-receiver-missing notice. No registry verdict leaves an open notice as it is.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { ackStagedPulls, getStagedPull, stagePull } from "../src/domain/queue-pull.js";
import { createStuckSweepStatus, findingDedupTag, runStuckSweep, STUCK_SWEEP_FINDING_TAG } from "../src/domain/queue-stuck-sweep.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

let db: Database.Database;
let repo: QueueRepository;
const NOW = new Date("2026-11-30T12:00:00.000Z");
const KEY = "orch@rig-a~>laptop";
const WAIT_TAG = findingDedupTag("pull-wait", KEY);
const MISSING_TAG = findingDedupTag("pull-receiver-missing", KEY);

beforeEach(() => {
  db = cloneAllMigrationsTestDb();
  repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  repo.attachTransport({ send: async () => ({ ok: true, verified: true, sent: true, inputPhase: "written" }) });
  setSelfHostId("host-sender");
});
afterEach(async () => {
  vi.useRealTimers();
  setSelfHostId(null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  db.close();
});

function stage(qitemId: string, ageMinutes: number, receiver = "laptop") {
  return stagePull(db, {
    qitemId, receiver, now: new Date(NOW.getTime() - ageMinutes * 60_000),
    payload: { create: { qitemId, sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "work" }, carriedProvenance: "transport:v1" },
  }).item;
}

function sweep(isPullReceiver: (receiver: string) => boolean | null, hasHostEntry?: (receiver: string) => boolean | null) {
  return runStuckSweep({
    db, queueRepo: repo, status: createStuckSweepStatus(), now: NOW, unclaimedAgeMinutes: 60, log: () => {},
    isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null,
    isPullReceiver, ...(hasHostEntry ? { hasHostEntry } : {}),
  });
}

const notices = (tag: string): QueueItem[] =>
  repo.list({ limit: 500 }).filter((r) => (r.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG) && (r.tags ?? []).includes(tag));
const isOpen = (r: QueueItem) => ["pending", "in-progress", "blocked"].includes(r.state);
const allFindingRows = () => repo.list({ limit: 500 }).filter((r) => (r.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG));

describe("stuck sweep: rows staged for a pull receiver (#3269)", () => {
  it("one pull-wait notice to the source seat across two passes; no other finding; closes after the ack", async () => {
    const a = stage("qitem-s1", 90);
    stage("qitem-s2", 70);

    const first = await sweep(() => true);
    expect(first.findings).toEqual([{ kind: "pull-wait", qitemId: KEY, findingQitemId: expect.any(String), action: "created" }]);
    const [notice] = notices(WAIT_TAG);
    expect(notice).toMatchObject({ destinationSession: "orch@rig-a", sourceSession: expect.stringContaining("stuck-sweep"), state: "pending" });
    expect(notice!.body).toContain("STUCK SWEEP FINDING (pull-wait)");
    expect(notice!.body).toContain("2 staged rows");

    const second = await sweep(() => true);
    expect(second.findings).toEqual([{ kind: "pull-wait", qitemId: KEY, findingQitemId: notice!.qitemId, action: "refreshed" }]);
    expect(notices(WAIT_TAG)).toHaveLength(1);
    expect(allFindingRows()).toHaveLength(1);

    ackStagedPulls(db, "laptop", [{ qitemId: "qitem-s1", digest: a.digest }, { qitemId: "qitem-s2", digest: getStagedPull(db, "qitem-s2")!.digest }]);
    const third = await sweep(() => true);
    expect(third.findings).toEqual([{ kind: "pull-wait", qitemId: KEY, findingQitemId: notice!.qitemId, action: "closed" }]);
    expect(isOpen(repo.getById(notice!.qitemId)!)).toBe(false);
    expect((await sweep(() => true)).findings).toEqual([]);
  });

  it("an open notice follows the rows still staged: same id, new count and oldest time, no wake or new row", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const send = vi.fn(async () => ({ ok: true, verified: true, sent: true, inputPhase: "written" as const }));
    repo.attachTransport({ send });
    const a = stage("qitem-s1", 90);
    const b = stage("qitem-s2", 70);
    const eventCount = () => (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    const rowCount = () => (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;

    await sweep(() => true);
    const [notice] = notices(WAIT_TAG);
    expect(notice!.summary).toContain(`2 staged rows from orch@rig-a since ${a.stagedAt}`);
    expect(notice!.body).toContain(`count: 2 staged rows, oldest staged ${a.stagedAt}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The instruments see the notice's own wake and events, so a second wake or event would show.
    const sends = send.mock.calls.length;
    expect(sends).toBeGreaterThan(0);
    const events = eventCount();
    expect(events).toBeGreaterThan(0);
    const rows = rowCount();

    ackStagedPulls(db, "laptop", [{ qitemId: "qitem-s1", digest: a.digest }], NOW);
    const after = await sweep(() => true);
    expect(after.findings).toEqual([{ kind: "pull-wait", qitemId: KEY, findingQitemId: notice!.qitemId, action: "refreshed" }]);
    const refreshed = repo.getById(notice!.qitemId)!;
    expect(refreshed.summary).toContain(`1 staged row from orch@rig-a since ${b.stagedAt}`);
    expect(refreshed.body).toContain(`count: 1 staged row, oldest staged ${b.stagedAt}`);
    expect(refreshed.body).not.toContain(a.stagedAt);
    expect(refreshed).toMatchObject({ state: notice!.state, destinationSession: notice!.destinationSession, claimedAt: notice!.claimedAt });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(send.mock.calls.length).toBe(sends);
    expect(eventCount()).toBe(events);
    expect(rowCount()).toBe(rows);
    expect(notices(WAIT_TAG)).toHaveLength(1);
  });

  it("a pass that finds the notice text unchanged writes nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    stage("qitem-s1", 90);
    await sweep(() => true);
    const [notice] = notices(WAIT_TAG);
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    const events = (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;

    const again = await sweep(() => true);
    expect(again.findings).toEqual([{ kind: "pull-wait", qitemId: KEY, findingQitemId: notice!.qitemId, action: "refreshed" }]);
    expect(changes()).toBe(before);
    expect((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(events);
    expect(repo.getById(notice!.qitemId)).toMatchObject({ body: notice!.body, summary: notice!.summary, tsUpdated: notice!.tsUpdated });
  });

  it("rows younger than the unclaimed age make no notice", async () => {
    stage("qitem-young", 10);
    expect((await sweep(() => true)).findings).toEqual([]);
    expect(allFindingRows()).toHaveLength(0);
  });

  it("a receiver the registry no longer names gives pull-receiver-missing and closes the pull-wait notice", async () => {
    stage("qitem-s1", 90);
    await sweep(() => true);
    const [wait] = notices(WAIT_TAG);
    const asked: string[] = [];

    const result = await sweep((receiver) => { asked.push(receiver); return false; });
    expect(asked).toEqual(["laptop"]);
    expect(result.findings).toEqual(expect.arrayContaining([
      { kind: "pull-receiver-missing", qitemId: KEY, findingQitemId: expect.any(String), action: "created" },
      { kind: "pull-wait", qitemId: KEY, findingQitemId: wait!.qitemId, action: "closed" },
    ]));
    expect(result.findings).toHaveLength(2);
    const [missing] = notices(MISSING_TAG);
    expect(missing).toMatchObject({ destinationSession: "orch@rig-a", state: "pending" });
    expect(missing!.body).toContain("STUCK SWEEP FINDING (pull-receiver-missing)");
    // For a home this machine dials, the notice says what this machine knows: the link doesn't collect them, and whether the home
    // pulls over ssh isn't visible here. It keeps them staged and never advises their work again under a fresh id: a staged row can
    // still arrive (a pull that listed it can still accept it, an accept can commit while its acknowledgement is lost, and restoring
    // pull delivery lists it again), and the receiver matches a pulled item by its sender and original id.
    expect(missing!.body).toContain("If laptop is the home this machine dials, the link doesn't collect them: unless it pulls from this " +
      "machine over ssh (with the entry restored), nothing does, and pairing with it doesn't send them either. Once this machine is " +
      "paired with it (rig host dial-home --help says how), send them with rig queue staged --push --for laptop: each goes with its " +
      "own id, so one whose sender this machine proved isn't made twice, even if a pull already took it; for one without a proven " +
      "sender, the push's report says to check laptop first. Don't send their work again as new creates: each can still arrive (a pull that listed it can still accept " +
      "it, and restoring pull delivery lists it again), and a new create would make it twice. ");
    expect(missing!.body).not.toContain("never sent");
    expect(missing!.body).not.toMatch(/(send|sent) (one|it|them) again as a new create/);
    // The generic restore-or-resend advice applies only otherwise: it never comes before the dial-home caveat, so it can't bypass it.
    const body = missing!.body;
    expect(body.indexOf("send the work again to another destination")).toBeGreaterThan(body.indexOf("If laptop is the home this machine dials"));
    expect(body).toMatch(/Otherwise, (the entry still exists without it|restore the entry|set it again if the entry still exists)[^\n]*or send the work again to another destination\./);
  });

  // #4345: `host add` refuses an id that exists, so the notice names the command that works for the entry's state.
  it.each([
    ["an entry that still exists (no longer pull) is set again with host edit", true, ["rig host edit laptop --queue-delivery pull"], ["rig host add"]],
    ["an entry that was removed is added back with host add", false, ["rig host add --id laptop --queue-delivery pull"], ["rig host edit"]],
    ["an entry whose existence can't be read names both commands", null, ["rig host edit laptop --queue-delivery pull", "rig host add --id laptop --queue-delivery pull"], []],
  ])("the pull-receiver-missing notice for %s", async (_case, exists, present, absent) => {
    stage("qitem-s1", 90);
    await sweep(() => false, () => exists);
    const [missing] = notices(MISSING_TAG);
    for (const text of present) expect(missing!.body).toContain(text);
    for (const text of absent) expect(missing!.body).not.toContain(text);
  });

  it("an open pull-receiver-missing notice follows the entry when it is removed after the edit", async () => {
    stage("qitem-s1", 90);
    await sweep(() => false, () => true);
    const [open] = notices(MISSING_TAG);
    expect(open!.body).toContain("rig host edit laptop --queue-delivery pull");
    const result = await sweep(() => false, () => false);
    expect(result.findings).toEqual([{ kind: "pull-receiver-missing", qitemId: KEY, findingQitemId: open!.qitemId, action: "refreshed" }]);
    expect(repo.getById(open!.qitemId)!.body).toContain("rig host add --id laptop --queue-delivery pull");
    expect(repo.getById(open!.qitemId)!.body).not.toContain("rig host edit");
  });

  it("a missing receiver is reported for young rows too, since nothing will collect them", async () => {
    stage("qitem-young", 5);
    const result = await sweep(() => false);
    expect(result.findings).toEqual([{ kind: "pull-receiver-missing", qitemId: KEY, findingQitemId: expect.any(String), action: "created" }]);
  });

  it("no registry verdict (null) leaves an open notice open and creates none", async () => {
    stage("qitem-s1", 90);
    await sweep(() => true);
    const [wait] = notices(WAIT_TAG);
    const result = await sweep(() => null);
    expect(result.findings).toEqual([]);
    expect(repo.getById(wait!.qitemId)!.state).toBe("pending");
    expect(allFindingRows()).toHaveLength(1);
  });

  it("a pull-wait notice someone closed comes back only for rows staged after it closed", async () => {
    // One time source: the close writes ts_updated from the clock, so the clock is NOW, like the staged rows.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    stage("qitem-s1", 90);
    await sweep(() => true);
    const [wait] = notices(WAIT_TAG);
    await repo.update({ qitemId: wait!.qitemId, actorSession: "orch@rig-a", state: "done", closureReason: "no-follow-on" });

    expect((await sweep(() => true)).findings).toEqual([]);
    expect(notices(WAIT_TAG).filter(isOpen)).toHaveLength(0);

    // A row staged after the close (the closed notice's ts_updated is NOW) brings it back.
    stagePull(db, {
      qitemId: "qitem-later", receiver: "laptop", now: new Date(NOW.getTime() + 60_000),
      payload: { create: { qitemId: "qitem-later", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "more" }, carriedProvenance: null },
    });
    const back = await sweep(() => true);
    expect(back.findings).toEqual([{ kind: "pull-wait", qitemId: KEY, findingQitemId: expect.any(String), action: "created" }]);
    expect(notices(WAIT_TAG).filter(isOpen)).toHaveLength(1);
  });

  it("a pull-wait notice the sweep closed itself comes back for the same rows when the receiver is restored", async () => {
    // Same clock as the staged rows, so nothing is staged after any close below.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    stage("qitem-s1", 90);
    await sweep(() => true);
    const [wait] = notices(WAIT_TAG);

    // Registry stops naming the receiver: the sweep closes pull-wait itself and opens pull-receiver-missing.
    const removed = await sweep(() => false);
    expect(removed.findings).toEqual(expect.arrayContaining([
      { kind: "pull-receiver-missing", qitemId: KEY, findingQitemId: expect.any(String), action: "created" },
      { kind: "pull-wait", qitemId: KEY, findingQitemId: wait!.qitemId, action: "closed" },
    ]));
    const [missing] = notices(MISSING_TAG);
    expect(repo.getById(wait!.qitemId)!.state).toBe("done");

    // Registry names it again, nothing new staged: pull-receiver-missing closes and pull-wait comes back.
    const restored = await sweep(() => true);
    expect(restored.findings).toEqual(expect.arrayContaining([
      { kind: "pull-wait", qitemId: KEY, findingQitemId: expect.any(String), action: "created" },
      { kind: "pull-receiver-missing", qitemId: KEY, findingQitemId: missing!.qitemId, action: "closed" },
    ]));
    expect(restored.findings).toHaveLength(2);
    const reopened = notices(WAIT_TAG).filter(isOpen);
    expect(reopened).toHaveLength(1);
    expect(reopened[0]!.qitemId).not.toBe(wait!.qitemId);
    expect(reopened[0]!.body).toContain("1 staged row");
  });

  it("a pull-wait notice someone closed stays silent for the same rows after a receiver remove and restore", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    stage("qitem-s1", 90);
    await sweep(() => true);
    const [wait] = notices(WAIT_TAG);
    await repo.update({ qitemId: wait!.qitemId, actorSession: "orch@rig-a", state: "done", closureReason: "no-follow-on" });

    await sweep(() => false);
    const restored = await sweep(() => true);
    expect(restored.findings).toEqual([{ kind: "pull-receiver-missing", qitemId: KEY, findingQitemId: expect.any(String), action: "closed" }]);
    expect(notices(WAIT_TAG).filter(isOpen)).toHaveLength(0);
  });

  it("one seat's stamped and bare source forms are one group: one notice with their whole count", async () => {
    stage("qitem-f1", 90);
    stagePull(db, {
      qitemId: "qitem-f2", receiver: "laptop", now: new Date(NOW.getTime() - 80 * 60_000),
      payload: { create: { qitemId: "qitem-f2", sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "work" }, carriedProvenance: "transport:v1" },
    });
    const result = await sweep(() => true);
    expect(result.findings).toEqual([{ kind: "pull-wait", qitemId: KEY, findingQitemId: expect.any(String), action: "created" }]);
    expect(notices(WAIT_TAG)).toHaveLength(1);
    expect(notices(WAIT_TAG)[0]!.body).toContain("2 staged rows");
  });

  it("rows accepted after the groups were read and before the notice is made: no notice (rechecked at the create)", async () => {
    const a = stage("qitem-g1", 90);
    // The registry check runs between the read and the create: the receiver's acknowledgement lands there.
    const result = await sweep(() => {
      ackStagedPulls(db, "laptop", [{ qitemId: "qitem-g1", digest: a.digest }]);
      return true;
    });
    expect(result.findings).toEqual([]);
    expect(allFindingRows()).toEqual([]);
  });

  it("part of a group accepted after the read: the new notice counts only the rows still waiting", async () => {
    const a = stage("qitem-h1", 90);
    stage("qitem-h2", 80);
    const result = await sweep(() => {
      ackStagedPulls(db, "laptop", [{ qitemId: "qitem-h1", digest: a.digest }]);
      return true;
    });
    expect(result.findings).toEqual([{ kind: "pull-wait", qitemId: KEY, findingQitemId: expect.any(String), action: "created" }]);
    expect(notices(WAIT_TAG)[0]!.body).toContain("1 staged row,");
  });

  it("groups by (source seat, receiver): two receivers give two notices", async () => {
    stage("qitem-l", 90, "laptop");
    stage("qitem-o", 90, "other");
    const result = await sweep(() => true);
    expect(result.findings.map((f) => [f.kind, f.qitemId, f.action])).toEqual([
      ["pull-wait", KEY, "created"],
      ["pull-wait", "orch@rig-a~>other", "created"],
    ]);
  });
});
