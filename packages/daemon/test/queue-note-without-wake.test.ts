// A note another seat adds to an agent seat's open row goes into that row's history, and doesn't wake the seat. The
// update's reply says so to whoever wrote it, and names the two routes that do reach the owner: a message, or a queue
// item of its own. A closed row instead reports history-only recording and its recorded close/successor, without a wake.
// On open rows it says nothing for the owner's own notes (under any of its addresses), OpenRig's bookkeeping, a
// row a person's conversation, an outside address or a terminal owns, or a row the owner's own work waits on with
// a repeating wait, which the note makes due. A real seat on a rig named `system` is told, as any writer is.
// It speaks only about the owner: a wait another seat has parked on the row still wakes that seat.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const OWNER = "dev-owner@lab";
const OWNER_PHYSICAL = "lab-dev-owner";
const WRITER = "dev-writer@lab";
const WAITER = "dev-waiter@lab";
const SHELL = "dev-shell@lab";
const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const ANSWER = "Answer to your 14:11Z request: restore only the selected public key.";
const advice = (qitemId: string) => `Recorded on ${qitemId}'s history. This note does not wake ${OWNER}. If they need it now, `
  + `send them a message or create a queue item addressed to them: rig send ${OWNER} "<message>", or rig queue create `
  + `--destination ${OWNER} --summary "<what they need>" --body-file <file>.`;

