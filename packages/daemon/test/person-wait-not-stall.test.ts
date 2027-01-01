// A seat that waited at a permission prompt until the person answered was waiting on the person, not stalled. Once the
// prompt is answered, that time isn't counted against the seat's claimed work: the stuck sweep doesn't file
// stalled-after-claim for it, while a seat that really stopped after the answer is still found, with the wait named.
// The store reads the answered waits from the seat's own recorded hooks; the pickup rule is the one derivation.
import { describe, it, expect, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { AgentActivityStore, permissionPromptHook } from "../src/domain/agent-activity-store.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { CODEX_ACTIVITY_RUNG_INVENTORY } from "../src/domain/activity-taxonomy.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { derivePickup } from "../src/domain/queue-pickup.js";
import { runStuckSweep, createStuckSweepStatus } from "../src/domain/queue-stuck-sweep.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { buildExecutionView } from "../src/domain/execution-view.js";

const MIN = 60_000;
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function seat(runtime = "claude-code", allMigrations = false) {
  // The execution view reads queue columns the slimmer fixture leaves out (summary), so its case takes every migration.
  const db = allMigrations ? cloneAllMigrationsTestDb() : createFullTestDb(); databases.push(db);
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

  // #896: a request that expired after 5 minutes with no dialog seen wasn't answered: no credit, and the wait is closed.
  it("a wait that ended only by expiring isn't an answered wait", () => {
    const f = seat();
    f.hook("PermissionRequest", 9);
    f.hook("Notification", 8.9, "permission_prompt");
    f.hook("PermissionPromptCleared", 3, "expired");
    f.hook("PreToolUse", 1);
    expect(f.waits(10)).toBeNull();
  });

  it("an answer that stops the turn (the person declined) also ends the wait", () => {
    const f = seat();
    f.hook("PermissionRequest", 6);
    f.hook("Stop", 2);
    expect(f.waits(8)!.waitedMs).toBe(4 * MIN);
  });

  it("reads again once the seat records more: a prompt read while open, then answered", () => {
    const f = seat();
    f.hook("PermissionRequest", 7);
    expect(f.waits(8)).toBeNull();
    f.hook("PreToolUse", 2);
    expect(f.waits(8)!.waitedMs).toBe(5 * MIN);
  });
});

