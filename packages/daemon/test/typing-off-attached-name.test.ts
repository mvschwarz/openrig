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
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { seatNamesFor } from "../src/domain/hosts/typing-off.js";
import { seatRoutes } from "../src/routes/seat.js";
import { providerRoutes } from "../src/routes/provider.js";
import { transportRoutes } from "../src/routes/transport.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("typing_off and a seat's attached tmux name (real seat status and binding resolution)", () => {
  let db: ReturnType<typeof createDb>, rigs: RigRepository;
  let target: Hono, relay: Hono;
  let sent: Array<{ session: unknown }>;
  let typingOff: string[];
  let attach: SelfAttachService;
  // What that machine's routes are given beyond its seats: only the collision cases below add its delivery guard, native
  // transport and runtime-switch dependencies.
  let extra: Record<string, unknown>;
  const context = (tmuxSession: string) => ({ attachmentType: "tmux" as const, tmuxSession, tmuxWindow: "@1", tmuxPane: "%1" });
  const registry = () => ({ ok: true as const, registry: { hosts: [{ id: "box", transport: "http" as const, url: "http://box.test:7433", typing_off: typingOff }], pullReceivers: [] } });
  const fetchImpl = (async (url: string, init: RequestInit) => target.fetch(new Request(url, init))) as unknown as typeof fetch;

  beforeEach(async () => {
    setSelfHostId("relay-self");
    db = createAllMigrationsTestDb();
    rigs = new RigRepository(db);
    const sessions = new SessionRegistry(db);
    const tmux = { hasSession: async () => true, probeSession: async () => ({ state: "present" }) } as unknown as TmuxAdapter;
    attach = new SelfAttachService({ db, rigRepo: rigs, podRepo: new PodRepository(db), sessionRegistry: sessions, eventBus: new EventBus(db), tmuxAdapter: tmux });
    const team = rigs.createRig("team");
    const lead = rigs.addNode(team.id, "lead.desk", { runtime: "terminal" });
    const worker = rigs.addNode(team.id, "worker.a", { runtime: "terminal" });
    // The tmux sessions keep their own names. "elsewhere" and "nowhere" are no rig here, so the member@rig parse can't place them.
    // (A suffix like "@external" is a virtual domain, which the parse already sends to an every-rig search.)
    expect(await attach.attachToNode({ rigId: team.id, logicalId: lead.logicalId, context: context("desk@elsewhere") })).toMatchObject({ ok: true });
    expect(await attach.attachToNode({ rigId: team.id, logicalId: worker.logicalId, context: context("worker@nowhere") })).toMatchObject({ ok: true });

    sent = [];
    extra = {};
    target = new Hono();
    target.use("*", async (c, next) => {
      c.set("rigRepo" as never, rigs as never);
      for (const [key, value] of Object.entries(extra)) c.set(key as never, value as never);
      await next();
    });
    target.route("/api/seat", seatRoutes);
    target.route("/api/provider", providerRoutes());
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
    const res = await relay.request("/api/transport/send", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "sender-a@team" },
      body: JSON.stringify({ session, text: "private words", host: "box" }) });
    return { status: res.status, data: await res.json() as Record<string, unknown> };
  };

  it("seat status finds a seat by its attached tmux name whose '@' part isn't its rig, as delivery does", () => {
    const status = new SeatStatusService({ rigRepo: rigs }).getStatus("desk@elsewhere");
    expect(status).toMatchObject({ ok: true, status: { rig_name: "team", logical_id: "lead.desk", current_occupant: "desk@elsewhere" } });
    // Its address still finds the same seat.
    expect(new SeatStatusService({ rigRepo: rigs }).getStatus("lead-desk@team")).toMatchObject({ ok: true, status: { logical_id: "lead.desk" } });
  });

  it("a seat listed by its address gets no relayed send under its attached tmux name", async () => {
    typingOff = ["lead-desk@team"];
    expect(await send("desk@elsewhere")).toMatchObject({ status: 403, data: { error: "protected_target", sent: false } });
    expect(sent).toEqual([]);
    // The terminal relay's lookup, through the same route.
    expect(await seatNamesFor("box", "desk@elsewhere", { loadRegistry: registry, fetchImpl })).toContain("lead-desk@team");
  });

  it("a seat listed by its attached tmux name gets no relayed send under its address", async () => {
    typingOff = ["desk@elsewhere"];
    expect(await send("lead-desk@team")).toMatchObject({ status: 403, data: { error: "protected_target", sent: false } });
    expect(sent).toEqual([]);
    expect(await seatNamesFor("box", "lead-desk@team", { loadRegistry: registry, fetchImpl })).toContain("desk@elsewhere");
  });

  it("an unlisted seat with an attached tmux name, and a name that machine doesn't know, still get the send", async () => {
    typingOff = ["lead-desk@team"];
    expect(await send("worker@nowhere")).toMatchObject({ status: 200 });
    expect(await send("nobody@elsewhere")).toMatchObject({ status: 200 });
    expect(sent).toEqual([{ session: "worker@nowhere" }, { session: "nobody@elsewhere" }]);
  });

  // That machine's transport delivers member@rig@<its id>, and member@rig@<its id>@<network> for a network it's on, to member@rig
  // (require-sender-identity.ts localSeatAddress). Its seat status reads them the same way, so this relay's choice follows the
  // seat in those forms. Its id here differs from this relay's label for it ("box"), as an entry that never learned it has.
  describe("an address at that machine's own location", () => {
    beforeEach(() => {
      setSelfHostId("box-self");
      const node = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'lead.desk'").get() as { id: string }).id;
      const at = new Date().toISOString();
      db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, state, created_at, updated_at, network_id)
        VALUES ('netb-box', ?, 'lead-desk@team', 'https://hub.example/mcp', 'lead-desk@team@box-self', 'active', ?, ?, 'net-1')`).run(node, at, at);
      typingOff = ["lead-desk@team"];
    });

    it("a listed seat gets no relayed send at that location, with or without a network that machine is on, as by its address", async () => {
      // Red before: both located forms were forwarded and delivered (200), since seat status found no seat under them.
      for (const session of ["lead-desk@team", "lead-desk@team@box-self", "lead-desk@team@box-self@net-1"]) {
        expect(await send(session)).toMatchObject({ status: 403, data: { error: "protected_target", session, sent: false } });
      }
      expect(sent).toEqual([]);
      // The terminal relay's lookup, through the same route.
      expect(await seatNamesFor("box", "lead-desk@team@box-self@net-1", { loadRegistry: registry, fetchImpl })).toContain("lead-desk@team");
    });

    it("another location, a network that machine isn't on, and an unlisted seat at its location are forwarded as typed, as before", async () => {
      const asTyped = ["lead-desk@team@box-other", "lead-desk@team@box-self@net-other", "lead-desk@team@box-other@net-1", "worker-a@team@box-self"];
      for (const session of asTyped) expect(await send(session)).toMatchObject({ status: 200 });
      expect(sent).toEqual(asTyped.map((session) => ({ session })));
      expect(await seatNamesFor("box", "lead-desk@team@box-self@net-other", { loadRegistry: registry, fetchImpl })).toEqual([]);
    });

    // That machine's seat verbs, as the cases below serve them: its own delivery guard over its real binding resolution, the
    // runtime switch's dependencies and the queue a move of a seat's work reads. Only the native wake's delivery is recorded. The
    // seats named run a runtime the switch serves, so its dry run answers with the seat it planned for.
    let wakes: string[];
    const serveSeatVerbs = (...logicalIds: string[]) => {
      for (const id of logicalIds) db.prepare("UPDATE nodes SET runtime = 'codex' WHERE logical_id = ?").run(id);
      const guard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      const eventBus = new EventBus(db);
      wakes = [];
      extra = { sessionRegistry: new SessionRegistry(db), eventBus, discoveryRepo: new DiscoveryRepository(db),
        queueRepo: new QueueRepository(db, eventBus, { validateRig: () => true }),
        tmuxAdapter: { deliveryGuard: guard },
        sessionTransport: { deliveryGuard: guard, sendNativeWake: async (session: string) => { wakes.push(session); return { ok: true }; } } };
    };
    // A seat's session detached with its binding kept, as the session registry records a session it can no longer find.
    const detach = (logicalId: string) => {
      const session = db.prepare("SELECT s.id FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.logical_id = ? ORDER BY s.id DESC LIMIT 1")
        .get(logicalId) as { id: string };
      new SessionRegistry(db).markDetached(session.id);
    };
    const read = async (path: string) => {
      const res = await target.request(path);
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    const statusOf = async (seat: string) => await (await target.request(`/api/seat/status/${encodeURIComponent(seat)}`)).json() as Record<string, unknown>;
    const post = async (path: string, body: unknown) => {
      const res = await target.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };

    // The two-seat collision. Another seat's attached tmux session keeps a legal name that is this seat's address at that machine's
    // location. Send reads that name as this seat; so do its seat status (what `rig seat status` and the ask and provider preflights
    // read), the native command `rig ask` sends next, the other seat verbs, the runtime switch and a relay's typing_off check. The
    // other seat keeps its own address. Red before: status named this seat while the command and the switch reached the other one.
    describe("when another seat's attached tmux session keeps that name", () => {
      const COLLIDING = "lead-desk@team@box-self";
      beforeEach(async () => {
        const other = rigs.createRig("other");
        const assist = rigs.addNode(other.id, "assist.worker", { runtime: "terminal" });
        expect(await attach.attachToNode({ rigId: other.id, logicalId: assist.logicalId, context: context(COLLIDING) })).toMatchObject({ ok: true });
        serveSeatVerbs("lead.desk", "assist.worker");
      });

      it("seat status, the native command, a seat preference, the runtime switch, the lifecycle verbs and a move of its work all name the seat whose address it is", async () => {
        expect(await statusOf(COLLIDING)).toMatchObject({ rig_name: "team", logical_id: "lead.desk", current_occupant: "desk@elsewhere" });
        expect((await post(`/api/seat/command/${encodeURIComponent(COLLIDING)}`, { type: "wake", requestId: "wake-1", question: "where are you?" })).status).toBe(202);
        expect(wakes).toEqual(["desk@elsewhere"]);
        expect(await (await target.request(`/api/seat/wake-window/${encodeURIComponent(COLLIDING)}`)).json()).toMatchObject({ ok: true, session: "desk@elsewhere" });
        // `rig seat set-runtime` and the account-home preflight's dry run, then the switch `rig provider switch` requests.
        const planned = { ok: true, dryRun: true, changed: false, seat: { ref: "lead-desk@team", session: "desk@elsewhere" } };
        expect((await post(`/api/seat/set-runtime/${encodeURIComponent(COLLIDING)}`, { runtime: "codex", reason: "check the plan", dryRun: true })).body)
          .toMatchObject(planned);
        expect((await post("/api/provider/switch", { seat: COLLIDING, clearAccountHome: true, reason: "check the plan", dryRun: true })).body)
          .toMatchObject(planned);
        // The runtime home (a lifecycle read `rig ask` makes when a wake fails), and `rig seat move-work`'s dry run.
        expect(await read(`/api/seat/runtime-home/${encodeURIComponent(COLLIDING)}`)).toMatchObject({ status: 200, body: { ok: true, seat: { logicalId: "lead.desk" } } });
        expect(await post("/api/seat/move-work", { source: COLLIDING, destination: "worker-a@team", dryRun: true, operator: "operator@team" }))
          .toMatchObject({ status: 200, body: { ok: true, dryRun: true, source: { session: "desk@elsewhere" }, destination: { session: "worker@nowhere" } } });
      });

      it("with the other seat's session detached and its binding kept, that name is still this seat's", async () => {
        detach("assist.worker");
        expect(await statusOf(COLLIDING)).toMatchObject({ rig_name: "team", logical_id: "lead.desk" });
        expect(await read(`/api/seat/wake-window/${encodeURIComponent(COLLIDING)}`)).toMatchObject({ status: 200, body: { ok: true, session: "desk@elsewhere" } });
      });

      it("the other seat is reached by its own address, by every one of them", async () => {
        expect(await statusOf("assist-worker@other")).toMatchObject({ rig_name: "other", logical_id: "assist.worker", current_occupant: COLLIDING });
        expect((await post("/api/seat/command/assist-worker%40other", { type: "wake", requestId: "wake-2", question: "where are you?" })).status).toBe(202);
        expect(wakes).toEqual([COLLIDING]);
        expect((await post("/api/seat/set-runtime/assist-worker%40other", { runtime: "codex", reason: "check the plan", dryRun: true })).body)
          .toMatchObject({ ok: true, seat: { ref: "assist-worker@other", session: COLLIDING } });
      });

      // The relay asks that machine's seat status which seat a name reaches, for a send and for a seat command's wake alike; the
      // command route above reaches the seat that status names.
      it("a relay's typing_off choice follows the seat that name reaches: listed, it isn't sent; with only the other seat listed, it is", async () => {
        expect(await send(COLLIDING)).toMatchObject({ status: 403, data: { error: "protected_target", session: COLLIDING, sent: false } });
        const names = await seatNamesFor("box", COLLIDING, { loadRegistry: registry, fetchImpl });
        expect(names).toContain("lead-desk@team");
        expect(names).not.toContain("assist-worker@other");
        typingOff = ["assist-worker@other"];
        expect(await send(COLLIDING)).toMatchObject({ status: 200 });
        expect(await send("assist-worker@other")).toMatchObject({ status: 403, data: { error: "protected_target", sent: false } });
        expect(sent).toEqual([{ session: COLLIDING }]);
      });
    });

    // A seat whose own attached tmux session keeps its address at that machine's location. The routes read that name as seat
    // status does, so they're handed the seat's address, and each must still reach the seat by it.
    describe("for a seat whose own attached tmux name is its address at that machine's location", () => {
      const OWN = "lead-desk@team2@box-self";
      let team2: { id: string };
      let deskId: string;
      beforeEach(async () => {
        team2 = rigs.createRig("team2");
        const desk = rigs.addNode(team2.id, "lead.desk", { runtime: "claude-code" });
        deskId = desk.id;
        expect(await attach.attachToNode({ rigId: team2.id, logicalId: desk.logicalId, context: context(OWN) })).toMatchObject({ ok: true });
        serveSeatVerbs();
      });

      // The provider precheck and switch are handed its address, and the Claude lookup behind both reads that address by seat
      // status's match and the seat's latest session. Red before: the lookup found a launched seat only by an exact session
      // name, found none under the address, and the precheck and switch took the Codex-only path for this Claude seat.
      it("the provider precheck and switch reach it as a Claude seat by that name, and by its address", async () => {
        const seen: Array<{ seat: string; claude: unknown }> = [];
        const record = (input: { seat: string }, claude: { seat(seat: string): unknown }) => { seen.push({ seat: input.seat, claude: claude.seat(input.seat) }); };
        extra.providerService = {
          precheck: async (input: { seat: string }, _restart: unknown, claude: { seat(seat: string): unknown }) => { record(input, claude); return { safe: true, reasons: [] }; },
          switchAccount: async (input: { seat: string }, _restart: unknown, claude: { seat(seat: string): unknown }) => { record(input, claude); return { outcome: "failed_safely", reasons: ["recorded"] }; },
        };
        expect((await read(`/api/provider/precheck?seat=${encodeURIComponent(OWN)}&toAccount=work`)).status).toBe(200);
        expect((await post("/api/provider/switch", { seat: OWN, toAccount: "work", forceUnsafe: false })).status).toBe(200);
        expect((await read("/api/provider/precheck?seat=lead-desk%40team2&toAccount=work")).status).toBe(200);
        const claudeSeat = expect.objectContaining({ nodeId: deskId, rigId: team2.id, rigName: "team2", logicalId: "lead.desk", pane: "%1" });
        expect(seen).toEqual([{ seat: "lead-desk@team2", claude: claudeSeat }, { seat: "lead-desk@team2", claude: claudeSeat }, { seat: "lead-desk@team2", claude: claudeSeat }]);
        expect(seen.every(({ claude }) => !(claude as { pristine?: true }).pristine)).toBe(true);
      });

      // A seat whose earlier session under its address has ended, and which runs now under its own tmux name at that location.
      // The Claude lookup reads the seat's latest session. Red before: the address matched the earlier session's exact name,
      // and the lookup read that ended session as the seat's, so the running seat read as not running.
      it("the Claude lookup reads the seat's current session, not an earlier one under its address", async () => {
        const team3 = rigs.createRig("team3");
        const desk = rigs.addNode(team3.id, "lead.desk", { runtime: "claude-code" });
        const sessions = new SessionRegistry(db);
        sessions.updateStatus(sessions.registerSession(desk.id, "lead-desk@team3").id, "exited");
        const LOCATED = "lead-desk@team3@box-self";
        expect(await attach.attachToNode({ rigId: team3.id, logicalId: desk.logicalId, context: context(LOCATED) })).toMatchObject({ ok: true });
        const seen: Array<{ seat: string; claude: unknown }> = [];
        extra.providerService = {
          precheck: async (input: { seat: string }, _restart: unknown, claude: { seat(seat: string): unknown }) => {
            seen.push({ seat: input.seat, claude: claude.seat(input.seat) }); return { safe: true, reasons: [] };
          },
        };
        expect((await read(`/api/provider/precheck?seat=${encodeURIComponent(LOCATED)}&toAccount=work`)).status).toBe(200);
        expect((await read("/api/provider/precheck?seat=lead-desk%40team3&toAccount=work")).status).toBe(200);
        const current = { seat: "lead-desk@team3", claude: expect.objectContaining({ nodeId: desk.id, rigName: "team3", logicalId: "lead.desk", running: true, pane: "%1" }) };
        expect(seen).toEqual([current, current]);
      });

      // The rig was replaced: its archived generation's seat had a session under this address, and the active seat runs now
      // under its own tmux name at that location, with no session under the address. The Claude lookup finds the active seat
      // by seat status's match, and the archived session doesn't shadow it (the archived one is the same seat's history).
      // Red with either side's lookup alone: the exact name read the archived seat, or a launched seat status found read as
      // none; and red when the archived session is read before a launched seat that status finds.
      it("the Claude lookup isn't shadowed by an archived generation's session under its address", async () => {
        const sessions = new SessionRegistry(db);
        const old = rigs.createRig("team4");
        const oldDesk = rigs.addNode(old.id, "lead.desk", { runtime: "claude-code" });
        sessions.updateStatus(sessions.registerSession(oldDesk.id, "lead-desk@team4").id, "exited");
        expect(rigs.archiveRig(old.id)).toBe(true);
        const team4 = rigs.createRig("team4");
        const desk = rigs.addNode(team4.id, "lead.desk", { runtime: "claude-code" });
        const LOCATED = "lead-desk@team4@box-self";
        expect(await attach.attachToNode({ rigId: team4.id, logicalId: desk.logicalId, context: context(LOCATED) })).toMatchObject({ ok: true });
        const seen: Array<{ seat: string; claude: unknown }> = [];
        const record = (input: { seat: string }, claude: { seat(seat: string): unknown }) => { seen.push({ seat: input.seat, claude: claude.seat(input.seat) }); };
        extra.providerService = {
          precheck: async (input: { seat: string }, _restart: unknown, claude: { seat(seat: string): unknown }) => { record(input, claude); return { safe: true, reasons: [] }; },
          switchAccount: async (input: { seat: string }, _restart: unknown, claude: { seat(seat: string): unknown }) => { record(input, claude); return { outcome: "failed_safely", reasons: ["recorded"] }; },
        };
        expect((await read(`/api/provider/precheck?seat=${encodeURIComponent(LOCATED)}&toAccount=work`)).status).toBe(200);
        expect((await post("/api/provider/switch", { seat: LOCATED, toAccount: "work", forceUnsafe: false })).status).toBe(200);
        expect((await read("/api/provider/precheck?seat=lead-desk%40team4&toAccount=work")).status).toBe(200);
        const current = { seat: "lead-desk@team4", claude: { nodeId: desk.id, rigId: team4.id, rigName: "team4", logicalId: "lead.desk", running: true, pane: "%1" } };
        expect(seen).toEqual([current, current, current]);
      });

      // A finished move keeps the names it was given. Its retry with the same move id names them the same way, so once the rig
      // is archived, and the address names no seat, the retry still gets the move's recorded result. Red before: the move kept
      // the address the name was read as, the retry was read as the name itself, and it answered seat_not_found.
      it("a finished move of its work is answered from its record when retried after the seat is gone", async () => {
        const move = { source: OWN, destination: "worker-a@team", moveId: "move-own-1", operator: "operator@team" };
        expect(await post("/api/seat/move-work", move)).toMatchObject({ status: 200, body: { ok: true, dryRun: false, retry: false, moveId: "move-own-1",
          source: { session: OWN }, destination: { session: "worker@nowhere" } } });
        expect(rigs.archiveRig(team2.id)).toBe(true);
        expect(await statusOf("lead-desk@team2")).toMatchObject({ code: "seat_not_found" });
        expect(await post("/api/seat/move-work", move)).toMatchObject({ status: 200, body: { ok: true, dryRun: false, retry: true, moveId: "move-own-1",
          source: { session: OWN } } });
      });
    });

    // The lone seat: its own attached tmux name ends in that machine's id, and the shorter name names no seat there. That name is
    // still this seat's for its status, the native command, the runtime switch and the lifecycle verbs, as the command and the
    // switch read it before, and a relay's typing_off check follows it. (Send, capture and transcript read only the shorter name,
    // as before.) Red before: status said not found while the command and the switch reached the seat, and then the lifecycle
    // verbs said not found while status and the command reached it.
    describe("for a seat whose own attached tmux name ends in that machine's id, when no seat has the shorter name", () => {
      const LONE = "kiosk@lab@box-self";
      beforeEach(async () => {
        const crew = rigs.createRig("crew");
        const solo = rigs.addNode(crew.id, "solo.agent", { runtime: "terminal" });
        expect(await attach.attachToNode({ rigId: crew.id, logicalId: solo.logicalId, context: context(LONE) })).toMatchObject({ ok: true });
        serveSeatVerbs("solo.agent");
      });

      it("seat status, the native command, the runtime switch and the lifecycle verbs all reach it by that name", async () => {
        expect(await statusOf(LONE)).toMatchObject({ rig_name: "crew", logical_id: "solo.agent", current_occupant: LONE });
        expect((await post(`/api/seat/command/${encodeURIComponent(LONE)}`, { type: "wake", requestId: "wake-3", question: "where are you?" })).status).toBe(202);
        expect(wakes).toEqual([LONE]);
        expect((await post(`/api/seat/set-runtime/${encodeURIComponent(LONE)}`, { runtime: "codex", reason: "check the plan", dryRun: true })).body)
          .toMatchObject({ ok: true, dryRun: true, changed: false, seat: { ref: "solo-agent@crew", session: LONE } });
        // The runtime home `rig ask` reads when a wake fails: a lifecycle read, whose lookup effort, stop, restart and the other
        // lifecycle verbs share.
        expect(await read(`/api/seat/runtime-home/${encodeURIComponent(LONE)}`))
          .toMatchObject({ status: 200, body: { ok: true, seat: { rigName: "crew", logicalId: "solo.agent" }, variable: "CODEX_HOME" } });
        // A relay's typing_off lookup for that name finds the seat, so a list naming it by its address applies.
        expect(await seatNamesFor("box", LONE, { loadRegistry: registry, fetchImpl })).toContain("solo-agent@crew");
      });

      // A session detached with its binding kept: the delivery guard finds the seat by that kept tmux name, so a seat preference
      // and the held-message history it reads still reach the seat by that name, as before, and by its address. Red before: the
      // name was shortened to one that names no seat, and the guard answered guard_target_unknown.
      it("once its session is detached and its binding kept, the reads the delivery guard serves still reach it by that name", async () => {
        expect(await post(`/api/seat/wake-window/${encodeURIComponent(LONE)}`, { seconds: 15, reason: "quiet hours" }))
          .toMatchObject({ status: 200, body: { ok: true, session: LONE, windowSeconds: 15 } });
        detach("solo.agent");
        for (const name of [LONE, "solo-agent@crew"]) {
          expect(await read(`/api/seat/wake-window/${encodeURIComponent(name)}`)).toMatchObject({ status: 200, body: { ok: true, session: LONE, windowSeconds: 15 } });
          expect(await read(`/api/seat/held-messages/${encodeURIComponent(name)}`)).toMatchObject({ status: 200, body: { items: [] } });
        }
      });
    });
  });
});