describe("a note on another agent seat's open row says it doesn't wake that seat", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let jobs: WatchdogJobsRepository;
  let typed: string[];
  let app: Hono;
  let stop: () => void;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }),
      resolveSessionAddresses: (name) => [OWNER, OWNER_PHYSICAL].includes(name) ? [OWNER, OWNER_PHYSICAL] : [name] });
    repo.attachOutbox(new OutboxHandler(db));
    typed = [];
    repo.attachTransport({ send: async (destination: string) => {
      typed.push(destination);
      return { ok: true, verified: true, sent: true, inputPhase: "written" };
    } } as never);
    jobs = new WatchdogJobsRepository(db);
    repo.attachWatchdogJobsRepository(jobs);
    stop = repo.startWaitReminders();
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-lab', 'lab')").run();
    for (const [id, logical, runtime] of [["node-owner", "dev.owner", "claude-code"], ["node-writer", "dev.writer", "codex"],
      ["node-waiter", "dev.waiter", "claude-code"], ["node-shell", "dev.shell", "terminal"]] as const) {
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, 'rig-lab', ?, ?, '/tmp')").run(id, logical, runtime);
    }
    app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); await next(); });
    app.route("/api/queue", queueRoutes());
  });
  afterEach(() => { stop(); db.close(); });

  const row = async (destinationSession = OWNER, sourceSession = WRITER) =>
    (await repo.create({ sourceSession, destinationSession, body: "restore the lane's key access", summary: "key access", nudge: false })).qitemId;
  async function note(qitemId: string, actor: string, body: Record<string, unknown> = { transitionNote: ANSWER }) {
    const res = await app.request(`/api/queue/${qitemId}/update`, { method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": actor }, body: JSON.stringify(body) }, LOCAL);
    expect(res.status).toBe(200);
    return await res.json() as { state: string; advisories?: Array<{ code: string; qitemId?: string; owner?: string; message?: string }> };
  }
  const noteAdvice = (reply: { advisories?: Array<{ code: string; message?: string }> }) => (reply.advisories ?? []).filter((a) => a.code === "note_without_wake");

  it.each(["pending", "in-progress", "blocked"] as const)("on a %s row: the note is saved, its writer is told it doesn't wake the owner, and the owner isn't woken", async (state) => {
    const id = await row();
    if (state !== "pending") repo.claim({ qitemId: id, destinationSession: OWNER });
    if (state === "blocked") repo.update({ qitemId: id, actorSession: OWNER, state: "blocked", blockedOn: "external:vendor", wakeAfterSeconds: 600 });
    typed.length = 0;
    const reply = await note(id, WRITER);
    expect(reply.state).toBe(state);
    expect(repo.listTransitions(id).at(-1)).toMatchObject({ actorSession: WRITER, transitionNote: ANSWER, state });
    expect(noteAdvice(reply)).toEqual([{ code: "note_without_wake", qitemId: id, owner: OWNER, message: advice(id) }]);
    expect(typed).toEqual([]);
  });

  it("says nothing to the owner itself, under any of its addresses", async () => {
    const id = await row();
    expect(noteAdvice(await note(id, OWNER))).toEqual([]);
    expect(repo.noteLeavesOwnerUnwoken(id, OWNER_PHYSICAL)).toBeNull();
  });

  it("says nothing for OpenRig's own bookkeeping", async () => {
    const id = await row();
    for (const actor of ["daemon@kernel", "stuck-sweep@system", "watchdog@system", "system:sweep"]) {
      expect(repo.noteLeavesOwnerUnwoken(id, actor)).toBeNull();
    }
    expect(repo.noteLeavesOwnerUnwoken(id, WRITER)).toBe(OWNER);
  });

  it("advises a real seat on a rig named system and shows its note after claim", async () => {
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-system', 'system')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-ops-lead', 'rig-system', 'ops.lead', 'claude-code', '/tmp')").run();
    const id = await row();
    repo.claim({ qitemId: id, destinationSession: OWNER });
    expect(noteAdvice(await note(id, "ops-lead@system"))).toEqual([{ code: "note_without_wake", qitemId: id, owner: OWNER, message: advice(id) }]);
    for (const actor of ["stuck-sweep@system", "watchdog@system", "daemon@kernel", "system:sweep", "system"]) {
      repo.transitionLog.append({ qitemId: id, actorSession: actor, state: "in-progress", transitionNote: "Bookkeeping" });
    }
    const shown = await app.request(`/api/queue/${id}`);
    expect(shown.status).toBe(200);
    const shownBody = await shown.json();
    if (!shownBody || typeof shownBody !== "object" || !("notesSinceClaim" in shownBody)) throw new Error("Missing notesSinceClaim");
    const { notesSinceClaim } = shownBody;
    expect(notesSinceClaim).toMatchObject({ count: 1, latest: { actorSession: "ops-lead@system", excerpt: ANSWER } });
    expect(notesSinceClaim).not.toHaveProperty("ambiguous");
  });

  it.each(["done", "canceled", "handed-off", "failed", "denied"] as const)("a note on %s work reports the recorded close without reopening, notifying or copying it", async (state) => {
    const id = await row();
    repo.update({ qitemId: id, actorSession: OWNER, state,
      ...(state === "handed-off" ? { closureReason: "handed_off_to", closureTarget: WAITER }
        : state === "done" ? { closureReason: "no-follow-on" } : {}) });
    const closed = repo.closingTransition(id, state)!;
    const before = db.prepare("SELECT qitem_id FROM queue_items ORDER BY qitem_id").all();
    typed.length = 0;
    const reply = await note(id, WRITER);
    expect(reply.state).toBe(state);
    expect(repo.listTransitions(id).at(-1)).toMatchObject({ actorSession: WRITER, transitionNote: ANSWER, state });
    expect(noteAdvice(reply)).toEqual([expect.objectContaining({ code: "note_without_wake", qitemId: id,
      closedState: state, closedBy: OWNER, closedAt: closed.ts })]);
    const message = noteAdvice(reply)[0]!.message!;
    expect(message).toContain(`closed (${state})`);
    expect(message).toContain("history only");
    expect(message).toContain("this update notified no one");
    expect(message).toContain("rig send <session>");
    expect(message).toContain("rig queue create --destination <session>");
    expect(typed).toEqual([]);
    expect(db.prepare("SELECT qitem_id FROM queue_items ORDER BY qitem_id").all()).toEqual(before);
  });

  it("keeps a foreign successor as recorded, with no reachability or current-ownership claim", async () => {
    const id = await row();
    const successor = "qitem-successor@other-host";
    repo.update({ qitemId: id, actorSession: OWNER, state: "done", closureReason: "handed_off_to", closureTarget: successor });
    typed.length = 0;
    await note(id, WRITER);
    const reply = await note(id, WAITER);
    expect(noteAdvice(reply)).toEqual([expect.objectContaining({ closedBy: OWNER, successor,
      message: expect.stringContaining(`Recorded successor: ${successor}`) })]);
    expect(noteAdvice(reply)[0]!.message).toContain("not checked for reachability or current ownership");
    expect(typed).toEqual([]);
  });

  it("does not mistake a late note for the closer when the closing history is missing", async () => {
    const id = await row();
    repo.update({ qitemId: id, actorSession: OWNER, state: "done", closureReason: "no-follow-on" });
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(id);
    const reply = await note(id, WRITER);
    expect(noteAdvice(reply)).toEqual([expect.objectContaining({ closedState: "done", closedBy: null, closedAt: null,
      message: expect.stringContaining("Closing actor and time are unknown") })]);
  });

  it("also explains history-only recording to the closer and on a terminal-owned closed row", async () => {
    const id = await row(SHELL);
    repo.update({ qitemId: id, actorSession: OWNER, state: "done", closureReason: "no-follow-on" });
    expect(noteAdvice(await note(id, OWNER))).toEqual([expect.objectContaining({ closedState: "done", closedBy: OWNER })]);
  });

  it.each([["a terminal", SHELL], ["an outside address", "reader@external"]])("says nothing on a row %s owns", async (_label, owner) => {
    const id = await row(owner);
    expect(noteAdvice(await note(id, WRITER))).toEqual([]);
  });

  it("says nothing on a row a person's own conversation owns", async () => {
    const created = await app.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ qitemId: "qitem-goal-1", destinationSession: OWNER, body: "Goal", summary: "goal", nudge: false, returnRoute: "auto" }) }, LOCAL);
    expect(created.status).toBe(201);
    const conversation = (await created.json() as { returnRoute: string }).returnRoute;
    const id = await row(conversation, OWNER);
    expect(noteAdvice(await note(id, WRITER))).toEqual([]);
  });

  it("says nothing when the owner's own work waits on the row with a repeating wait, which the note makes due", async () => {
    const id = await row();
    const work = await row(OWNER, OWNER);
    await repo.update({ qitemId: work, actorSession: OWNER, state: "blocked", blockedOn: id,
      wakeAfterSeconds: 300, wakeMaxSeconds: 2400, wakeMessage: "the key answer" });
    expect(noteAdvice(await note(id, WRITER))).toEqual([]);
  });

  it("still tells the writer when the owner's waiting work was transferred to another host, since that wait wakes no one here", async () => {
    const id = await row();
    const work = await row(OWNER, OWNER);
    await repo.update({ qitemId: work, actorSession: OWNER, state: "blocked", blockedOn: id,
      wakeAfterSeconds: 300, wakeMaxSeconds: 2400, wakeMessage: "the key answer" });
    // Fenced as a transfer to another host leaves it: the row keeps its state and its wait, and its wakes go nowhere.
    db.prepare(`INSERT INTO queue_transfer_ledger (record_id, side, kind, transfer_id, archive_digest, origin_host_id,
      origin_minted_at, destination_host_id, authorization_digest, mapping_digest, actor, recorded_at)
      VALUES ('rel-work', 'origin', 'relinquished', 'xfer-1', 'digest', 'origin', 'minted', 'target', 'auth', 'map', 'operator', '1')`).run();
    db.prepare(`INSERT INTO queue_transfer_relinquished (qitem_id, record_id, archive_digest, destination_host_id, source_state)
      VALUES (?, 'rel-work', 'digest', 'target', 'blocked')`).run(work);
    expect(repo.transferFence(work)).toBeTruthy();
    expect(noteAdvice(await note(id, WRITER))).toEqual([{ code: "note_without_wake", qitemId: id, owner: OWNER, message: advice(id) }]);
  });

  it.each([["a plain park", {}], ["a one-shot timer", { wakeAfterSeconds: 600 }]] as const)(
    "still tells the writer when the owner's work waits on the row with %s, which a note doesn't move", async (_label, wake) => {
      const id = await row();
      const work = await row(OWNER, OWNER);
      await repo.update({ qitemId: work, actorSession: OWNER, state: "blocked", blockedOn: id, ...wake });
      expect(noteAdvice(await note(id, WRITER))).toEqual([{ code: "note_without_wake", qitemId: id, owner: OWNER, message: advice(id) }]);
    });

  it("says nothing for a state change or a summary alone", async () => {
    const id = await row();
    expect(noteAdvice(await note(id, WRITER, { summary: "key access, retried" }))).toEqual([]);
    expect(noteAdvice(await note(id, WRITER, { state: "blocked", blockedOn: "external:vendor", transitionNote: ANSWER }))).toEqual([]);
  });

  it("speaks only about the owner: a repeating wait another seat parked on the row still wakes that seat now", async () => {
    const id = await row();
    const waiting = await row(WAITER, WAITER);
    repo.update({ qitemId: waiting, actorSession: WAITER, state: "blocked", blockedOn: id,
      wakeAfterSeconds: 300, wakeMaxSeconds: 2400, wakeMessage: "the key answer" });
    const job = repo.getParkWakeStatus(waiting)!.ref;
    const reply = await note(id, WRITER);
    expect(noteAdvice(reply)).toEqual([expect.objectContaining({ owner: OWNER, message: advice(id) })]);
    const wait = jobs.getById(job)!;
    expect(JSON.parse(wait.specYaml).context.queue_wait.eventPending).toBe(true);
    expect(wait.lastEvaluationAt).toBe(new Date(0).toISOString());
  });
});
