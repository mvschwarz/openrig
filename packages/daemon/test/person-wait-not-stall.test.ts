// A seat that waited at a permission prompt until the person answered was waiting on the person, not stalled. Once the
// prompt is answered, that time isn't counted against the seat's claimed work: the stuck sweep doesn't file
// stalled-after-claim for it, while a seat that really stopped after the answer is still found, with the wait named.
// The store reads the answered waits from the seat's own recorded hooks; the pickup rule is the one derivation.
import { describe, it, expect, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { derivePickup } from "../src/domain/queue-pickup.js";
import { runStuckSweep, createStuckSweepStatus } from "../src/domain/queue-stuck-sweep.js";

const MIN = 60_000;
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function seat(runtime = "claude-code") {
  const db = createFullTestDb(); databases.push(db);
  const rigRepo = new RigRepository(db), sessions = new SessionRegistry(db), bus = new EventBus(db);
  const rig = rigRepo.createRig("review-team"), node = rigRepo.addNode(rig.id, "dev.review", { role: "worker", runtime });
  const name = "dev-review@review-team", session = sessions.registerSession(node.id, name);
  sessions.updateStatus(session.id, "running"); sessions.updateBinding(node.id, { tmuxSession: name });
  const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
  const store = new AgentActivityStore({ db, eventBus: bus, resolveOccupantGeneration: () => generation,
    isRegisteredOccupantGeneration: (id, g) => Boolean(db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id=? AND generation_uuid=?").get(id, g)) });
  const now = Date.now();
  const hook = (hookEvent: string, minutesAgo: number, subtype: string | null = null, gen: string = generation) => {
    const r = store.recordHookEvent({ sessionName: name, runtime, generation: gen, hookEvent, subtype,
      occurredAt: new Date(now - minutesAgo * MIN).toISOString() });
    expect(r.ok, JSON.stringify(r)).toBe(true);
  };
  const waits = (sinceMinutesAgo: number) => store.endedPersonWaits({ sessionName: name, sinceMs: now - sinceMinutesAgo * MIN, untilMs: now });
  return { db, bus, name, generation, store, hook, waits, now };
}

describe("the store reads the waits the person answered", () => {
  it("a Claude prompt answered after 5.7 minutes counts 5.7 minutes, ending at the answer", () => {
    const f = seat();
    f.hook("PreToolUse", 7.5);
    f.hook("PermissionRequest", 7);
    f.hook("Notification", 6.9, "permission_prompt");
    f.hook("PreToolUse", 1.3);  // the person answered and the seat went back to work
    const read = f.waits(8)!;
    expect(read.waitedMs).toBe(Math.round(5.7 * MIN));
    expect(read.lastEndedAt).toBe(new Date(f.now - 1.3 * MIN).toISOString());
  });

  it("counts only the part of a wait inside the range", () => {
    const f = seat();
    f.hook("PermissionRequest", 7);
    f.hook("PreToolUse", 1);
    expect(f.waits(4)!.waitedMs).toBe(3 * MIN);
  });

  it("a prompt still open isn't an answered wait", () => {
    const f = seat();
    f.hook("PermissionRequest", 7);
    f.hook("Notification", 6.9, "permission_prompt");
    expect(f.waits(8)).toBeNull();
  });

  it("a wait another occupant's hook ends isn't counted: one prompt can't be told from the next", () => {
    const f = seat();
    f.hook("PermissionRequest", 7);
    f.hook("PreToolUse", 1, null, "another-occupant");
    expect(f.waits(8)).toBeNull();
  });

  it("a Codex request no prompt confirmed isn't a wait; one the pane confirmed and then cleared is", () => {
    const f = seat("codex");
    f.hook("PermissionRequest", 7);
    f.hook("PreToolUse", 6);
    expect(f.waits(8)).toBeNull();
    f.hook("PermissionPromptConfirmed", 5);
    f.hook("PermissionPromptCleared", 2);
    expect(f.waits(8)!.waitedMs).toBe(3 * MIN);
  });

  it("an answer that stops the turn (the person declined) also ends the wait", () => {
    const f = seat();
    f.hook("PermissionRequest", 6);
    f.hook("Stop", 2);
    expect(f.waits(8)!.waitedMs).toBe(4 * MIN);
  });
});

describe("the pickup rule doesn't count the person's answered wait against the claim", () => {
  const now = new Date("2026-12-12T18:06:13.000Z");
  const claim = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * MIN).toISOString();
  const base = { state: "in-progress", lastHeartbeat: null, postClaimMotionCount: 0, activity: "idle", now, thresholdMinutes: 3 };

  it("before: 7 minutes, 5.7 of them at an answered prompt, read as stalled; after: working, with the wait named", () => {
    const facts = { ...base, claimedAt: claim(7), lastMeaningfulAt: claim(7) };
    expect(derivePickup(facts).state).toBe("stalled-after-claim");
    const answeredAt = new Date(now.getTime() - 1.3 * MIN).toISOString();
    const receipt = derivePickup({ ...facts, personWait: () => ({ waitedMs: 5.7 * MIN, lastEndedAt: answeredAt }) });
    expect(receipt.state).toBe("working");
    expect(receipt.evidence).toBe(`no meaningful queue change for 7 min; 5 min of it waiting on the person at a permission prompt, answered by ${answeredAt}, not counted`);
  });

  it("a seat that really stopped after the answer is still stalled, and the evidence names the wait", () => {
    const answeredAt = claim(15);
    const receipt = derivePickup({ ...base, claimedAt: claim(20), lastMeaningfulAt: claim(20),
      personWait: () => ({ waitedMs: 5 * MIN, lastEndedAt: answeredAt }) });
    expect(receipt.state).toBe("stalled-after-claim");
    expect(receipt.evidence).toContain("no meaningful queue change for 20 min");
    expect(receipt.evidence).toContain(`5 min of it waiting on the person at a permission prompt, answered by ${answeredAt}, not counted`);
  });

  it("asks for the wait only past the threshold, from the claim's anchor to now", () => {
    const asked: Array<[number, number]> = [];
    const personWait = (since: number, until: number) => { asked.push([since, until]); return null; };
    derivePickup({ ...base, claimedAt: claim(2), lastMeaningfulAt: claim(2), personWait });
    expect(asked).toEqual([]);
    derivePickup({ ...base, claimedAt: claim(9), lastMeaningfulAt: claim(6), personWait });
    expect(asked).toEqual([[now.getTime() - 6 * MIN, now.getTime()]]);
  });

  it("an unreadable wait counts as none, as before", () => {
    const receipt = derivePickup({ ...base, claimedAt: claim(7), lastMeaningfulAt: claim(7),
      personWait: () => { throw new Error("store unavailable"); } });
    expect(receipt.state).toBe("stalled-after-claim");
    expect(receipt.evidence).not.toContain("waiting on the person");
  });

  it("the working ceiling and the background-shell grace count without the wait too", () => {
    const answeredAt = claim(10);
    const wait = () => ({ waitedMs: 30 * MIN, lastEndedAt: answeredAt });
    const working = { ...base, activity: "working", claimedAt: claim(70), lastMeaningfulAt: claim(70), workingCeilingMinutes: 60 };
    expect(derivePickup(working).state).toBe("stalled-after-claim");
    expect(derivePickup({ ...working, personWait: wait }).state).toBe("working");
    const shell = { ...base, backgroundWork: { observedAt: claim(1) }, claimedAt: claim(70), lastMeaningfulAt: claim(70), backgroundShellGraceMinutes: 60 };
    expect(derivePickup(shell).state).toBe("stalled-after-claim");
    expect(derivePickup({ ...shell, personWait: wait })).toMatchObject({ state: "working", grace: "background-shell" });
  });
});

describe("the stuck sweep, with the store's answered waits", () => {
  async function claimedWork(f: ReturnType<typeof seat>, withReader: boolean) {
    const repo = new QueueRepository(f.db, f.bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    repo.attachActivityReader(() => ({ activity: "idle", needsInput: { count: 0, reason: null }, decidedBy: "self-report" }) as never);
    repo.attachPermissionPromptReader(() => [{ destination: f.name, episode: f.generation, state: "clear",
      observedAt: new Date(f.now - 1.3 * MIN).toISOString(), evidenceRef: "permission hook" }]);
    if (withReader) repo.attachPersonWaitReader((session, sinceMs, untilMs) => f.store.endedPersonWaits({ sessionName: session, sinceMs, untilMs }));
    const row = await repo.create({ sourceSession: "dev-build@review-team", destinationSession: f.name, body: "review the change", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: f.name });
    const claimed = new Date(f.now - 7 * MIN).toISOString();
    f.db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(claimed, claimed, row.qitemId);
    f.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(claimed, row.qitemId);
    const sweep = () => runStuckSweep({ db: f.db, queueRepo: repo, status: createStuckSweepStatus(), resolveOrchestrator: () => "dev-build@review-team",
      unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false });
    return { repo, row, sweep };
  }

  it("before: a claim whose 7 minutes were mostly the person's answered prompt is filed as stalled", async () => {
    const f = seat();
    f.hook("PermissionRequest", 6.9);
    f.hook("PreToolUse", 1.2);
    const { row, sweep } = await claimedWork(f, false);
    const result = await sweep();
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: "stalled-after-claim", qitemId: row.qitemId, action: "created" }));
  });

  it("after: the same claim reads working with the wait named, and nothing is filed", async () => {
    const f = seat();
    f.hook("PermissionRequest", 6.9);
    f.hook("PreToolUse", 1.2);
    const { repo, row, sweep } = await claimedWork(f, true);
    expect(repo.getById(row.qitemId)!.pickup).toMatchObject({ state: "working",
      evidence: expect.stringContaining("waiting on the person at a permission prompt") });
    const result = await sweep();
    expect(result.findings.filter(x => x.qitemId === row.qitemId && x.action === "created")).toEqual([]);
  });

  it("a claim with no answered prompt is still found stalled with the reader attached", async () => {
    const f = seat();
    f.hook("PreToolUse", 6.9);
    const { row, sweep } = await claimedWork(f, true);
    const result = await sweep();
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: "stalled-after-claim", qitemId: row.qitemId, action: "created" }));
  });
});