describe("an answered wait counts for as long as the claim's anchor stays put", () => {
  const pickup = (f: ReturnType<typeof seat>, claimedMinutesAgo: number) => {
    const anchor = new Date(f.now - claimedMinutesAgo * MIN).toISOString();
    return derivePickup({ state: "in-progress", claimedAt: anchor, lastMeaningfulAt: anchor, lastHeartbeat: null, postClaimMotionCount: 0,
      activity: "idle", now: new Date(f.now), thresholdMinutes: 3,
      personWait: (sinceMs, untilMs) => f.store.endedPersonWaits({ sessionName: f.name, sinceMs, untilMs }) });
  };

  it("still counts after 200 later hooks push the prompt out of the recent records", () => {
    const f = seat();
    f.hook("PermissionRequest", 7);
    f.hook("PreToolUse", 1.3);
    expect(pickup(f, 7).state).toBe("working");
    for (let i = 0; i < 200; i++) f.hook("PreToolUse", 1.2 - i * 0.005);
    f.hook("Stop", 0.1);
    expect(f.waits(7)!.waitedMs).toBe(Math.round(5.7 * MIN));
    expect(pickup(f, 7).state).toBe("working");
  });

  it("and a seat that really stopped after those hooks is still found stalled, with the wait named", () => {
    const f = seat();
    f.hook("PermissionRequest", 29);
    f.hook("PreToolUse", 23.3);
    for (let i = 0; i < 200; i++) f.hook("PreToolUse", 23.2 - i * 0.005);
    f.hook("Stop", 22);
    expect(pickup(f, 30)).toMatchObject({ state: "stalled-after-claim",
      evidence: expect.stringContaining("5 min of it waiting on the person at a permission prompt") });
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
    expect(receipt.evidence).toBe(`no meaningful queue change for 7 min; 5 min of it waiting on the person at a permission prompt, answered by ${answeredAt}, not counted (1 min counted)`);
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

  it("names the wait where it keeps a claim working, with the wall time and the counted time each as they are", () => {
    const answeredAt = claim(10);
    const wait = () => ({ waitedMs: 30 * MIN, lastEndedAt: answeredAt });
    const working = derivePickup({ ...base, activity: "working", claimedAt: claim(70), lastMeaningfulAt: claim(70), workingCeilingMinutes: 60, personWait: wait });
    expect(working.state).toBe("working");
    expect(working.evidence).toContain("no meaningful queue change for 70 min");
    expect(working.evidence).toContain("30 min of it waiting on the person at a permission prompt");
    expect(working.evidence).toContain("(40 min counted)");
    const shell = derivePickup({ ...base, backgroundWork: { observedAt: claim(1) }, claimedAt: claim(70), lastMeaningfulAt: claim(70),
      backgroundShellGraceMinutes: 60, personWait: wait });
    expect(shell.evidence).toContain("no queue change for 70 min");
    expect(shell.evidence).toContain("(40 min counted)");
  });
});

describe("every surface that reads pickup reads the same answered wait", () => {
  it("the queue, the pickup view and the execution view agree on a claim whose minutes were mostly the person's", async () => {
    const f = seat("claude-code", true);
    f.hook("PermissionRequest", 6.9);
    f.hook("PreToolUse", 1.2);
    const reader = (session: string, sinceMs: number, untilMs: number) => f.store.endedPersonWaits({ sessionName: session, sinceMs, untilMs });
    const activity = () => ({ activity: "idle-at-prompt" as const, needsInput: { count: 0, reason: null }, decidedBy: "self-report",
      changedAt: new Date(f.now).toISOString() });
    const repo = new QueueRepository(f.db, f.bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    repo.attachActivityReader(activity as never);
    repo.attachPersonWaitReader(reader);
    const row = await repo.create({ sourceSession: "dev-build@review-team", destinationSession: f.name, body: "review the change", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: f.name });
    const claimed = new Date(f.now - 7 * MIN).toISOString();
    f.db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(claimed, claimed, row.qitemId);
    f.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(claimed, row.qitemId);
    const deps = { db: f.db, slicesRoot: () => null, seatActivity: { getSeatStateBySession: activity }, personWait: reader, now: () => new Date(f.now) };
    const view = new ViewProjector(f.db, f.bus);
    view.setExecutionDeps(deps);
    const viaView = (view.show("pickup").rows as Array<Record<string, unknown>>).find(r => r.qitem_id === row.qitemId)?.pickup_state;
    const execution = await buildExecutionView(deps) as unknown as { q5_park: Array<Record<string, unknown>> };
    const viaExecution = execution.q5_park.find(r => r.qitem_id === row.qitemId)?.pickup_state;
    expect(repo.getById(row.qitemId)!.pickup!.state).toBe("working");
    expect({ viaView, viaExecution }).toEqual({ viaView: "working", viaExecution: "working" });
  });
});

describe("one reading of a permission-prompt hook", () => {
  it("is what the ladder's blocked reading, the prompt's start and the answered waits all use", () => {
    expect(permissionPromptHook({ rawEvent: "Notification", rawSubtype: "permission_prompt" }, "claude-code")).toBe("prompt");
    expect(permissionPromptHook({ rawEvent: "PermissionPromptConfirmed", rawSubtype: null }, "codex")).toBe("prompt");
    expect(permissionPromptHook({ rawEvent: "PermissionRequest", rawSubtype: null }, "claude-code")).toBe("prompt");
    expect(permissionPromptHook({ rawEvent: "PermissionRequest", rawSubtype: null }, "codex")).toBe("request");
    expect(permissionPromptHook({ rawEvent: "PreToolUse", rawSubtype: null }, "claude-code")).toBeNull();
    expect(permissionPromptHook({ rawEvent: "Notification", rawSubtype: "idle_prompt" }, "claude-code")).toBeNull();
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

  it("a stall recovery filed before the answered wait was read stays open while the claim reads working only by that wait", async () => {
    const f = seat();
    f.hook("PermissionRequest", 6.9);
    f.hook("PreToolUse", 1.2);
    const { repo, row, sweep } = await claimedWork(f, false);
    expect((await sweep()).findings).toContainEqual(expect.objectContaining({ kind: "stalled-after-claim", qitemId: row.qitemId, action: "created" }));
    repo.attachPersonWaitReader((session, sinceMs, untilMs) => f.store.endedPersonWaits({ sessionName: session, sinceMs, untilMs }));
    expect(repo.getById(row.qitemId)!.pickup).toMatchObject({ state: "working", grace: "answered-wait" });
    await sweep();
    const finding = f.db.prepare(`SELECT state FROM queue_items WHERE tags LIKE '%stuck-sweep-finding%' AND (tags LIKE ? OR body LIKE ?)`)
      .get(`%${row.qitemId}%`, `%${row.qitemId}%`) as { state: string } | undefined;
    expect(finding, "the recovery row").toBeTruthy();
    expect(finding!.state).not.toBe("done");
  });

  it("a claim with no answered prompt is still found stalled with the reader attached", async () => {
    const f = seat();
    f.hook("PreToolUse", 6.9);
    const { row, sweep } = await claimedWork(f, true);
    const result = await sweep();
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: "stalled-after-claim", qitemId: row.qitemId, action: "created" }));
  });
});

describe("only a wait the pane showed is credited, and the credit alone never settles a stall", () => {
  it("a Codex request confirmed only because its pane couldn't be read isn't an answered wait; one the pane showed is", () => {
    const f = seat("codex");
    f.hook("PermissionRequest", 7);
    f.hook("PermissionPromptConfirmed", 5, "unverified");
    f.hook("Stop", 2);
    expect(f.waits(8)).toBeNull();
    f.hook("PermissionPromptConfirmed", 1.5);
    f.hook("PermissionPromptCleared", 1);
    expect(f.waits(8)!.waitedMs).toBe(0.5 * MIN);
  });

  it.each([[null, false], [true, true]] as const)("the oracle records a Codex confirmation with its pane read as %s as verified=%s", async (visible, verified) => {
    let nowMs = 0;
    const changed = vi.fn();
    const service = new SeatActivityService({ tmux: { readPaneLastActivity: async () => null }, defaultWindowSeconds: 3,
      now: () => new Date(nowMs), permissionPromptReader: async () => visible, permissionPromptChanged: changed });
    service.declareRungInventory({ seatNodeId: "seat", sessionName: "session" }, CODEX_ACTIVITY_RUNG_INVENTORY);
    // A Codex permission request, as its hook reports it; past its grace the poll reads the pane.
    service.reportEvidence({ seatNodeId: "seat", sessionName: "session", rung: "lifecycle-hooks", sourceId: "codex:hooks",
      seq: 1, observedAt: new Date(nowMs).toISOString(), permissionRequest: { id: "turn" } });
    nowMs = 3_000;
    await service.pollSeat("session");
    expect(changed).toHaveBeenCalledWith("session", true, "codex", verified);
  });

  // The oracle and the store together, one Codex request through a run of pane reads a minute apart. The callback records what
  // the daemon records (startup.ts): a confirmation keeps whether the prompt was seen. Only the time the pane showed the prompt
  // is credited; the hold on input never lifts on an unreadable read.
  async function paneReads(reads: Array<boolean | null>, { stopAfter = false } = {}) {
    const f = seat("codex");
    const base = f.now - 10 * MIN;
    let nowMs = 0;
    const at = () => new Date(base + nowMs).toISOString();
    const recorded: string[] = [];
    let read = 0;
    const service = new SeatActivityService({ tmux: { readPaneLastActivity: async () => null }, defaultWindowSeconds: 3,
      now: () => new Date(base + nowMs), permissionPromptReader: async () => reads[read++] ?? null,
      permissionPromptChanged: (sessionName, confirmed, runtime, verified) => {
        const hookEvent = confirmed ? "PermissionPromptConfirmed" : "PermissionPromptCleared";
        const subtype = confirmed && !verified ? "unverified" : null;
        recorded.push(subtype ? `${hookEvent}:${subtype}` : hookEvent);
        const r = f.store.recordHookEvent({ sessionName, runtime, generation: f.generation, hookEvent, subtype, occurredAt: at() });
        expect(r.ok, JSON.stringify(r)).toBe(true);
      } });
    service.declareRungInventory({ seatNodeId: "seat", sessionName: f.name }, CODEX_ACTIVITY_RUNG_INVENTORY);
    service.reportEvidence({ seatNodeId: "seat", sessionName: f.name, rung: "lifecycle-hooks", sourceId: "codex:hooks",
      seq: 1, observedAt: at(), permissionRequest: { id: "turn" } });
    // What the store says after each read: the answered waits inside the whole sequence.
    const answered = () => f.store.endedPersonWaits({ sessionName: f.name, sinceMs: base, untilMs: base + 10 * MIN });
    const afterEachRead: Array<ReturnType<typeof answered>> = [];
    for (let i = 0; i < reads.length; i++) { nowMs = 3_000 + i * 60_000; await service.pollSeat(f.name); afterEachRead.push(answered()); }
    expect(read).toBe(reads.length);
    if (stopAfter) {
      nowMs += 60_000;
      expect(f.store.recordHookEvent({ sessionName: f.name, runtime: "codex", generation: f.generation, hookEvent: "Stop", occurredAt: at() }).ok).toBe(true);
    }
    return { recorded, credited: f.waits(11)?.waitedMs ?? 0, afterEachRead, f, base };
  }

  it("unreadable, then shown, then answered: the wait is recorded from when the pane showed it, and that minute is credited", async () => {
    expect(await paneReads([null, true, false])).toMatchObject({
      recorded: ["PermissionPromptConfirmed:unverified", "PermissionPromptConfirmed", "PermissionPromptCleared"], credited: MIN });
  });

  it("shown, answered, then an unreadable read of the same request: only the shown minute is credited, not the unknown one after", async () => {
    expect(await paneReads([true, false, null], { stopAfter: true })).toMatchObject({
      recorded: ["PermissionPromptConfirmed", "PermissionPromptCleared", "PermissionPromptConfirmed:unverified"], credited: MIN });
  });

  it("shown, then unreadable while still held, then answered: the credit stops at the unreadable read, and the answer is the clear", async () => {
    const run = await paneReads([true, null, false]);
    expect(run).toMatchObject({
      recorded: ["PermissionPromptConfirmed", "PermissionPromptConfirmed:unverified", "PermissionPromptCleared"], credited: MIN });
    const shown = run.base + 3_000, unreadable = shown + MIN, cleared = unreadable + MIN;
    // Between the unreadable read and the clear, nobody has answered: no answered wait yet.
    expect(run.afterEachRead[1]).toBeNull();
    // After the clear: the shown minute, answered at the clear (never at the unreadable read).
    expect(run.afterEachRead[2]).toEqual({ waitedMs: MIN, lastEndedAt: new Date(cleared).toISOString() });
    // The pickup names the clear as the answer: 4 minutes on the claim, the shown minute not counted.
    const pickup = derivePickup({ state: "in-progress", claimedAt: new Date(run.base).toISOString(), lastMeaningfulAt: new Date(run.base).toISOString(),
      lastHeartbeat: null, postClaimMotionCount: 0, activity: "idle", now: new Date(run.base + 4 * MIN), thresholdMinutes: 3,
      personWait: (sinceMs: number, untilMs: number) => run.f.store.endedPersonWaits({ sessionName: run.f.name, sinceMs, untilMs }) });
    expect(pickup).toMatchObject({ state: "working", grace: "answered-wait" });
    expect(pickup.evidence).toContain(`answered by ${new Date(cleared).toISOString()}`);
    expect(pickup.evidence).not.toContain(new Date(unreadable).toISOString());
  });

  it("marks a claim working only by the answered wait, and not one its own activity keeps working", () => {
    const now = new Date("2026-12-12T18:06:13.000Z");
    const claim = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * MIN).toISOString();
    const base = { state: "in-progress", lastHeartbeat: null, postClaimMotionCount: 0, activity: "idle", now, thresholdMinutes: 3 };
    const wait = () => ({ waitedMs: 30 * MIN, lastEndedAt: claim(10) });
    expect(derivePickup({ ...base, claimedAt: claim(7), lastMeaningfulAt: claim(7), personWait: () => ({ waitedMs: 5.7 * MIN, lastEndedAt: claim(1.3) }) }))
      .toMatchObject({ state: "working", grace: "answered-wait" });
    expect(derivePickup({ ...base, activity: "working", claimedAt: claim(70), lastMeaningfulAt: claim(70), workingCeilingMinutes: 60, personWait: wait }))
      .toMatchObject({ state: "working", grace: "answered-wait" });
    const own = derivePickup({ ...base, activity: "working", claimedAt: claim(50), lastMeaningfulAt: claim(50), workingCeilingMinutes: 60, personWait: wait });
    expect(own.state).toBe("working");
    expect(own.grace).toBeUndefined();
  });
});
