// Slice 13 (#3270 round 1): the hook bridge's routes through the real router. A waiter's activity grant is bound exactly as
// the activity route binds it, once the body has arrived: a pending, stale or wrong-generation grant, one for another
// seat, and one revoked while its body arrives are all refused, and nothing is claimed. A person's terminal with no seat
// identity can opt a seat in; the change is recorded as unattributed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { Hono } from "hono";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { HookBridge, UNATTRIBUTED_ACTOR } from "../src/domain/hook-bridge.js";
import { hookBridgeRoutes } from "../src/routes/hook-bridge.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "dev-impl@team", OTHER = "dev-other@team", INSTALL_TOKEN = "install-token";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture() {
  const db = createAllMigrationsTestDb();
  cleanups.push(() => db.close());
  const rigs = new RigRepository(db);
  const rig = rigs.createRig("team");
  const seat = rigs.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
  const other = rigs.addNode(rig.id, "dev.other", { runtime: "claude-code" });
  const sessions = new SessionRegistry(db);
  const occupy = (nodeId: string, name: string, kind?: "handover", reserved?: string) => {
    const session = sessions.registerSession(nodeId, name, kind, reserved);
    sessions.updateStatus(session.id, "running");
  };
  occupy(seat.id, SEAT);
  occupy(other.id, OTHER);
  const store = new AgentActivityStore({ db, eventBus: new EventBus(db),
    resolveOccupantGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (id, generation) => sessions.isOccupantGenerationRegistered(id, generation) });
  const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name), async () => {});
  const clock = { now: Date.now() };
  const newBridge = () => new HookBridge(db, { now: () => clock.now, lease: (id, fn) => guard.exclusive(id, fn),
    sameOccupant: (nodeId, a, b) => sessions.isSameOccupantByAdoption(nodeId, a, b) });
  let bridge = newBridge();
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore" as never, store as never);
    c.set("activityHookToken" as never, INSTALL_TOKEN as never);
    c.set("sessionRegistry" as never, sessions as never);
    c.set("tmuxAdapter" as never, { deliveryGuard: guard } as never);
    c.set("hookBridge" as never, bridge as never);
    await next();
  });
  app.route("/api/hook-bridge", hookBridgeRoutes);
  const grants = new ActivityGrantStore(db);
  const generation = (nodeId: string) => sessions.currentOccupantTenure(nodeId)!.generationUuid;
  const issue = (nodeId = seat.id, gen = generation(seat.id)) => grants.issue({ nodeId, generation: gen, issuedBy: "launch" });
  async function post(path: string, token: string | null, body: unknown) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await app.request(`/api/hook-bridge/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }
  /** A post whose body arrives only when released, so a test can act while the route reads it. */
  function heldPost(path: string, token: string, body: unknown) {
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const stream = new ReadableStream<Uint8Array>({ async pull(controller) { started(); await gate; controller.enqueue(bytes); controller.close(); } }, { highWaterMark: 0 });
    const response = app.request(`/api/hook-bridge/${path}`, { method: "POST", body: stream, duplex: "half",
      headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json" } } as RequestInit)
      .then(async (res) => ({ status: res.status, body: await res.json() as Record<string, unknown> }));
    return { reading, release, response };
  }
  return { db, seat, other, sessions, guard, bridge, grants, generation, issue, post, heldPost, app, clock, restartBridge: () => { bridge = newBridge(); return bridge; }, replace: (reserved?: string) => occupy(seat.id, SEAT, "handover", reserved) };
}

const armBody = (f: ReturnType<typeof fixture>, extra: Record<string, unknown> = {}) => ({ sessionName: SEAT, generation: f.generation(f.seat.id), hookEvent: "Stop", ...extra });


/** Fails the registry's combined current-tenure read (the tenure with its newest session's mark) as a failing disk would;
 *  every other statement, including the ledger-existence read, still runs. `succeedFirst` lets that many combined reads
 *  through before the failures start. */
function failCurrentTenureRead(db: ReturnType<typeof createAllMigrationsTestDb>, succeedFirst = 0) {
  const prepare = db.prepare.bind(db);
  let reads = 0;
  return vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    if (sql.includes("newest_session_mark") && ++reads > succeedFirst) throw new Error("disk I/O error");
    return prepare(sql);
  }) as typeof db.prepare);
}
describe("the hook bridge's routes (slice 13, #3270 round 1)", () => {
  it("records an opt-in from a terminal with no seat identity as unattributed, and still needs a reason", async () => {
    const f = fixture();
    expect(await f.post(`seat/${SEAT}`, null, { enabled: true, reason: "wake at turn boundaries" }))
      .toMatchObject({ status: 200, body: { ok: true, preference: { desired: true, actor: UNATTRIBUTED_ACTOR } } });
    expect(await f.post(`seat/${SEAT}`, null, { enabled: true, reason: " " })).toMatchObject({ status: 400, body: { code: "hook_bridge_reason_required" } });
  });

  it("arms a waiter whose grant is current for its own seat and generation", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const grant = f.issue();
    expect(await f.post("arm", grant.token, armBody(f))).toMatchObject({ status: 200, body: { ok: true, armId: expect.any(String) } });
  });

  it("refuses a grant naming another generation, a grant for another seat, a stale grant and a pending one", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const grant = f.issue();
    expect(await f.post("arm", grant.token, armBody(f, { generation: "11111111-1111-4111-8111-111111111111" })))
      .toMatchObject({ status: 409, body: { code: "activity_grant_stale" } });
    const others = f.issue(f.other.id, f.generation(f.other.id));
    expect(await f.post("arm", others.token, armBody(f))).toMatchObject({ status: 403, body: { code: "activity_grant_wrong_seat" } });
    f.replace();
    expect(await f.post("arm", grant.token, armBody(f))).toMatchObject({ status: 409, body: { code: "activity_grant_stale" } });
    const reserved = f.sessions.reserveOccupantGeneration()!;
    const pending = f.issue(f.seat.id, reserved);
    expect(await f.post("arm", pending.token, { sessionName: SEAT, hookEvent: "Stop" })).toMatchObject({ status: 409, body: { code: "activity_grant_pending" } });
  });

  it("refuses a grant revoked while its poll's body arrives, and claims nothing", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const grant = f.issue();
    const armed = await f.post("arm", grant.token, armBody(f));
    const target = { nodeId: f.seat.id, session: SEAT, occupant: f.generation(f.seat.id), pane: "%1" };
    f.bridge.deposit(target, SEAT, "From: peer@team\n---\nhello\n---", { actorSession: "peer@team" }, ["m1"]);
    const held = f.heldPost("poll", grant.token, armBody(f, { armId: armed.body.armId }));
    await held.reading;
    f.grants.revoke({ grantId: grant.grantId }, "test");
    held.release();
    expect(await held.response).toMatchObject({ status: 401, body: { code: "activity_grant_revoked" } });
    expect(f.bridge.queued(f.seat.id).map((r) => r.outboxId)).toEqual(["m1"]);
  });
  // #3270 round 2 (optional): a JSON null body is a bad request, never a crash.
  it("answers a waiter route whose body is JSON null as a refusal, not a server error", async () => {
    const f = fixture();
    const res = await f.post("arm", INSTALL_TOKEN, null);
    expect(res.status).toBeLessThan(500);
    expect(res.body).toMatchObject({ ok: false });
  });
  // #3270 round 3, R3-F1: a poll waiting for the seat's lease is checked again once it has it.
  const holdLease = (f: ReturnType<typeof fixture>) => {
    let release!: () => void;
    const held = f.guard.exclusive(f.seat.id, () => new Promise<void>((r) => { release = r; }));
    return { release: async () => { release(); await held; } };
  };
  const queueOne = (f: ReturnType<typeof fixture>, id: string) => f.bridge.deposit({ nodeId: f.seat.id, session: SEAT, occupant: f.generation(f.seat.id), pane: "%1" },
    SEAT, "From: peer@team\n---\nhello\n---", { actorSession: "peer@team" }, [id]);

  it("refuses a poll whose grant was revoked while it waited for the seat's lease, and claims nothing", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const grant = f.issue();
    const armed = await f.post("arm", grant.token, armBody(f));
    queueOne(f, "m1");
    const lease = holdLease(f);
    const polling = f.post("poll", grant.token, armBody(f, { armId: armed.body.armId }));
    await new Promise((r) => setTimeout(r, 30));
    f.grants.revoke({ grantId: grant.grantId }, "test");
    await lease.release();
    expect(await polling).toMatchObject({ status: 401, body: { code: "activity_grant_revoked" } });
    expect(f.bridge.queued(f.seat.id).map((r) => r.outboxId)).toEqual(["m1"]);
  });

  it("refuses a poll whose occupant was replaced while it waited for the seat's lease, and claims nothing", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const armed = await f.post("arm", INSTALL_TOKEN, armBody(f));
    queueOne(f, "m1");
    const lease = holdLease(f);
    const polling = f.post("poll", INSTALL_TOKEN, armBody(f, { armId: armed.body.armId }));
    await new Promise((r) => setTimeout(r, 30));
    f.replace();
    await lease.release();
    expect(await polling).toMatchObject({ status: 409, body: { code: "hook_bridge_stale_occupant" } });
    expect(f.bridge.queued(f.seat.id).map((r) => r.outboxId)).toEqual(["m1"]);
  });

  it("still delivers once to a poll whose authority didn't change while it waited", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const grant = f.issue();
    const armed = await f.post("arm", grant.token, armBody(f));
    queueOne(f, "m1");
    const lease = holdLease(f);
    const polling = f.post("poll", grant.token, armBody(f, { armId: armed.body.armId }));
    await new Promise((r) => setTimeout(r, 30));
    await lease.release();
    const answer = await polling;
    expect(answer).toMatchObject({ status: 200, body: { action: "deliver" } });
    expect((answer.body.messages as Array<{ outboxId: string }>).map((m) => m.outboxId)).toEqual(["m1"]);
  });

  // #4405: a failed mint leaves the current generation UNKNOWN (null). A waiter whose own generation is registered keeps
  // polling through it (the 503 an unreadable generation gives on main), and is stopped only by a KNOWN different one.
  it("an unknown current generation keeps a registered waiter polling: retryable, never 'replaced'", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const armed = await f.post("arm", INSTALL_TOKEN, armBody(f));
    const body = armBody(f, { armId: armed.body.armId });
    queueOne(f, "m1");
    const mark = (unknown: 0 | 1) => f.db.prepare("UPDATE sessions SET occupant_tenure_unknown = ? WHERE node_id = ?").run(unknown, f.seat.id);
    mark(1);
    expect(f.sessions.currentOccupantTenure(f.seat.id)).toBeNull();
    const unknown = await f.post("poll", INSTALL_TOKEN, body);
    expect(unknown).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
    expect(unknown.body.stop).toBeUndefined();
    expect(f.bridge.queued(f.seat.id).map((r) => r.outboxId)).toEqual(["m1"]);
    mark(0); // the generation reads again: the same waiter is delivered to
    expect(await f.post("poll", INSTALL_TOKEN, body)).toMatchObject({ status: 200, body: { action: "deliver" } });
  });

  // #4405 round 6: the same through a legacy activity grant. bindToGrant must not call the grant stale while the current
  // generation is unknown: it isn't known to be replaced.
  it("an unknown current generation answers a registered legacy grant's poll 503, never 'stale', and claims nothing", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const grant = f.issue();
    const armed = await f.post("arm", grant.token, armBody(f));
    expect(armed).toMatchObject({ status: 200 });
    const body = armBody(f, { armId: armed.body.armId });
    queueOne(f, "m1");
    const mark = (unknown: 0 | 1) => f.db.prepare("UPDATE sessions SET occupant_tenure_unknown = ? WHERE node_id = ?").run(unknown, f.seat.id);
    mark(1);
    expect(f.sessions.currentOccupantTenure(f.seat.id)).toBeNull();
    const unknown = await f.post("poll", grant.token, body);
    expect(unknown).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
    expect(unknown.body.stop).toBeUndefined();
    expect(f.bridge.queued(f.seat.id).map((r) => r.outboxId)).toEqual(["m1"]);
    mark(0); // the generation reads again: the same waiter is delivered to
    const delivered = await f.post("poll", grant.token, body);
    expect(delivered).toMatchObject({ status: 200, body: { action: "deliver" } });
    expect((delivered.body.messages as Array<{ outboxId: string }>).map((m) => m.outboxId)).toEqual(["m1"]);
  });

  it("a current-tenure read that fails with the mark still 0 answers a legacy grant 503 too; a known replacement stays stale", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const grant = f.issue();
    const armed = await f.post("arm", grant.token, armBody(f));
    const body = armBody(f, { armId: armed.body.armId });
    queueOne(f, "m1");
    const read = failCurrentTenureRead(f.db); // the combined read fails; the mark stays 0
    expect(f.sessions.isOccupantGenerationUnknown(f.seat.id)).toBe(false);
    expect(await f.post("poll", grant.token, body)).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
    expect(f.bridge.queued(f.seat.id).map((r) => r.outboxId)).toEqual(["m1"]);
    read.mockRestore();
    f.replace(); // a known different generation: stale, as before
    expect(await f.post("poll", grant.token, body)).toMatchObject({ status: 409, body: { code: "activity_grant_stale" } });
  });

  it("after a real failed mint, the predecessor's legacy grant is answered 503, not stale", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const grant = f.issue();
    expect(await f.post("arm", grant.token, armBody(f))).toMatchObject({ status: 200 });
    f.db.exec("CREATE TRIGGER fail_mint BEFORE INSERT ON occupant_tenures BEGIN SELECT RAISE(ABORT, 'mint refused'); END;");
    f.replace();
    expect(f.sessions.currentOccupantTenure(f.seat.id)).toBeNull();
    expect(await f.post("arm", grant.token, { sessionName: SEAT, generation: grant.generation, hookEvent: "Stop" }))
      .toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
  });

  // #4405 round 5: a waiter with NO generation (OPENRIG_OCCUPANT_GENERATION unset) on a seat whose generation is unknown
  // after a real failed mint must not arm: null === null is "no generation recorded" only on a seat with no tenure.
  it("a waiter with no generation can't arm on a seat whose generation is unknown after a failed mint", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const predecessor = f.generation(f.seat.id);
    expect(await f.post("arm", INSTALL_TOKEN, armBody(f))).toMatchObject({ status: 200 });
    expect(f.bridge.preference(f.seat.id)?.armedGeneration).toBe(predecessor);
    f.db.exec("CREATE TRIGGER fail_mint BEFORE INSERT ON occupant_tenures BEGIN SELECT RAISE(ABORT, 'mint refused'); END;");
    f.replace(); // a new registration whose mint fails: the newest session is marked, the ledger's newest is the predecessor's
    expect(f.sessions.currentOccupantTenure(f.seat.id)).toBeNull();
    expect(f.sessions.isOccupantGenerationUnknown(f.seat.id)).toBe(true);
    const noGeneration = { sessionName: SEAT, generation: null, hookEvent: "Stop" };
    const refused = await f.post("arm", INSTALL_TOKEN, noGeneration);
    expect(refused).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
    expect(refused.body.stop).toBeUndefined();
    expect(refused.body.retryAfterMs).toBeUndefined(); // the client's arm loop ends without arming
    expect(refused.body.armId).toBeUndefined();
    expect(f.bridge.preference(f.seat.id)?.armedGeneration).toBe(predecessor); // never replaced by a null arm
    // The same request with a generation key absent altogether is refused the same way.
    expect(await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, hookEvent: "Stop" })).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
  });

  it("a waiter with no generation still arms on a seat with no tenure at all (no generation recorded), as before", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    f.db.prepare("DELETE FROM occupant_tenures WHERE node_id = ?").run(f.seat.id);
    expect(f.sessions.currentOccupantTenure(f.seat.id)).toBeNull();
    expect(f.sessions.isOccupantGenerationUnknown(f.seat.id)).toBe(false);
    const armed = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: null, hookEvent: "Stop" });
    expect(armed).toMatchObject({ status: 200 });
    expect(typeof armed.body.armId).toBe("string");
  });

  // #4405 round 7: a current-tenure read that FAILS is not an empty ledger. With the mark 0 and the ledger readable, a
  // waiter with no generation gets the 503 main gives a read error when it is admitted: the existing arm stays, and
  // nothing is claimed. Once the read works again the same waiter is delivered to. (The next test fails the recheck alone.)
  it("a failed current-tenure read answers a waiter with no generation 503: the arm stays and nothing is claimed", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const current = f.generation(f.seat.id);
    const armed = await f.post("arm", INSTALL_TOKEN, armBody(f));
    expect(f.bridge.preference(f.seat.id)?.armedGeneration).toBe(current);
    queueOne(f, "m1");
    const read = failCurrentTenureRead(f.db);
    try {
      expect(f.db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id = ? LIMIT 1").get(f.seat.id)).toBeTruthy(); // the ledger reads
      expect(f.sessions.isOccupantGenerationUnknown(f.seat.id)).toBe(false); // mark 0
      const noGeneration = { sessionName: SEAT, generation: null, hookEvent: "Stop" };
      const refused = await f.post("arm", INSTALL_TOKEN, noGeneration);
      expect(refused).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
      expect(refused.body.stop).toBeUndefined();
      expect(refused.body.armId).toBeUndefined();
      expect(f.bridge.preference(f.seat.id)?.armedGeneration).toBe(current); // never replaced by a null arm
      const poll = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: null, armId: armed.body.armId });
      expect(poll).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
      expect(f.bridge.queued(f.seat.id).map((r) => r.outboxId)).toEqual(["m1"]);
    } finally {
      read.mockRestore();
    }
    expect(await f.post("poll", INSTALL_TOKEN, armBody(f, { armId: armed.body.armId })))
      .toMatchObject({ status: 200, body: { action: "deliver" } });
  });

  // #4405 round 7: the same failure at the recheck before arm alone. Admission reads the generation; the read fails only
  // afterwards, so the arm is refused 503 by the recheck and the stored arm isn't touched.
  it("a current-tenure read that fails only at the recheck before arm answers 503 and leaves the stored arm", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const current = f.generation(f.seat.id);
    expect(await f.post("arm", INSTALL_TOKEN, armBody(f))).toMatchObject({ status: 200 });
    f.db.prepare("UPDATE seat_hook_bridge SET armed_at = ? WHERE node_id = ?").run("2000-01-01T00:00:00.000Z", f.seat.id);
    const before = f.bridge.preference(f.seat.id);
    expect(before?.armedGeneration).toBe(current);
    const again = armBody(f); // reads the generation itself: built before the failures start
    const read = failCurrentTenureRead(f.db, 1); // admission's read succeeds; the recheck's fails
    let refused;
    try {
      refused = await f.post("arm", INSTALL_TOKEN, again);
    } finally {
      read.mockRestore();
    }
    expect(refused).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
    expect(refused.body.armId).toBeUndefined();
    expect(f.bridge.preference(f.seat.id)).toEqual(before); // same generation, same armed_at: nothing re-armed
  });

  it("answers the opt-in route's JSON null body as a refusal, not a server error (optional)", async () => {
    const f = fixture();
    const res = await f.post(`seat/${SEAT}`, null, null);
    expect(res.status).toBe(400);
  });
});

// #4340: the shipped waiter, real HTTP router, ledger and bridge; fetch only adapts the in-process wire.
const hookScript = createRequire(import.meta.url)("../assets/claude-hook-bridge.cjs") as {
  waiter(opts: { hookEvent: string; out: { write(s: string, done?: (error?: Error | null) => void): unknown };
    deps: Record<string, unknown> }): Promise<number>;
};
describe("successor early waiter (#4340)", () => {
  for (const credential of ["install token", "activity grant"] as const) {
    function pending() {
      const f = fixture(); f.bridge.setPreference(f.seat.id, true, "human@team", "first-turn delivery");
      const generation = f.sessions.reserveOccupantGeneration()!;
      const grant = f.issue(f.seat.id, generation);
      const token = credential === "install token" ? INSTALL_TOKEN : grant.token;
      const env = { OPENRIG_URL: "http://bridge.test", OPENRIG_ACTIVITY_HOOK_TOKEN: token,
        OPENRIG_SESSION_NAME: SEAT, OPENRIG_NODE_ID: f.seat.id, OPENRIG_OCCUPANT_GENERATION: generation };
      const calls: Array<{ route: string; response: Record<string, unknown> }> = [];
      const fetchImpl = async (url: string, init: RequestInit) => {
        const response = await f.app.request(new URL(url).pathname, init);
        calls.push({ route: new URL(url).pathname.split("/").at(-1)!, response: await response.clone().json() });
        return response;
      };
      const queue = () => f.bridge.deposit({ nodeId: f.seat.id, session: SEAT, occupant: generation, pane: "%1" },
        SEAT, "From: peer@team\n---\ncontinue the successor's work\n---", { actorSession: "peer@team" }, ["successor-message"]);
      let output = "";
      const out = { write: (text: string, done?: (error?: Error | null) => void) => { output += text; done?.(); } };
      const deps = { env, fetchImpl, now: () => f.clock.now };
      return { f, generation, grant, token, calls, queue, out, deps, output: () => output };
    }
    it(credential + ": same pending boundary waiter retries after commit and delivers the real message once", async () => {
      const p = pending(); let sleeps = 0;
      const code = await hookScript.waiter({ hookEvent: "Stop", out: p.out, deps: { ...p.deps, sleep: async (ms: number) => {
        p.f.clock.now += ms; expect(++sleeps).toBe(1);
        expect(p.f.bridge.preference(p.f.seat.id)?.armedGeneration).toBeNull();
        p.f.replace(p.generation); p.queue();
      } } });
      expect(code).toBe(2); expect(sleeps).toBe(1);
      expect(p.calls[0]!.response).toMatchObject({ ok: false, retryAfterMs: 1000 });
      expect(p.calls.filter(c => c.route === "arm")).toHaveLength(2);
      expect(p.output().match(/continue the successor's work/g)).toHaveLength(1);
      expect(p.f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get("successor-message"))
        .toEqual({ delivery_state: "delivered" });
    });
    it(credential + ": delayed SessionStart waits on an uncertain first turn until the real Stop waiter delivers", async () => {
      const p = pending(); let sleeps = 0; let stopCode: number | undefined;
      const code = await hookScript.waiter({ hookEvent: "SessionStart", out: p.out, deps: { ...p.deps, sleep: async (ms: number) => {
        p.f.clock.now += ms;
        if (++sleeps === 1) { p.f.replace(p.generation); p.queue(); return; }
        expect(sleeps).toBe(2);
        expect(p.f.bridge.status(p.f.seat.id, p.generation)).toMatchObject({ turn: { state: "unknown" } });
        expect(p.f.bridge.queued(p.f.seat.id).map(r => r.outboxId)).toEqual(["successor-message"]);
        stopCode = await hookScript.waiter({ hookEvent: "Stop", out: p.out, deps: { ...p.deps,
          sleep: async () => { throw new Error("Stop should deliver immediately"); } } });
      } } });
      expect(code).toBe(0); expect(stopCode).toBe(2);
      expect(p.output().match(/continue the successor's work/g)).toHaveLength(1);
      expect(p.calls.some(c => c.route === "poll" && c.response.action === "superseded")).toBe(true);
    });
    it(credential + ": an accepted newer prompt stays running when the pending SessionStart retries", async () => {
      const p = pending(); let sleeps = 0;
      await hookScript.waiter({ hookEvent: "SessionStart", out: p.out, deps: { ...p.deps, sleep: async (ms: number) => {
        p.f.clock.now += ms;
        if (++sleeps === 1) {
          p.f.replace(p.generation);
          expect(await p.f.post("turn", p.token, { sessionName: SEAT, generation: p.generation })).toMatchObject({ status: 200 });
          p.queue(); return;
        }
        expect(sleeps).toBe(2);
        expect(p.f.bridge.status(p.f.seat.id, p.generation)).toMatchObject({ turn: { state: "user" } });
        expect(p.f.bridge.queued(p.f.seat.id)).toHaveLength(1);
        await p.f.post("arm", p.token, { sessionName: SEAT, generation: p.generation, hookEvent: "Stop" });
      } } });
      expect(sleeps).toBe(2); expect(p.output()).toBe("");
    });
    it(credential + ": a newer Stop arm wins over the pending SessionStart retry", async () => {
      const p = pending(); let newerArm: unknown; let sleeps = 0;
      const code = await hookScript.waiter({ hookEvent: "SessionStart", out: p.out, deps: { ...p.deps, sleep: async (ms: number) => {
        p.f.clock.now += ms; expect(++sleeps).toBe(1); p.f.replace(p.generation); p.queue();
        newerArm = (await p.f.post("arm", p.token, { sessionName: SEAT, generation: p.generation, hookEvent: "Stop" })).body.armId;
      } } });
      expect(code).toBe(0); expect(sleeps).toBe(1);
      expect(p.calls.at(-1)!.response).toMatchObject({ stop: true });
      expect(p.f.bridge.queued(p.f.seat.id)).toHaveLength(1);
      expect(await p.f.post("poll", p.token, { sessionName: SEAT, generation: p.generation, armId: newerArm }))
        .toMatchObject({ body: { action: "deliver" } });
      expect(p.output()).toBe("");
    });
    it.each(["failed", "abandoned"])(credential + ": %s launch without a commit exhausts only the bounded retry", async () => {
      const p = pending(); let sleeps = 0;
      const code = await hookScript.waiter({ hookEvent: "SessionStart", out: p.out, deps: { ...p.deps, sleep: async (ms: number) => {
        p.f.clock.now += ms; expect(++sleeps).toBeLessThanOrEqual(120);
        // Both failure paths leave the reservation unregistered; this control deliberately never commits.
      } } });
      expect(code).toBe(0); expect(sleeps).toBe(120);
      expect(p.f.bridge.preference(p.f.seat.id)?.armedGeneration).toBeNull();
      expect(p.calls.every(c => c.route === "arm")).toBe(true); expect(p.output()).toBe("");
    });
    it(credential + ": both early hooks keep the later Stop boundary after commit", async () => {
      const p = pending();
      const post = (hookEvent: string, generationPending = false) => p.f.post("arm", p.token,
        { sessionName: SEAT, generation: p.generation, hookEvent, generationPending, armId: "pending-" + hookEvent });
      expect(await post("SessionStart")).toMatchObject({ status: 409, body: { retryAfterMs: 1000 } });
      // A fast first turn can also end before the handover commits.
      expect(await post("Stop")).toMatchObject({ status: 409, body: { retryAfterMs: 1000 } });
      p.f.replace(p.generation);
      expect(await post("SessionStart", true)).toMatchObject({ status: 200, body: { stop: true } });
      const stopped = await post("Stop", true);
      expect(stopped).toMatchObject({ status: 200, body: { armId: expect.any(String) } });
      expect(stopped.body.stop).not.toBe(true);
      p.queue();
      expect(await p.f.post("poll", p.token, { sessionName: SEAT, generation: p.generation, armId: stopped.body.armId }))
        .toMatchObject({ status: 200, body: { action: "deliver" } });
    });
    it(credential + ": Stop retry first still wins, and pending retries do not reorder first observations", async () => {
      const p = pending();
      const post = (hookEvent: string, generationPending = false) => p.f.post("arm", p.token,
        { sessionName: SEAT, generation: p.generation, hookEvent, generationPending, armId: "pending-" + hookEvent });
      expect((await post("SessionStart")).status).toBe(409);
      expect((await post("Stop")).status).toBe(409);
      // An older waiter's retry while still pending must not become the newest event.
      expect((await post("SessionStart", true)).status).toBe(409);
      p.f.replace(p.generation);
      const stopped = await post("Stop", true);
      expect(stopped.body).toMatchObject({ armId: "pending-Stop" });
      expect((await post("SessionStart", true)).body).toMatchObject({ stop: true });
      p.queue();
      expect(await p.f.post("poll", p.token, { sessionName: SEAT, generation: p.generation, armId: stopped.body.armId }))
        .toMatchObject({ body: { action: "deliver" } });
    });
    it(credential + ": a later pending prompt supersedes both boundaries until its real Stop", async () => {
      const p = pending();
      const post = (hookEvent: string, generationPending = false) => p.f.post("arm", p.token,
        { sessionName: SEAT, generation: p.generation, hookEvent, generationPending, armId: "pending-" + hookEvent });
      await post("SessionStart"); await post("Stop");
      expect(await p.f.post("turn", p.token, { sessionName: SEAT, generation: p.generation }))
        .toMatchObject({ status: 409 });
      p.f.replace(p.generation);
      expect((await post("SessionStart", true)).body).toMatchObject({ stop: true });
      expect((await post("Stop", true)).body).toMatchObject({ stop: true });
      expect(p.f.bridge.preference(p.f.seat.id)?.armedGeneration).toBeNull();
      expect(p.f.bridge.status(p.f.seat.id, p.generation)).toMatchObject({ turn: { state: "unknown" } });
      p.queue();
      const currentStop = await p.f.post("arm", p.token, { sessionName: SEAT, generation: p.generation,
        hookEvent: "Stop", armId: "current-Stop" });
      expect(currentStop.body).toMatchObject({ armId: "current-Stop" });
      expect(await p.f.post("poll", p.token, { sessionName: SEAT, generation: p.generation, armId: currentStop.body.armId }))
        .toMatchObject({ body: { action: "deliver" } });
    });
    it(credential + ": losing pending order on daemon restart stays unknown until a fresh boundary", async () => {
      const p = pending();
      const post = (hookEvent: string, generationPending = false) => p.f.post("arm", p.token,
        { sessionName: SEAT, generation: p.generation, hookEvent, generationPending, armId: "pending-" + hookEvent });
      await post("SessionStart"); await post("Stop");
      await p.f.post("turn", p.token, { sessionName: SEAT, generation: p.generation });
      const restarted = p.f.restartBridge(); p.f.replace(p.generation);
      const uncertain = await post("Stop", true);
      expect(uncertain.body).toMatchObject({ armId: "pending-Stop" });
      expect(restarted.status(p.f.seat.id, p.generation)).toMatchObject({ turn: { state: "unknown" } });
      p.queue();
      expect(await p.f.post("poll", p.token, { sessionName: SEAT, generation: p.generation, armId: uncertain.body.armId }))
        .toMatchObject({ body: { action: "wait" } });
      const current = await p.f.post("arm", p.token, { sessionName: SEAT, generation: p.generation, hookEvent: "Stop", armId: "current-Stop" });
      expect(await p.f.post("poll", p.token, { sessionName: SEAT, generation: p.generation, armId: current.body.armId }))
        .toMatchObject({ body: { action: "deliver" } });
    });
    it(credential + ": a registered same-generation SessionStart still replaces its prior waiter", async () => {
      const p = pending(); p.f.replace(p.generation);
      const prior = await p.f.post("arm", p.token, { sessionName: SEAT, generation: p.generation, hookEvent: "Stop", armId: "prior-Stop" });
      const resumed = await p.f.post("arm", p.token, { sessionName: SEAT, generation: p.generation, hookEvent: "SessionStart", armId: "resumed-Start" });
      expect(resumed.body).toMatchObject({ armId: "resumed-Start" });
      expect(await p.f.post("poll", p.token, { sessionName: SEAT, generation: p.generation, armId: prior.body.armId }))
        .toMatchObject({ body: { action: "superseded" } });
    });
    it(credential + ": pending metadata does not make a cold predecessor bridge live", async () => {
      const p = pending();
      await p.f.post("arm", INSTALL_TOKEN, armBody(p.f));
      const cold = p.f.restartBridge();
      const current = p.f.generation(p.f.seat.id);
      const before = cold.status(p.f.seat.id, current);
      expect(cold.live(p.f.seat.id)).toBe(false);
      expect(await p.f.post("arm", p.token, { sessionName: SEAT, generation: p.generation,
        hookEvent: "SessionStart", armId: "pending-Start" })).toMatchObject({ status: 409 });
      expect(cold.status(p.f.seat.id, current)).toEqual(before);
      expect(cold.live(p.f.seat.id)).toBe(false);
    });
    it(credential + ": a registered replaced generation is terminal without retry", async () => {
      const p = pending(); p.f.replace(p.generation); p.f.replace();
      expect(await hookScript.waiter({ hookEvent: "SessionStart", out: p.out, deps: { ...p.deps,
        sleep: async () => { throw new Error("stale waiter retried"); } } })).toBe(0);
      expect(p.calls).toHaveLength(1); expect(p.f.bridge.preference(p.f.seat.id)?.armedGeneration).toBeNull();
    });
    if (credential === "activity grant") it("a grant revoked while pending never arms", async () => {
      const p = pending(); let sleeps = 0;
      expect(await hookScript.waiter({ hookEvent: "Stop", out: p.out, deps: { ...p.deps, sleep: async (ms: number) => {
        p.f.clock.now += ms; expect(++sleeps).toBe(1);
        p.f.grants.revoke({ grantId: p.grant.grantId }, "handover failed"); p.f.replace(p.generation);
      } } })).toBe(0);
      expect(sleeps).toBe(1); expect(p.calls.at(-1)!.response).toMatchObject({ code: "activity_grant_revoked" });
      expect(p.f.bridge.preference(p.f.seat.id)?.armedGeneration).toBeNull();
    });
  }
  it("a precommit turn leaves the predecessor untouched; an unreadable ledger is not stale", async () => {
    const f = fixture(); f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    await f.post("arm", INSTALL_TOKEN, armBody(f)); await f.post("turn", INSTALL_TOKEN, armBody(f));
    const before = f.bridge.status(f.seat.id, f.generation(f.seat.id)), generation = f.sessions.reserveOccupantGeneration()!;
    expect(await f.post("turn", INSTALL_TOKEN, { sessionName: SEAT, generation }))
      .toMatchObject({ status: 409, body: { code: "hook_bridge_generation_pending" } });
    expect(f.bridge.status(f.seat.id, f.generation(f.seat.id))).toEqual(before);
    const spy = vi.spyOn(f.sessions, "isOccupantGenerationRegistered").mockImplementation(() => { throw new Error("unreadable ledger"); });
    try {
      expect(await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation, hookEvent: "SessionStart" }))
        .toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
    } finally { spy.mockRestore(); }
  });
});

// An opted-in seat whose native process is registered again by a no-launch adoption (reconcile, bind, self-attach) keeps
// its bridge: the waiter still carries the generation it launched with, which the adopt continued. A launch after it (a real
// replacement) still stops the waiter.
describe("a waiter continued by adoption", () => {
  const queueFor = (f: ReturnType<typeof fixture>, id: string) => f.bridge.deposit({ nodeId: f.seat.id, session: SEAT, occupant: f.generation(f.seat.id), pane: "%1" },
    SEAT, `body ${id}`, { actorSession: "peer@team" }, [id]);

  it("arms and is delivered to once after an adopt, with the generation it launched with", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const launched = f.generation(f.seat.id);
    f.sessions.mintOccupantTenure(f.seat.id, "adopt");
    expect(f.generation(f.seat.id)).not.toBe(launched);
    queueFor(f, "m1");
    const armed = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    expect(armed).toMatchObject({ status: 200 });
    const polled = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    expect(polled).toMatchObject({ status: 200, body: { action: "deliver" } });
    expect((polled.body.messages as Array<{ outboxId: string }>).map((m) => m.outboxId)).toEqual(["m1"]);
    // An unacknowledged batch is handed out again as the same batch (the existing retry); once acked, it isn't returned.
    const retry = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    expect(retry.body).toMatchObject({ action: "deliver", batchId: polled.body.batchId });
    const acked = await f.post("ack", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, armId: armed.body.armId, batchId: polled.body.batchId });
    expect(acked.body).toMatchObject({ ok: true, outboxIds: ["m1"] });
    const rearmed = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    const after = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: rearmed.body.armId });
    expect((after.body.messages as Array<{ outboxId: string }> | undefined ?? []).map((m) => m.outboxId)).not.toContain("m1");
  });

  // An adopt while the bridge already holds the occupant's arm, claim or lease.
  const holdSeatLease = (f: ReturnType<typeof fixture>) => {
    let release!: () => void;
    const held = f.guard.exclusive(f.seat.id, () => new Promise<void>((r) => { release = r; }));
    return { release: async () => { release(); await held; } };
  };
  const target = (f: ReturnType<typeof fixture>) => ({ nodeId: f.seat.id, session: SEAT, occupant: f.generation(f.seat.id), pane: "%1" });

  it("an arm from before an adopt still routes the seat's next send to the bridge; a launch after it doesn't", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const launched = f.generation(f.seat.id);
    await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    f.sessions.mintOccupantTenure(f.seat.id, "adopt");
    expect(f.bridge.routes(target(f))).toBe(true);
    f.replace();
    expect(f.bridge.routes(target(f))).toBe(false);
  });

  it("a batch claimed before an adopt is acked after it: its messages are handed to the hook, not left uncertain", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const launched = f.generation(f.seat.id);
    queueFor(f, "m1");
    const armed = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    const polled = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    expect(polled.body).toMatchObject({ action: "deliver" });
    f.sessions.mintOccupantTenure(f.seat.id, "adopt");
    const acked = await f.post("ack", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, armId: armed.body.armId, batchId: polled.body.batchId });
    expect(acked.body).toMatchObject({ ok: true, outboxIds: ["m1"] });
  });

  // A relation the ledger can't read is unknown, not a replacement. Only the relation lookup fails here;
  // the seat and its current generation still read.
  const unreadRelation = (f: ReturnType<typeof fixture>) => {
    const real = f.sessions.isSameOccupantByAdoption.bind(f.sessions);
    let failing = true;
    vi.spyOn(f.sessions, "isSameOccupantByAdoption").mockImplementation((nodeId: string, a: string, b: string) => {
      if (failing) throw new Error("ledger read failed");
      return real(nodeId, a, b);
    });
    return { restore: () => { failing = false; } };
  };

  it("a poll whose occupant relation can't be read after an adopt during its lease wait keeps polling, then delivers once", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const launched = f.generation(f.seat.id);
    queueFor(f, "m1");
    const armed = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    const lease = holdSeatLease(f);
    const polling = f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    await new Promise((r) => setTimeout(r, 30));
    f.sessions.mintOccupantTenure(f.seat.id, "adopt");
    const relation = unreadRelation(f);
    await lease.release();
    const answer = await polling;
    expect(answer).toMatchObject({ status: 503, body: { code: "generation_resolver_error", retryAfterMs: 1000 } });
    expect(answer.body).not.toHaveProperty("stop");
    relation.restore();
    const again = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    expect(again.body).toMatchObject({ action: "deliver", messages: [expect.objectContaining({ outboxId: "m1" })] });
  });

  it("an armed seat whose occupant relation can't be read keeps its sends on the bridge, not typed for that alone", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const launched = f.generation(f.seat.id);
    await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    f.sessions.mintOccupantTenure(f.seat.id, "adopt");
    unreadRelation(f);
    expect(f.bridge.routes(target(f))).toBe(true);
    queueFor(f, "m1");
    expect(f.bridge.dueForFallback().flatMap((due) => due.outboxIds)).not.toContain("m1");
  });

  it("an ack whose batch's occupant relation can't be read records nothing and asks again; it records the batch once it reads", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const launched = f.generation(f.seat.id);
    queueFor(f, "m1");
    const armed = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    const polled = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    f.sessions.mintOccupantTenure(f.seat.id, "adopt");
    const relation = unreadRelation(f);
    const ack = { sessionName: SEAT, generation: launched, armId: armed.body.armId, batchId: polled.body.batchId };
    // The route rewrites the waiter's generation to the current one only when the relation reads; unread, it answers 503.
    const unread = await f.post("ack", INSTALL_TOKEN, ack);
    expect(unread).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
    expect(f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = 'm1'").get()).toEqual({ delivery_state: "sending" });
    relation.restore();
    expect((await f.post("ack", INSTALL_TOKEN, ack)).body).toMatchObject({ ok: true, outboxIds: ["m1"] });
  });

  // A claimed batch is handed out again whole or not at all, and an ack reads each row's relation once.
  it("a lost poll's mixed-generation batch waits intact while unread, then goes again whole and is acked whole", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const launched = f.generation(f.seat.id);
    const armed = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    queueFor(f, "m1");
    f.sessions.mintOccupantTenure(f.seat.id, "adopt");
    queueFor(f, "m2");
    const first = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    expect((first.body.messages as Array<{ outboxId: string }>).map((m) => m.outboxId)).toEqual(["m1", "m2"]);
    // The answer is lost; the retry comes while the relation can't be read: no subset, no newer claim.
    const relation = unreadRelation(f);
    const retry = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    expect(retry.body).toEqual({ ok: true, action: "wait" });
    relation.restore();
    const whole = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    expect(whole.body).toMatchObject({ action: "deliver", batchId: first.body.batchId });
    expect((whole.body.messages as Array<{ outboxId: string }>).map((m) => m.outboxId)).toEqual(["m1", "m2"]);
    const acked = await f.post("ack", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, armId: armed.body.armId, batchId: first.body.batchId });
    expect(acked.body).toMatchObject({ ok: true, outboxIds: ["m1", "m2"] });
  });

  it("an ack reads each row's relation once: a read that would fail the second time doesn't make a partial ack", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const launched = f.generation(f.seat.id);
    const armed = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    queueFor(f, "m1");
    f.sessions.mintOccupantTenure(f.seat.id, "adopt");
    queueFor(f, "m2");
    const polled = await f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
    const real = f.sessions.isSameOccupantByAdoption.bind(f.sessions);
    let reads = 0;
    vi.spyOn(f.sessions, "isSameOccupantByAdoption").mockImplementation((nodeId: string, a: string, b: string) => {
      if (++reads > 1) throw new Error("ledger read failed");
      return real(nodeId, a, b);
    });
    const acked = await f.post("ack", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, armId: armed.body.armId, batchId: polled.body.batchId });
    expect(acked.body).toMatchObject({ ok: true, outboxIds: ["m1", "m2"] });
  });

  it("a poll that waited for the seat's lease while an adopt happened still delivers; a launch meanwhile stops it", async () => {
    for (const change of ["adopt", "launch"] as const) {
      const f = fixture();
      f.bridge.setPreference(f.seat.id, true, "human@team", "on");
      const launched = f.generation(f.seat.id);
      queueFor(f, "m1");
      const armed = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
      const lease = holdSeatLease(f);
      const polling = f.post("poll", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop", armId: armed.body.armId });
      await new Promise((r) => setTimeout(r, 30));
      if (change === "adopt") f.sessions.mintOccupantTenure(f.seat.id, "adopt"); else f.replace();
      await lease.release();
      const answer = await polling;
      if (change === "adopt") expect(answer, change).toMatchObject({ status: 200, body: { action: "deliver" } });
      else expect(answer, change).toMatchObject({ status: 409, body: { code: "hook_bridge_stale_occupant", stop: true } });
    }
  });

  it("still stops a waiter whose occupant was replaced by a launch after the adopt", async () => {
    const f = fixture();
    f.bridge.setPreference(f.seat.id, true, "human@team", "on");
    const launched = f.generation(f.seat.id);
    f.sessions.mintOccupantTenure(f.seat.id, "adopt");
    f.replace();
    const answer = await f.post("arm", INSTALL_TOKEN, { sessionName: SEAT, generation: launched, hookEvent: "Stop" });
    expect(answer).toMatchObject({ status: 409, body: { code: "hook_bridge_stale_occupant", stop: true } });
  });
});
