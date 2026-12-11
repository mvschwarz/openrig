import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { destinationReachability, LISTENING_GRACE_MS, readInboxWork, waitForInboxWork } from "../src/domain/queue-inbox-wait.js";
import { queueRoutes } from "../src/routes/queue.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// New work addressed to a seat, waited for: rig queue wait and the MCP wait tool. It subscribes before it reads, returns
// work already waiting on a call with no cursor, and carries a cursor so a row is never returned twice unless it changes.
describe("waiting for new work addressed to a seat", () => {
  let db: ReturnType<typeof createDb>;
  let bus: EventBus;
  let repo: QueueRepository;
  const SEAT = "dev-impl@team";
  const create = (destinationSession = SEAT, summary = "Fix the login page") =>
    repo.create({ sourceSession: "lead@team", destinationSession, body: `${summary}.`, summary, nudge: false });
  const wait = (since: number | null, seconds: number, signal = new AbortController().signal) =>
    waitForInboxWork(repo, bus, SEAT, since, seconds, signal);

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
  });
  afterEach(() => { db.close(); });

  it("answers at once with work already waiting when there's no cursor, oldest first, and only this seat's", async () => {
    const first = await create(SEAT, "first");
    await create("someone-else@team", "not mine");
    const second = await create(SEAT, "second");
    // Rows made in the same millisecond tie on ts_created and fall back to their random ids, so the order is pinned.
    const setCreated = db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?");
    setCreated.run("2026-12-05T10:00:00.000Z", first.qitemId);
    setCreated.run("2026-12-05T10:00:01.000Z", second.qitemId);
    const result = await wait(null, 5);
    expect(result).toMatchObject({ seat: SEAT, outcome: "work", seconds: 5 });
    expect(result.items.map((item) => [item.qitemId, item.summary, item.sourceSession])).toEqual([
      [first.qitemId, "first", "lead@team"], [second.qitemId, "second", "lead@team"]]);
    expect(result.cursor).toBeGreaterThan(0);
  });

  it("with the cursor it gave, the same work isn't new again; work created during the wait is, and it answers when it lands", async () => {
    await create(SEAT, "already seen");
    const { cursor } = await wait(null, 0);
    const started = Date.now();
    setTimeout(() => void create(SEAT, "arrived during the wait"), 50);
    const result = await wait(cursor, 5);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(result.items.map((item) => item.summary)).toEqual(["arrived during the wait"]);
    expect(result.cursor).toBeGreaterThan(cursor);
  });

  it("says nothing new arrived when the time is up, with a cursor to carry on from", async () => {
    const result = await wait(null, 1);
    expect(result).toMatchObject({ items: [], outcome: "timeout", seconds: 1 });
    expect(typeof result.cursor).toBe("number");
  });

  it("a claimed row is in progress, so it isn't new work; other seats' work never wakes the wait", async () => {
    const row = await create(SEAT, "taken");
    repo.claim({ qitemId: row.qitemId, destinationSession: SEAT });
    const { cursor } = await wait(null, 0);
    expect(readInboxWork(repo, SEAT, null).items).toEqual([]);
    setTimeout(() => void create("someone-else@team", "not mine"), 50);
    expect((await wait(cursor, 1)).outcome).toBe("timeout");
  });

  it("stops and lets go of the queue when the caller cancels", async () => {
    const controller = new AbortController();
    const pending = wait(null, 30, controller.signal);
    setTimeout(() => controller.abort(new Error("caller left")), 20);
    await expect(pending).rejects.toThrow("caller left");
    // A change after the cancel finds no listener left to answer.
    await create(SEAT, "after the cancel");
  });

  it("work addressed to another current address of the seat (an attached seat's physical name) is its work too", async () => {
    // As list and claim read it: the startup resolver names an attached seat's physical address beside its name.
    repo = new QueueRepository(db, bus, { validateRig: () => true,
      resolveSessionAddresses: (name) => name === "person-agent@team" ? [name, "0"] : [name] });
    const physical = await repo.create({ sourceSession: "lead@team", destinationSession: "0", body: "Via the pane.",
      summary: "via the pane", nudge: false });
    await repo.create({ sourceSession: "lead@team", destinationSession: "1", body: "Another pane.", summary: "not mine", nudge: false });
    const result = await waitForInboxWork(repo, bus, "person-agent@team", null, 0, new AbortController().signal);
    expect(result.items.map((item) => item.qitemId)).toEqual([physical.qitemId]);
  });

  it("a row a transfer relinquished to another host isn't new work: its claim would be refused", async () => {
    const kept = await create(SEAT, "still here");
    const moved = await create(SEAT, "moved away");
    vi.spyOn(repo, "transferFence").mockImplementation((id: string) => id === moved.qitemId
      ? { fenced: true as const, destinationHostId: "host-b", archiveDigest: "d".repeat(64), reconciledAt: null } : undefined);
    const result = await wait(null, 0);
    expect(result.items.map((item) => [item.qitemId, item.destinationSession])).toEqual([[kept.qitemId, SEAT]]);
  });

  it("an answer to this seat's own ask comes back as new work: its row blocked on the ask returns when the ask closes", async () => {
    const mine = await create(SEAT, "my work");
    repo.claim({ qitemId: mine.qitemId, destinationSession: SEAT });
    const ask = await repo.create({ sourceSession: SEAT, destinationSession: "reviewer@team", body: "Is this right?",
      summary: "Is this right?", nudge: false });
    await repo.update({ qitemId: mine.qitemId, actorSession: SEAT, state: "blocked", blockedOn: ask.qitemId } as never);
    const { cursor, items } = await wait(null, 0);
    expect(items).toEqual([]);
    const started = Date.now();
    setTimeout(() => {
      repo.claim({ qitemId: ask.qitemId, destinationSession: "reviewer@team" });
      void repo.update({ qitemId: ask.qitemId, actorSession: "reviewer@team", state: "done", closureReason: "no-follow-on" } as never);
    }, 50);
    const result = await wait(cursor, 5);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(result.items.map((item) => [item.qitemId, item.summary])).toEqual([[mine.qitemId, "my work"]]);
  });

  it("with the cursor it gave, OpenRig's own record of a wake attempt doesn't make unchanged work new again", async () => {
    const row = await create(SEAT, "already seen");
    const { cursor } = await wait(null, 0);
    // A wake that reached the seat at its usage limit writes a daemon note on the row (#4756): bookkeeping, not a change.
    repo.recordNudgeAttempt(row.qitemId, "sent", { asOf: "2026-12-11T00:00:00.000Z", resetsAt: "2026-12-11T05:00:00.000Z" });
    expect((db.prepare("SELECT MAX(transition_id) AS id FROM queue_transitions WHERE qitem_id = ?").get(row.qitemId) as { id: number }).id)
      .toBeGreaterThan(cursor);
    expect(readInboxWork(repo, SEAT, cursor).items).toEqual([]);
    expect(readInboxWork(repo, SEAT, null).items.map((item) => item.qitemId)).toEqual([row.qitemId]);
  });

  describe("GET /api/queue/wait", () => {
    const app = () => {
      const hono = new Hono();
      hono.use("*", async (c, next) => { c.set("queueRepo" as never, repo as never); c.set("eventBus" as never, bus as never); await next(); });
      hono.route("/api/queue", queueRoutes());
      return hono;
    };

    it("answers with the seat's new work and a cursor", async () => {
      const row = await create(SEAT, "for the route");
      const res = await app().request(`/api/queue/wait?seat=${encodeURIComponent(SEAT)}&waitSeconds=0`);
      expect(res.status).toBe(200);
      const body = await res.json() as { items: Array<{ qitemId: string }>; cursor: number; outcome: string };
      expect(body.items.map((item) => item.qitemId)).toEqual([row.qitemId]);
      expect(body.outcome).toBe("work");
    });

    it.each([
      ["", "seat_required"],
      [`seat=${encodeURIComponent(SEAT)}&waitSeconds=51`, "invalid_wait_seconds"],
      [`seat=${encodeURIComponent(SEAT)}&since=-1`, "invalid_since"],
      [`seat=${encodeURIComponent(SEAT)}&since=abc`, "invalid_since"],
    ])("refuses a malformed request (%s)", async (query, error) => {
      const res = await app().request(`/api/queue/wait?${query}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error });
    });

    it("a seat's own wait checks it in, so it reads as listening; another actor's wait for it doesn't", async () => {
      const waitAs = (sender: string) => app().request(`/api/queue/wait?seat=${encodeURIComponent(SEAT)}&waitSeconds=0`,
        { headers: { "X-OpenRig-Session": sender } });
      expect((await waitAs("lead@team")).status).toBe(200);
      expect(repo.lastInboxCheckIn(SEAT)).toEqual({ state: "never" });
      expect(destinationReachability(repo, SEAT).listening).toBe(false);
      expect((await waitAs(SEAT)).status).toBe(200);
      expect(repo.lastInboxCheckIn(SEAT).state).toBe("seen");
      expect(destinationReachability(repo, SEAT)).toMatchObject({ listening: true,
        message: expect.stringMatching(new RegExp(`^${SEAT} is listening: it read its own queue at .+, within the last 2 minutes\\. Listening isn't a pickup; its claim is\\.$`)) });
    });

    it("a pending row's show says whether its seat is listening; a claimed row's doesn't", async () => {
      const row = await create(SEAT, "shown");
      repo.recordInboxCheckIn(SEAT);
      const shown = await (await app().request(`/api/queue/${row.qitemId}`)).json() as { reachability?: Record<string, unknown> };
      expect(shown.reachability).toMatchObject({ destinationSession: SEAT, listening: true, wakeReceiver: "possible" });
      expect(shown.reachability).not.toHaveProperty("code");
      repo.claim({ qitemId: row.qitemId, destinationSession: SEAT });
      const claimed = await (await app().request(`/api/queue/${row.qitemId}`)).json() as Record<string, unknown>;
      expect(claimed).not.toHaveProperty("reachability");
    });

    it("a create's receipt names a waiting listener, and says nothing when a wake may land and nobody is listening", async () => {
      const post = (destinationSession: string) => app().request("/api/queue/create", { method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@team" },
        body: JSON.stringify({ sourceSession: "lead@team", destinationSession, body: "Fix the login page.", nudge: false }) });
      const quiet = await (await post(SEAT)).json() as { advisories?: Array<{ code: string }> };
      expect((quiet.advisories ?? []).map((a) => a.code)).not.toContain("destination_reachability");
      repo.recordInboxCheckIn(SEAT);
      const heard = await (await post(SEAT)).json() as { advisories?: Array<Record<string, unknown>> };
      expect(heard.advisories).toContainEqual(expect.objectContaining({ code: "destination_reachability", destinationSession: SEAT,
        listening: true, wakeReceiver: "possible" }));
    });
  });

  describe("whether anything can hear new work", () => {
    const HOSTED = "helper@lab";
    let hosted: QueueRepository;
    beforeEach(() => {
      // A known topology, so an address with no pane isn't read as a pane by default; the helper is a hosted member with no
      // wake trigger: nothing can push work to it.
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-lab', 'lab')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-lead', 'rig-lab', 'lead', 'claude-code', '/tmp')").run();
      hosted = new QueueRepository(db, bus, { validateRig: () => true, hostedWake: () => null, isHostedMember: (d) => d === HOSTED });
    });

    it("with no wake receiver and nobody listening, says nothing can hear it now, without starting anything", () => {
      const notifier = vi.fn();
      hosted.attachWakeWithoutReceiverNotifier(notifier);
      expect(destinationReachability(hosted, HOSTED)).toMatchObject({ listening: false, lastCheckInAt: null, wakeReceiver: "none",
        message: `Nothing can hear this now: no wake can reach ${HOSTED} (no running agent pane or wake trigger), and it isn't listening (no read of its own queue is recorded here). The work waits until it next reads its queue.` });
      // Reporting reachability never fires the cold start a failed wake would.
      expect(notifier).not.toHaveBeenCalled();
    });

    it("listening lasts 2 minutes after the seat last read its own queue, and is reporting only", () => {
      const at = new Date("2026-12-05T10:00:00.000Z");
      hosted.recordInboxCheckIn(HOSTED, at);
      const later = (ms: number) => destinationReachability(hosted, HOSTED, new Date(at.getTime() + ms));
      expect(later(LISTENING_GRACE_MS)).toMatchObject({ listening: true, wakeReceiver: "none", lastCheckInAt: at.toISOString() });
      expect(later(LISTENING_GRACE_MS + 1000)).toMatchObject({ listening: false,
        message: expect.stringContaining(`it isn't listening (it last read its own queue at ${at.toISOString()})`) });
    });

    it("a wait's answer counts as the seat's latest read, though check-ins are otherwise written once a minute", () => {
      const at = new Date("2026-12-05T10:00:00.000Z");
      const after = (ms: number) => new Date(at.getTime() + ms);
      hosted.recordInboxCheckIn(HOSTED, at);
      hosted.recordInboxCheckIn(HOSTED, after(20_000));
      expect(hosted.lastInboxCheckIn(HOSTED)).toEqual({ state: "seen", at: at.toISOString() });
      hosted.recordInboxCheckIn(HOSTED, after(45_000), { everyRead: true });
      expect(destinationReachability(hosted, HOSTED, after(121_000))).toMatchObject({ listening: true, lastCheckInAt: after(45_000).toISOString() });
      expect(destinationReachability(hosted, HOSTED, after(45_000 + LISTENING_GRACE_MS + 1000))).toMatchObject({ listening: false });
    });

    it("says it doesn't know when the record of queue reads can't be read, never that the seat isn't listening", () => {
      vi.spyOn(hosted, "lastInboxCheckIn").mockReturnValue({ state: "unknown" });
      expect(destinationReachability(hosted, HOSTED)).toMatchObject({ listening: null, lastCheckInAt: null,
        message: expect.stringContaining("whether it's listening isn't known") });
    });
  });
});
