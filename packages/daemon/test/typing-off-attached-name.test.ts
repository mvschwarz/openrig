// #4692 r2: typing_off follows the seat whichever current name a sender uses, through the real resolver. That machine here is a
// real database with a real self-attached seat whose tmux session keeps a name whose "@" part names no rig, served by the real
// seat status route; this daemon's real transport routes relay to it. Only that machine's send route is a recorder.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SelfAttachService } from "../src/domain/self-attach-service.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { seatNamesFor } from "../src/domain/hosts/typing-off.js";
import { seatRoutes } from "../src/routes/seat.js";
import { transportRoutes } from "../src/routes/transport.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("typing_off and a seat's attached tmux name (real seat status and binding resolution)", () => {
  let db: ReturnType<typeof createDb>, rigs: RigRepository;
  let target: Hono, relay: Hono;
  let sent: Array<{ session: unknown }>;
  let typingOff: string[];
  const registry = () => ({ ok: true as const, registry: { hosts: [{ id: "box", transport: "http" as const, url: "http://box.test:7433", typing_off: typingOff }], pullReceivers: [] } });
  const fetchImpl = (async (url: string, init: RequestInit) => target.fetch(new Request(url, init))) as unknown as typeof fetch;

  beforeEach(async () => {
    setSelfHostId("relay-self");
    db = createAllMigrationsTestDb();
    rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const tmux = { hasSession: async () => true, probeSession: async () => ({ state: "present" }) } as unknown as TmuxAdapter;
    const attach = new SelfAttachService({ db, rigRepo: rigs, podRepo: new PodRepository(db), sessionRegistry: sessions, eventBus: new EventBus(db), tmuxAdapter: tmux });
    const ops = rigs.createRig("ops");
    const founder = rigs.addNode(ops.id, "founder.desk", { runtime: "terminal" });
    const dev = rigs.addNode(ops.id, "dev.impl", { runtime: "terminal" });
    const context = (tmuxSession: string) => ({ attachmentType: "tmux" as const, tmuxSession, tmuxWindow: "@1", tmuxPane: "%1" });
    // The tmux sessions keep their own names. "elsewhere" and "nowhere" are no rig here, so the member@rig parse can't place them.
    // (A suffix like "@external" is a virtual domain, which the parse already sends to an every-rig search.)
    expect(await attach.attachToNode({ rigId: ops.id, logicalId: founder.logicalId, context: context("desk@elsewhere") })).toMatchObject({ ok: true });
    expect(await attach.attachToNode({ rigId: ops.id, logicalId: dev.logicalId, context: context("dev@nowhere") })).toMatchObject({ ok: true });

    sent = [];
    target = new Hono();
    target.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
    target.route("/api/seat", seatRoutes);
    target.post("/api/transport/send", async (c) => { sent.push({ session: (await c.req.json()).session }); return c.json({ ok: true, sent: true }); });

    relay = new Hono();
    relay.use("*", async (c, next) => {
      c.set("sessionTransport" as never, { resolveSessions: vi.fn(), send: vi.fn(), capture: vi.fn() } as never);
      c.set("hostRegistryLoader" as never, registry as never);
      c.set("remoteFetchImpl" as never, fetchImpl as never);
      await next();
    });
    relay.route("/api/transport", transportRoutes());
  });
  afterEach(() => { db.close(); setSelfHostId(null); });

  const send = async (session: string) => {
    const res = await relay.request("/api/transport/send", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead-a@lab" },
      body: JSON.stringify({ session, text: "private words", host: "box" }) });
    return { status: res.status, data: await res.json() as Record<string, unknown> };
  };

  it("seat status finds a seat by its attached tmux name whose '@' part isn't its rig, as delivery does", () => {
    const status = new SeatStatusService({ rigRepo: rigs }).getStatus("desk@elsewhere");
    expect(status).toMatchObject({ ok: true, status: { rig_name: "ops", logical_id: "founder.desk", current_occupant: "desk@elsewhere" } });
    // Its address still finds the same seat.
    expect(new SeatStatusService({ rigRepo: rigs }).getStatus("founder-desk@ops")).toMatchObject({ ok: true, status: { logical_id: "founder.desk" } });
  });

  it("a seat listed by its address gets no relayed send under its attached tmux name", async () => {
    typingOff = ["founder-desk@ops"];
    expect(await send("desk@elsewhere")).toMatchObject({ status: 403, data: { error: "protected_target", sent: false } });
    expect(sent).toEqual([]);
    // The terminal relay's lookup, through the same route.
    expect(await seatNamesFor("box", "desk@elsewhere", { loadRegistry: registry, fetchImpl })).toContain("founder-desk@ops");
  });

  it("a seat listed by its attached tmux name gets no relayed send under its address", async () => {
    typingOff = ["desk@elsewhere"];
    expect(await send("founder-desk@ops")).toMatchObject({ status: 403, data: { error: "protected_target", sent: false } });
    expect(sent).toEqual([]);
    expect(await seatNamesFor("box", "founder-desk@ops", { loadRegistry: registry, fetchImpl })).toContain("desk@elsewhere");
  });

  it("an unlisted seat with an attached tmux name, and a name that machine doesn't know, still get the send", async () => {
    typingOff = ["founder-desk@ops"];
    expect(await send("dev@nowhere")).toMatchObject({ status: 200 });
    expect(await send("nobody@elsewhere")).toMatchObject({ status: 200 });
    expect(sent).toEqual([{ session: "dev@nowhere" }, { session: "nobody@elsewhere" }]);
  });
});
