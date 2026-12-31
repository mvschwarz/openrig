// #5140: seat commands accept the logical pod.member@rig form that `rig seat status` accepts, and act on the same node
// as the canonical pod-member@rig address. The delivery guard's own lookup, which send, wake and watchdog use, does not.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { HookBridge } from "../src/domain/hook-bridge.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { seatRoutes } from "../src/routes/seat.js";
import { hookBridgeRoutes } from "../src/routes/hook-bridge.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const LOGICAL = "operator.agent@kernel";
const CANONICAL = "operator-agent@kernel";

describe("#5140 seat commands by logical pod.member@rig", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let sessions: SessionRegistry;
  let app: Hono;

  function seat(rigName: string, logicalId: string, session: string) {
    const node = rigs.addNode(rigs.createRig(rigName).id, logicalId, { runtime: "claude-code" });
    sessions.updateStatus(sessions.registerSession(node.id, session).id, "running");
    sessions.updateBinding(node.id, { tmuxSession: session });
    return node.id;
  }

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    rigs = new RigRepository(db);
    sessions = new SessionRegistry(db);
    const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name), async () => {});
    const hookBridge = new HookBridge(db);
    app = new Hono();
    app.use(async (c, next) => {
      c.set("tmuxAdapter" as never, { deliveryGuard: guard } as never);
      c.set("rigRepo" as never, rigs as never);
      c.set("hookBridge" as never, hookBridge as never);
      await next();
    });
    app.route("/api/seat", seatRoutes);
    app.route("/api/hook-bridge", hookBridgeRoutes);
  });
  afterEach(() => db.close());

  const get = (path: string) => app.request(path);
  const post = (path: string, body: unknown) => app.request(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });

  it.each([["logical", LOGICAL], ["canonical", CANONICAL]])("the seat commands reach the seat by its %s form", async (_form, ref) => {
    const nodeId = seat("kernel", "operator.agent", CANONICAL);
    new OutboxHandler(db).retain({ outboxId: "held", senderSession: "sender@kernel", destinationSession: CANONICAL, body: "reviewed" },
      { nodeId, occupant: null, session: CANONICAL, pane: null }, false);

    const held = await get(`/api/seat/held-messages/${ref}`);
    expect(await held.json()).toMatchObject({ total: 1 });
    const guarded = await post(`/api/seat/set-typing-guard/${ref}`, { mode: "hold", reason: "typing" });
    expect(guarded.status).toBe(200);
    expect(await (await get(`/api/seat/status/${ref}`)).json()).toMatchObject({ typingGuard: { heldCount: 1 } });
    expect((await post(`/api/seat/wake-window/${ref}`, { seconds: 3 })).status).toBe(200);
    expect(await (await get(`/api/seat/wake-window/${ref}`)).json()).toMatchObject({ session: CANONICAL, windowSeconds: 3 });
    expect((await post(`/api/seat/retire-held-message/${ref}/held`, { reason: "read" })).status).toBe(200);
    expect(await (await get(`/api/hook-bridge/seat/${ref}`)).json()).toMatchObject({ ok: true, session: CANONICAL });
    expect(await (await post(`/api/hook-bridge/seat/${ref}`, { enabled: false, reason: "typed" })).json()).toMatchObject({ ok: true, session: CANONICAL });
    expect(await (await post(`/api/seat/set-input-route/${ref}`, { route: "typed", reason: "typed" })).json()).toMatchObject({ nodeId });
    // Past the seat lookup, the command read asks for its request ID.
    expect(await (await get(`/api/seat/command/${ref}`)).json()).toMatchObject({ error: "requestId required." });
  });

  it("leaves delivery's spelling unchanged", () => {
    const nodeId = seat("kernel", "operator.agent", CANONICAL);
    expect(resolveGuardTarget(db, CANONICAL)).toMatchObject({ nodeId });
    expect(resolveGuardTarget(db, LOGICAL)).toBeNull();
  });

  it("control: the rig must match, and two seats with the logical ID stay unresolved", async () => {
    seat("kernel", "operator.agent", CANONICAL);
    expect((await get("/api/seat/wake-window/operator.agent@other")).status).toBe(404);
    rigs.addNode(rigs.createRig("kernel").id, "operator.agent", { runtime: "claude-code" });
    expect((await get(`/api/seat/wake-window/${LOGICAL}`)).status).toBe(404);
  });

  it("control: a seat whose tmux session holds the exact logical spelling keeps it", async () => {
    seat("kernel", "operator.agent", CANONICAL);
    seat("elsewhere", "other.seat", LOGICAL);
    expect(await (await get(`/api/seat/wake-window/${LOGICAL}`)).json()).toMatchObject({ session: LOGICAL });
  });
});
