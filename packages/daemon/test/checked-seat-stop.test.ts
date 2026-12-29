import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { seatRoutes } from "../src/routes/seat.js";

describe("seat-stop.v1 checked stop", () => {
  let db: Database.Database;
  let repo: RigRepository;
  let registry: SessionRegistry;
  let bus: EventBus;
  let adapter: TmuxAdapter;
  let service: SeatLifecycleService;
  let commands: string[];
  let onProbe: (() => void) | undefined;
  let onPanes: (() => void) | undefined;
  let onDetach: (() => void) | undefined;
  let onKill: (() => void) | undefined;
  let killError: Error | undefined;
  let named: string | undefined;
  // A stop's effect, held inside tmux to the session id and server it read.
  const held = (inner: string) => "tmux if-shell -F -t '$7' '#{&&:#{==:#{session_id},$7},#{&&:#{==:#{pid},4242},#{==:#{start_time},1700000000}}}' "
    + `'${inner.replace(/'/g, "'\"'\"'")}' 'display-message -p openrig-stop-target-changed'`;

  beforeEach(() => {
    db = createFullTestDb();
    db.exec(outboxEntriesSchema.sql);
    db.exec(seatDeliveryGuardSchema.sql);
    repo = new RigRepository(db);
    registry = new SessionRegistry(db);
    bus = new EventBus(db);
    commands = [];
    named = undefined;
    onProbe = onPanes = onDetach = onKill = undefined;
    killError = undefined;
    adapter = new TmuxAdapter(async command => {
      commands.push(command);
      if (command.includes("has-session")) { onProbe?.(); return ""; }
      if (command.includes("list-panes")) { onPanes?.(); named = /=([^:']+):/.exec(command)?.[1] ?? named; return "%1|0|/project|120|40|1"; }
      // The named session carries its own seat's OpenRig marker.
      if (command.startsWith("tmux show-environment")) {
        const bound = db.prepare("SELECT node_id FROM bindings WHERE tmux_session = ?").get(named) as { node_id: string } | undefined;
        return `OPENRIG_NODE_ID=${bound?.node_id ?? ""}`;
      }
      if (command.startsWith("tmux display-message")) return "$7|4242|1700000000";
      if (command.includes("detach-client")) { onDetach?.(); return ""; }
      if (command.includes("kill-session")) { onKill?.(); if (killError) throw killError; return ""; }
      throw new Error(`unexpected tmux command: ${command}`);
    });
    adapter.deliveryGuard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
    service = new SeatLifecycleService({ db, rigRepo: repo, sessionRegistry: registry, eventBus: bus, tmuxAdapter: adapter });
  });
  afterEach(() => db.close());

  function seat(logicalId: string, opts?: { keepAlive?: boolean }) {
    const rig = repo.findRigsByName("checked")[0] ?? repo.createRig("checked");
    const node = repo.addNode(rig.id, logicalId, { runtime: "claude-code", cwd: "/project", ...(opts?.keepAlive ? { keepAlive: true } : {}) });
    const name = `${logicalId.replaceAll(".", "-")}@checked`;
    const session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: name, tmuxPane: "%1" });
    return { node, session, name };
  }
  function expected(name: string) {
    const result = service.stopPrecondition(name);
    expect(result).toMatchObject({ contract: "seat-stop.v1" });
    if (!("contract" in result)) throw new Error(result.message);
    return result.expected;
  }
  function status(id: string) {
    return (db.prepare("SELECT status FROM sessions WHERE id=?").get(id) as { status: string }).status;
  }
  const stop = (name: string, precondition: unknown) => service.stopSeat({ seatRef: name, reason: "operator requested pause", expected: precondition });

  it("returns a narrow review tuple and refuses malformed expected without effects", async () => {
    const a = seat("dev.a");
    expect(expected(a.name)).toEqual({ nodeId: a.node.id, sessionId: a.session.id });
    for (const malformed of [null, {}, { nodeId: a.node.id }, { nodeId: "", sessionId: a.session.id },
      { nodeId: a.node.id, sessionId: 42 }, { nodeId: a.node.id, sessionId: a.session.id, extra: true }]) {
      expect(await stop(a.name, malformed)).toMatchObject({ ok: false, code: "invalid_stop_precondition" });
    }
    expect(commands).toEqual([]);
    const empty = repo.addNode(a.node.rigId, "dev.empty", { runtime: "claude-code" });
    expect(expected("dev.empty")).toEqual({ nodeId: empty.id, sessionId: null });
    // A seat never started has no occupant to end: the checked stop records the stop and kills nothing.
    expect(await stop("dev.empty", { nodeId: empty.id, sessionId: null })).toMatchObject({ ok: true, beforeFirstStart: true, sessionId: null });
    expect(commands.filter((command) => command.includes("kill"))).toEqual([]);
  });

  it("leaves a seat that gained a session since a null review alone, recording no stop", async () => {
    const a = seat("dev.a");
    const empty = repo.addNode(a.node.rigId, "dev.empty", { runtime: "claude-code" });
    const review = expected("dev.empty");
    expect(review).toEqual({ nodeId: empty.id, sessionId: null });
    // Someone starts the seat between the review and the stop.
    const started = registry.registerSession(empty.id, "dev-empty@checked");
    registry.updateStatus(started.id, "running");
    expect(await stop("dev.empty", review)).toMatchObject({ ok: false, code: "selection_changed" });
    expect(status(started.id)).toBe("running");
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_stops_before_start").get()).toEqual({ n: 0 });
    expect(commands.filter((command) => command.includes("kill"))).toEqual([]);
  });

  it("exposes the GET contract and strict POST validation over HTTP", async () => {
    const a = seat("dev.a");
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("rigRepo" as never, repo as never); c.set("sessionRegistry" as never, registry as never);
      c.set("eventBus" as never, bus as never); c.set("tmuxAdapter" as never, adapter as never);
      await next();
    });
    app.route("/api/seat", seatRoutes);
    const path = `/api/seat/stop/${encodeURIComponent(a.name)}`;
    const precondition = await app.request(`/api/seat/stop-precondition/${encodeURIComponent(a.name)}`);
    expect(precondition.status).toBe(200);
    expect(await precondition.json()).toEqual({ contract: "seat-stop.v1", expected: expected(a.name) });
    const malformed = await app.request(path, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "pause", expected: { nodeId: a.node.id } }) });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ ok: false, code: "invalid_stop_precondition" });
    expect(commands).toEqual([]);
    const accepted = await app.request(path, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "pause", expected: expected(a.name) }) });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ ok: true, sessionId: a.session.id });
  });

  it.each(["running", "detached"])("refuses a checked stop when the seat's last session name has passed to a %s seat", async (held) => {
    const a = seat("dev.a");
    registry.markIntentionallyStopped(a.session.id);
    registry.clearBinding(a.node.id);
    const b = seat("dev.b");
    db.prepare("UPDATE sessions SET session_name = ? WHERE id = ?").run(a.name, b.session.id);
    registry.updateBinding(b.node.id, { tmuxSession: a.name });
    registry.updateStatus(b.session.id, held);
    expect(await stop("dev.a", expected("dev.a"))).toMatchObject({ ok: false, code: "session_not_live" });
    expect(commands.filter((command) => command.includes("kill-session"))).toEqual([]);
    expect(status(b.session.id)).toBe(held);
  });

  it("refuses checked stop when the delivery guard is unavailable", async () => {
    const a = seat("dev.a"); const selected = expected(a.name);
    adapter.deliveryGuard = undefined;
    expect(await stop(a.name, selected)).toMatchObject({ ok: false, code: "guard_unavailable" });
    expect(commands).toEqual([]);
  });

  it("keeps claimed-session and typing protection on the checked path", async () => {
    const a = seat("dev.a");
    db.prepare("UPDATE sessions SET origin='claimed' WHERE id=?").run(a.session.id);
    expect(await stop(a.name, expected(a.name))).toMatchObject({ ok: false, code: "claimed_session" });
    db.prepare("UPDATE sessions SET origin='managed' WHERE id=?").run(a.session.id);
    await adapter.deliveryGuard!.set(a.node.id, { mode: "hold" }, "operator", "protect current draft");
    expect(await stop(a.name, expected(a.name))).toMatchObject({ ok: false, code: "typing_guard_enabled" });
    expect(commands).toEqual([]);
  });

  it("stops exactly the reviewed live session and keeps the sibling", async () => {
    const a = seat("dev.a"); const b = seat("dev.b");
    const result = await stop(a.name, expected(a.name));
    expect(result).toMatchObject({ ok: true, sessionName: a.name, sessionId: a.session.id });
    expect(commands.filter(command => command.includes("detach-client") || command.includes("kill-session"))).toEqual([
      held("detach-client -s '$7'"), held("kill-session -t '$7'"),
    ]);
    expect(status(a.session.id)).toBe("exited");
    expect(registry.getBindingForNode(a.node.id)).toBeNull();
    expect(status(b.session.id)).toBe("running");
    expect(registry.getBindingForNode(b.node.id)).not.toBeNull();
  });

  it("refuses a changed latest session before effects, including an asynchronous liveness change", async () => {
    const a = seat("dev.a"); const old = expected(a.name);
    const replacement = registry.registerSession(a.node.id, a.name);
    registry.updateStatus(replacement.id, "running");
    expect(await stop(a.name, old)).toMatchObject({ ok: false, code: "selection_changed" });
    expect(commands).toEqual([]);
    const current = expected(a.name);
    onProbe = () => { onProbe = undefined; registry.registerSession(a.node.id, a.name); };
    expect(await stop(a.name, current)).toMatchObject({ ok: false, code: "selection_changed" });
    expect(commands.some(command => command.includes("detach-client"))).toBe(false);
  });

  it("refuses a changed binding with the same public tuple before detach", async () => {
    const a = seat("dev.a"); const selected = expected(a.name);
    onPanes = () => { onPanes = undefined; registry.updateBinding(a.node.id, { attachmentType: "tmux", tmuxSession: a.name, tmuxPane: "%2" }); };
    expect(await stop(a.name, selected)).toMatchObject({ ok: false, code: "selection_changed" });
    expect(commands.some(command => command.includes("detach-client"))).toBe(false);
    expect(registry.getBindingForNode(a.node.id)?.tmuxPane).toBe("%2");
  });

  it("refuses a changed occupant with the same public tuple before detach", async () => {
    const a = seat("dev.a"); const selected = expected(a.name);
    let occupant = "generation-one";
    adapter.deliveryGuard = new SeatDeliveryGuard(db, name => {
      const target = resolveGuardTarget(db, name);
      return target && { ...target, occupant };
    });
    onPanes = () => { occupant = "generation-two"; };
    expect(await stop(a.name, selected)).toMatchObject({ ok: false, code: "selection_changed", partialEffect: false });
    expect(commands.some(command => command.includes("detach-client"))).toBe(false);
  });

  it("reports a changed selection after detach as partial and leaves the successor intact", async () => {
    const a = seat("dev.a"); const selected = expected(a.name);
    onDetach = () => { const next = registry.registerSession(a.node.id, a.name); registry.updateStatus(next.id, "running"); };
    expect(await stop(a.name, selected)).toMatchObject({ ok: false, code: "selection_changed", partialEffect: true, stopPhase: "detached" });
    expect(commands.some(command => command.includes("kill-session"))).toBe(false);
    expect(registry.getBindingForNode(a.node.id)).not.toBeNull();
  });

  it("reports a changed selection after kill without clearing the successor binding", async () => {
    const a = seat("dev.a"); const selected = expected(a.name);
    onKill = () => { const next = registry.registerSession(a.node.id, a.name); registry.updateStatus(next.id, "running");
      registry.updateBinding(a.node.id, { attachmentType: "tmux", tmuxSession: a.name, tmuxPane: "%2" }); };
    expect(await stop(a.name, selected)).toMatchObject({ ok: false, code: "selection_changed", partialEffect: true });
    expect(registry.getBindingForNode(a.node.id)?.tmuxPane).toBe("%2");
    expect(status(a.session.id)).toBe("running");
  });

  it("protects a changed binding after kill even when node and latest session IDs match", async () => {
    const a = seat("dev.a"); const selected = expected(a.name);
    onKill = () => registry.updateBinding(a.node.id, { attachmentType: "tmux", tmuxSession: a.name, tmuxPane: "%2" });
    expect(await stop(a.name, selected)).toMatchObject({ ok: false, code: "selection_changed", partialEffect: true });
    expect(registry.getBindingForNode(a.node.id)?.tmuxPane).toBe("%2");
    expect(status(a.session.id)).toBe("running");
  });

  // A seat that ran isn't a seat that never started, whatever its sessions read now: its ready was overwritten (the
  // reaper's attention mark after an uncertain stop) and every session superseded. Launches rolled back before they were
  // ready still leave a seat never started.
  it("keeps today's refusal for a seat that ran, though its readiness was overwritten and its sessions superseded", async () => {
    const ran = seat("dev.ran");
    registry.updateStartupStatus(ran.session.id, "ready", new Date().toISOString());
    registry.updateStartupStatus(ran.session.id, "attention_required");
    registry.markSuperseded(ran.session.id);
    const rolledBack = seat("dev.rolled");
    registry.updateStatus(rolledBack.session.id, "superseded");
    onProbe = () => { throw new Error("can't find session: gone"); };
    expect(await stop(ran.name, expected(ran.name))).toMatchObject({ ok: false, code: "session_not_live" });
    expect(await stop(rolledBack.name, expected(rolledBack.name))).toMatchObject({ ok: true, beforeFirstStart: true });
    expect(db.prepare("SELECT node_id FROM seat_stops_before_start").all()).toEqual([{ node_id: rolledBack.node.id }]);
    expect(commands.some(command => command.includes("kill-session"))).toBe(false);
  });

  // A handed-over or runtime-switched successor is registered ready and claimed, then marked launched, with no completion
  // time (seat-handover-service, seat-runtime-switch-service). A seat whose first ready was such a successor has started.
  it("keeps today's refusal for a seat whose first ready came from a handed-over or runtime-switched successor", async () => {
    for (const logicalId of ["dev.handover", "dev.switched"]) {
      const rig = repo.findRigsByName("checked")[0] ?? repo.createRig("checked");
      const node = repo.addNode(rig.id, logicalId, { runtime: "claude-code", cwd: "/project" });
      const name = `${logicalId.replaceAll(".", "-")}@checked`;
      registry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: name, tmuxPane: "%1" });
      const successor = registry.registerClaimedSession(node.id, name, "handover");
      db.prepare("UPDATE sessions SET origin = 'launched' WHERE id = ?").run(successor.id);
      registry.updateStartupStatus(successor.id, "attention_required");
      registry.markSuperseded(successor.id);
      registry.updateStatus(registry.registerSession(node.id, name).id, "superseded");
      onProbe = () => { throw new Error("can't find session: gone"); };
      expect(await stop(name, expected(name)), logicalId).toMatchObject({ ok: false, code: "session_not_live" });
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_stops_before_start").get()).toEqual({ n: 0 });
    expect(commands.some(command => command.includes("kill-session"))).toBe(false);
  });

  // #2940: `rig seat stop` means stay down; a keep_alive seat that is already gone is held down on the checked path too.
  it("holds down a keep_alive seat whose session is already gone; a seat without keep_alive is still refused", async () => {
    const kept = seat("dev.kept", { keepAlive: true }); const plain = seat("dev.plain");
    const flags = (id: string) => db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(id);
    registry.markDetached(kept.session.id); registry.markDetached(plain.session.id);
    onProbe = () => { throw new Error("can't find session: gone"); };
    expect(await stop(kept.name, expected(kept.name))).toMatchObject({ ok: true, alreadyDown: true, sessionId: kept.session.id });
    expect(flags(kept.session.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
    expect(registry.getBindingForNode(kept.node.id)).toBeNull();
    expect(await stop(plain.name, expected(plain.name))).toMatchObject({ ok: false, code: "session_not_live" });
    expect(flags(plain.session.id)).toEqual({ status: "detached", intentionally_stopped: 0 });
    expect(commands.some(command => command.includes("kill-session"))).toBe(false);
  });

  it("confirms a keep_alive seat's stop when its session is gone by the kill", async () => {
    const kept = seat("dev.kept", { keepAlive: true });
    killError = new Error(`can't find session: ${kept.name}`);
    expect(await stop(kept.name, expected(kept.name))).toMatchObject({ ok: true, sessionId: kept.session.id });
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(kept.session.id))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
    expect(registry.getBindingForNode(kept.node.id)).toBeNull();
  });

  it("reports kill and persistence failures as uncertain after external effects", async () => {
    const a = seat("dev.a");
    killError = new Error("socket lost after dispatch");
    expect(await stop(a.name, expected(a.name))).toMatchObject({ ok: false, code: "stop_uncertain", partialEffect: true, stopPhase: "kill_attempted" });
    expect(registry.getBindingForNode(a.node.id)).not.toBeNull();
    killError = new Error(`can't find session: ${a.name}`);
    expect(await stop(a.name, expected(a.name))).toMatchObject({ ok: false, code: "stop_uncertain", partialEffect: true });
    killError = undefined;
    vi.spyOn(bus, "persistWithinTransaction").mockImplementationOnce(() => { throw new Error("audit unavailable"); });
    expect(await stop(a.name, expected(a.name))).toMatchObject({ ok: false, code: "stop_uncertain", partialEffect: true });
    expect(status(a.session.id)).toBe("running");
    expect(registry.getBindingForNode(a.node.id)).not.toBeNull();
  });

  // A seat pool's drain passes its own condition as `recheck`. Read after the lease (a seat with no session) and after the
  // probe (a launch rolled back before ready), a condition that no longer holds records no stop; an unchanged one records
  // it, and a repeat keeps the first record.
  it("records a stop before a first start only while the caller's recheck still allows it", async () => {
    type Recheck = NonNullable<Parameters<SeatLifecycleService["stopSeat"]>[0]["recheck"]>;
    const a = seat("dev.a");
    repo.addNode(a.node.rigId, "dev.empty", { runtime: "claude-code" });
    const rolled = seat("dev.rolled");
    registry.updateStatus(rolled.session.id, "superseded");
    onProbe = () => { throw new Error("can't find session: gone"); };
    const withdrawn = { ok: false, code: "selection_changed", message: "fixture: the pool no longer drains this seat" } as const;
    const checked = (name: string, review: unknown, recheck: Recheck) =>
      service.stopSeat({ seatRef: name, reason: "operator requested pause", expected: review, recheck });
    const stops = () => db.prepare("SELECT node_id FROM seat_stops_before_start ORDER BY node_id").all();
    for (const name of ["dev.empty", rolled.name]) {
      let asked = 0;
      expect(await checked(name, expected(name), () => { asked++; return withdrawn; }), name).toEqual(withdrawn);
      expect(asked, name).toBe(1);
    }
    expect(stops()).toEqual([]);
    for (const name of ["dev.empty", rolled.name]) {
      expect(await checked(name, expected(name), () => null), name).toMatchObject({ ok: true, beforeFirstStart: true });
      expect(await checked(name, expected(name), () => null), name).toMatchObject({ ok: true, beforeFirstStart: true, alreadyRecorded: true });
    }
    expect(stops()).toHaveLength(2);
    expect(commands.some(command => command.includes("kill-session"))).toBe(false);
  });

  // A seat pool's own stop (startup.ts wires it so) records no stop before a first start: the pool's `drained` phase is
  // its own hold, and the record would keep the agent down after the pool brings it back. It's refused as before.
  it("records no stop before a first start for a caller that opts out, and refuses as before", async () => {
    const a = seat("dev.a");
    repo.addNode(a.node.rigId, "dev.empty", { runtime: "claude-code" });
    const rolled = seat("dev.rolled");
    registry.updateStatus(rolled.session.id, "superseded");
    onProbe = () => { throw new Error("can't find session: gone"); };
    const pool = (name: string, review?: unknown) => service.stopSeat({ seatRef: name, reason: "seat pool drain", operator: null,
      ...(review !== undefined ? { expected: review } : {}), retryable: true, recordBeforeFirstStart: false });
    expect(await pool(rolled.name, expected(rolled.name))).toMatchObject({ ok: false, code: "session_not_live" });
    expect(await pool("dev.empty", expected("dev.empty"))).toMatchObject({ ok: false, code: "no_session" });
    expect(await pool("dev.empty")).toMatchObject({ ok: false, code: "no_session" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_stops_before_start").get()).toEqual({ n: 0 });
    // The same seats, stopped by a person: recorded.
    expect(await stop(rolled.name, expected(rolled.name))).toMatchObject({ ok: true, beforeFirstStart: true });
    expect(await stop("dev.empty", expected("dev.empty"))).toMatchObject({ ok: true, beforeFirstStart: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_stops_before_start").get()).toEqual({ n: 2 });
    expect(commands.some(command => command.includes("kill-session"))).toBe(false);
  });
});
