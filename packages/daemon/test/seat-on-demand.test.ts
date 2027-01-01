import { describe, expect, it } from "vitest";
import { fixture } from "./seat-reaper-fixture.js";
import { SeatReaperService } from "../src/domain/seat-reaper-service.js";
import { classifyColdStartStop } from "../src/domain/seat-cold-start.js";
import { onDemandInSpec, readStandbyStop } from "../src/domain/seat-standby.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { vi } from "vitest";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import type { RigSpec } from "../src/domain/types.js";

// On-demand seats, PR 1: an on_demand seat sleeps once its work is done (the reaper's own standby stop, `work_done`),
// and new work wakes it into the same conversation through the existing standby wake.

function onDemandFixture(opts: { onDemand?: boolean; optedIn?: boolean; inputReader?: boolean; runtime?: string } = {}) {
  const f = fixture();
  // A Claude seat by default: its input box is one the guard can read. (The shared fixture's seat is a Pi seat.)
  f.db.prepare("UPDATE nodes SET runtime = ? WHERE id = 'a'").run(opts.runtime ?? "claude-code");
  if (opts.optedIn !== true) f.settings.optInRigs = [];
  // The service reads its clock when it's built, so the clock this fixture moves is the one it's given.
  let at = 0;
  // The seat's input box, as the delivery guard reads it: empty unless a test says otherwise. Without a reader, unknown.
  const input = { empty: true };
  // (The shared fixture's guard now reads an empty box by default, so "without a reader" takes that read away.)
  const guard = opts.inputReader === false ? { ...f.deps.guard, inputPositivelyEmpty: undefined }
    : { ...f.deps.guard, inputPositivelyEmpty: async () => input.empty };
  const service = new SeatReaperService({ ...f.deps, guard, now: () => at, onDemand: () => opts.onDemand ?? true });
  const tick = async (seconds = 60) => { at += seconds * 1000; await service.tick(); };
  return { ...f, service, tick, input };
}
const row = (f: ReturnType<typeof fixture>, state: string, id = "q") => f.db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body)
  VALUES (?, '0', '0', 'lead@test', 'worker@test', ?, 'b')`).run(id, state);
// The fixture's stop result: a completed checked stop.
const stopped = { ok: true, stopPhase: "completed" } as never;

describe("an on_demand seat sleeps once its work is done", () => {
  it("sleeps after the quiet window, as the reaper's standby stop with reason work_done, though its rig isn't opted in to idle reaping", async () => {
    const f = onDemandFixture(); f.result(stopped);
    for (let i = 0; i < 4; i++) await f.tick();   // 4 minutes: past the 120 s quiet window, far short of the 60-minute idle threshold
    expect(f.stops).toEqual([{ seatRef: "worker@test", expected: { nodeId: "a", sessionId: "s" }, reason: "work_done", operator: "daemon:seat-reaper" }]);
    expect(f.events().filter(e => e.phase === "effect")).toEqual([expect.objectContaining({ reason: "work_done", onDemand: true, quietSeconds: 120 })]);
  });

  it("doesn't sleep before its quiet window has passed", async () => {
    const f = onDemandFixture(); f.result(stopped);
    await f.tick(); await f.tick(30);   // observed, then 30 s quiet
    expect(f.stops).toEqual([]);
  });

  it("a row blocked on a dependency doesn't keep it awake", async () => {
    const f = onDemandFixture(); f.result(stopped);
    row(f, "blocked");
    for (let i = 0; i < 4; i++) await f.tick();
    expect(f.stops).toHaveLength(1);
  });

  it.each(["pending", "in-progress"])("a row that's %s keeps it awake", async state => {
    const f = onDemandFixture(); f.result(stopped);
    row(f, state);
    for (let i = 0; i < 6; i++) await f.tick();
    expect(f.stops).toEqual([]);
  });

  it("a question at its prompt or background work keeps it awake", async () => {
    const f = onDemandFixture(); f.result(stopped);
    f.state.needsInput = { count: 1, reason: "permission_prompt" } as never;
    for (let i = 0; i < 4; i++) await f.tick();
    f.state.needsInput = { count: 0, reason: null } as never;
    f.state.backgroundWork = { kind: "shell" } as never;
    for (let i = 0; i < 4; i++) await f.tick();
    expect(f.stops).toEqual([]);
  });

  it("new activity restarts its quiet window", async () => {
    const f = onDemandFixture(); f.result(stopped);
    await f.tick(); await f.tick(90);
    f.state.seq = 2;   // a turn ran: the seat's activity moved
    await f.tick(60);
    expect(f.stops).toEqual([]);
    await f.tick(60); await f.tick(60);
    expect(f.stops).toHaveLength(1);
  });

  it("observe mode only records that it would sleep", async () => {
    const f = onDemandFixture(); f.result(stopped); f.settings.observe = true;
    for (let i = 0; i < 4; i++) await f.tick();
    expect(f.stops).toEqual([]);
    expect(f.events().some(e => e.decision === "would-reap-observe" && e.onDemand === true)).toBe(true);
  });

  it("sleeping after work doesn't count toward idle reaping's daily cap: 13 sleeps in a day leave the reaper running", async () => {
    const f = onDemandFixture(); f.result(stopped);
    for (let sleep = 1; sleep <= 13; sleep++) {
      for (let i = 0; i < 4 && f.stops.length < sleep; i++) await f.tick();
      f.state.seq += 1;   // woken, a turn ran, and it's idle again: a new quiet window
    }
    expect(f.stops).toHaveLength(13);
    expect(f.events().some(e => e.phase === "terminal")).toBe(false);
    expect(f.db.prepare("SELECT terminal_reason FROM seat_reaper_control WHERE singleton = 1").get()).toEqual({ terminal_reason: null });
  });

  it("a draft in its input box keeps it awake; it sleeps once the box is empty", async () => {
    const f = onDemandFixture(); f.result(stopped);
    f.input.empty = false;
    for (let i = 0; i < 4; i++) await f.tick();
    expect(f.stops).toEqual([]);
    expect(f.events().some(e => e.decision === "input-not-empty")).toBe(true);
    // Read before the capture: a draft costs no conversation capture.
    expect(f.events().some(e => e.phase === "capture")).toBe(false);
    // Once it's empty it sleeps on the next pass: the draft didn't restart its quiet window. (The stand-in stop leaves it
    // running, so it may sleep again within these passes.)
    f.input.empty = true;
    await f.tick();
    expect(f.stops).toHaveLength(1);
  });

  it("a Pi seat has no input-box condition yet: it sleeps after its work as today, draft or not", async () => {
    const f = onDemandFixture({ runtime: "pi" }); f.result(stopped);
    f.input.empty = false;
    for (let i = 0; i < 4; i++) await f.tick();
    expect(f.stops).toEqual([expect.objectContaining({ reason: "work_done" })]);
  });

  it("an input box that can't be read keeps it awake: unknown isn't empty", async () => {
    const f = onDemandFixture({ inputReader: false }); f.result(stopped);
    for (let i = 0; i < 6; i++) await f.tick();
    expect(f.stops).toEqual([]);
  });

  it("the workspace check isn't applied to on_demand seats: an unreadable workspace neither keeps one awake nor ends the reaper", async () => {
    const f = onDemandFixture({ optedIn: true }); f.result(stopped);
    f.workspace("defer-probe-failed");
    // Ten passes: well past the three failed passes that would end the reaper. The stand-in stop leaves the seat running,
    // so it sleeps once a quiet window.
    for (let i = 0; i < 10; i++) await f.tick();
    expect(f.stops.length).toBeGreaterThan(0);
    expect(f.stops.every(stop => (stop as { reason: string }).reason === "work_done")).toBe(true);
    expect(f.events().some(e => e.phase === "terminal")).toBe(false);
  });

  it("guard: idle reaping still defers to the workspace check", async () => {
    const f = onDemandFixture({ onDemand: false, optedIn: true }); f.result(stopped);
    f.workspace("dirty-workspace");
    for (let i = 0; i < 70; i++) await f.tick();
    expect(f.stops).toEqual([]);
  });

  it("work that arrives while the stop is under way is woken again once it's done, outside the seat's lease", async () => {
    const f = onDemandFixture(); f.result(stopped);
    const order: string[] = [];
    const lifecycle = f.deps.guard.lifecycle;
    const guard = { ...f.deps.guard, inputPositivelyEmpty: async () => true,
      lifecycle: async <T>(ids: string[], fn: () => Promise<T>) => { const out = await lifecycle(ids, fn); order.push("lease released"); return out; } };
    let at = 0;
    const rewakes: string[] = [];
    const service = new SeatReaperService({ ...f.deps, guard, now: () => at, onDemand: () => true,
      lifecycle: { ...f.deps.lifecycle, stopSeat: async (input: unknown) => {
        // A row filed while the stop runs (networkqa2's race: filed 2 s into a 7 s stop).
        row(f, "pending", "q-race"); order.push("stopped"); f.stops.push(input); return stopped; } },
      rewakeAfterStop: async session => { order.push("rewoken"); rewakes.push(session); } });
    for (let i = 0; i < 4; i++) { at += 60_000; await service.tick(); }
    expect(rewakes[0]).toBe("worker@test");
    // The first stop, then its lease released, then the wake: never the wake inside the lease.
    const first = order.indexOf("stopped");
    expect(order.slice(first, first + 3)).toEqual(["stopped", "lease released", "rewoken"]);
  });

  it.each([
    ["uncertain", async () => ({ ok: false, code: "stop_uncertain", message: "the stop couldn't be confirmed" })],
    ["thrown", async () => { throw new Error("the stop threw after it began"); }],
  ] as const)("work filed during a stop that ended %s is woken again too", async (_how, outcome) => {
    const f = onDemandFixture();
    let at = 0;
    const rewakes: string[] = [];
    const service = new SeatReaperService({ ...f.deps, guard: { ...f.deps.guard, inputPositivelyEmpty: async () => true }, now: () => at,
      onDemand: () => true,
      lifecycle: { ...f.deps.lifecycle, stopSeat: async () => { row(f, "pending", "q-during"); return await outcome() as never; } },
      rewakeAfterStop: async session => { rewakes.push(session); } });
    for (let i = 0; i < 4; i++) { at += 60_000; await service.tick(); }
    expect(rewakes).toEqual(["worker@test"]);
  });

  it("a draft started during the capture keeps it awake without starting its quiet window again", async () => {
    const f = onDemandFixture(); f.result(stopped);
    let at = 0;
    const input = { empty: true };
    let typed = false;
    const service = new SeatReaperService({ ...f.deps, guard: { ...f.deps.guard, inputPositivelyEmpty: async () => input.empty }, now: () => at,
      onDemand: () => true,
      // The person starts typing while the conversation is captured: the check just before the stop sees text.
      capture: async seat => { const out = await f.deps.capture(seat); if (!typed) { typed = true; input.empty = false; } return out; } });
    for (let i = 0; i < 4 && service.decisionFor("a")?.decision !== "input-not-empty"; i++) { at += 60_000; await service.tick(); }
    expect(f.stops).toEqual([]);
    expect(service.decisionFor("a")).toMatchObject({ decision: "input-not-empty" });
    // The box is empty again: it sleeps at the very next pass, as its window since the last turn has passed.
    input.empty = true;
    at += 60_000; await service.tick();
    expect(f.stops).toHaveLength(1);
  });

  it("a seat whose typing protection refuses the reaper's lease stays awake, and that isn't a failed pass", async () => {
    const f = onDemandFixture(); f.result(stopped);
    let at = 0;
    const service = new SeatReaperService({ ...f.deps, now: () => at, onDemand: () => true,
      guard: { lifecycle: async () => { throw Object.assign(new Error("Automatic input is paused for this seat."), { code: "typing_guard_enabled" }); },
        inputPositivelyEmpty: async () => true } });
    for (let i = 0; i < 8; i++) { at += 60_000; await service.tick(); }
    expect(f.stops).toEqual([]);
    expect(f.events().some(e => e.phase === "terminal")).toBe(false);
    expect(service.decisionFor("a")).toMatchObject({ decision: "guard-holds" });
  });

  it("a prompt submitted while the box is read is caught by the last activity check, which runs after it", async () => {
    const f = onDemandFixture(); f.result(stopped);
    let at = 0, reads = 0;
    const service = new SeatReaperService({ ...f.deps, now: () => at, onDemand: () => true,
      // The second read is the one just before the stop: the person presses Enter while it runs, so the box reads
      // empty, and the turn has started.
      guard: { ...f.deps.guard, inputPositivelyEmpty: async () => { if (++reads === 2) f.state.seq += 1; return true; } } });
    for (let i = 0; i < 4 && reads < 2; i++) { at += 60_000; await service.tick(); }
    expect(reads).toBe(2);
    expect(f.stops).toEqual([]);
  });

  it.each(["typing_guard_enabled", "draft_aware_lifecycle"])("a %s refusal of the reaper's lease, pass after pass, leaves the reaper running", async code => {
    const f = onDemandFixture(); f.result(stopped);
    let at = 0;
    const service = new SeatReaperService({ ...f.deps, now: () => at, onDemand: () => true,
      guard: { lifecycle: async () => { throw Object.assign(new Error("refused"), { code }); }, inputPositivelyEmpty: async () => true } });
    for (let i = 0; i < 6; i++) { at += 60_000; await service.tick(); }
    expect(f.events().some(e => e.phase === "terminal")).toBe(false);
    expect(f.db.prepare("SELECT terminal_reason FROM seat_reaper_control WHERE singleton = 1").get()).toEqual({ terminal_reason: null });
  });

  it("the stop's own recheck refuses when the seat's activity moves during the stop, and that isn't a failed pass", async () => {
    const f = onDemandFixture();
    let at = 0, tries = 0;
    const service = new SeatReaperService({ ...f.deps, guard: { ...f.deps.guard, inputPositivelyEmpty: async () => true }, now: () => at,
      onDemand: () => true,
      lifecycle: { ...f.deps.lifecycle, stopSeat: async (input: { recheck?: () => unknown }) => {
        tries++;
        f.state.seq += 1;   // a turn starts as the stop begins
        const refusal = input.recheck?.();
        return (refusal ?? { ok: true, stopPhase: "completed" }) as never;
      } } as never });
    for (let i = 0; i < 4; i++) { at += 60_000; await service.tick(); }
    expect(tries).toBeGreaterThan(0);
    expect(f.events().some(e => e.decision === "activity-moved")).toBe(true);
    expect(f.events().some(e => e.phase === "terminal")).toBe(false);
  });

  it("an on_demand stop's receipt says what was checked, and its decisions name work_done", async () => {
    const f = onDemandFixture(); f.result(stopped);
    for (let i = 0; i < 4; i++) await f.tick();
    const effect = f.events().find(e => e.phase === "effect")!;
    expect(effect.eligibility).toMatchObject({ workspace: "not_checked", optedIn: false });
    expect(effect).not.toHaveProperty("thresholdMinutes");
    f.input.empty = false;
    for (let i = 0; i < 4; i++) await f.tick();
    const draft = f.events().find(e => e.phase === "decision" && e.decision === "input-not-empty");
    expect(draft).toBeDefined();
    expect(draft).toMatchObject({ onDemand: true, reason: "work_done" });
    // The early decisions say work_done too: a seat with work owed is told apart before the capture.
    row(f, "pending");
    for (let i = 0; i < 2; i++) await f.tick();
    expect(f.events().find(e => e.phase === "decision" && e.decision === "pending-work")).toMatchObject({ onDemand: true, reason: "work_done" });
  });

  it("at idle reaping's daily cap, idle reaping pauses, and an on_demand seat still sleeps after its work", async () => {
    const f = onDemandFixture(); f.result(stopped);
    // Idle reaping has used its day's budget: one idle reap, with the cap at one.
    f.settings.maxReapsPer24h = 1;
    f.db.transaction(() => f.bus.persistWithinTransaction({ type: "seat.reaped", phase: "effect", reason: "idle_reap", budgetConsumed: true,
      timestampMs: 0, operator: "daemon:seat-reaper", passId: "earlier" } as never))();
    for (let i = 0; i < 4; i++) await f.tick();
    expect(f.stops).toEqual([expect.objectContaining({ reason: "work_done" })]);
    expect(f.events().some(e => e.phase === "terminal")).toBe(false);
  });

  it("a plain message its hook bridge still owes the seat keeps it awake; a queued queue wake doesn't", async () => {
    const f = onDemandFixture(); f.result(stopped);
    const bridged = (id: string, extra: Record<string, unknown> = {}) => f.db.prepare(`INSERT INTO outbox_entries
      (outbox_id, sender_session, destination_session, body, delivery_state, ts_dispatched, guard_binding, guard_delivery)
      VALUES (?, 'lead@test', 'worker@test', 'hello', 'sending', '2026-01-01T00:00:00.000Z', ?, ?)`)
      .run(id, JSON.stringify({ nodeId: "a", session: "worker@test", occupant: "g1", pane: "%1" }),
        JSON.stringify({ channel: "hook-bridge", state: "queued", queuedAt: "2026-01-01T00:00:00.000Z", ...extra }));
    bridged("plain-1");
    for (let i = 0; i < 6; i++) await f.tick();
    expect(f.stops).toEqual([]);
    // Once it's delivered (no longer owed), the seat sleeps as usual; a queue wake alone doesn't keep it up.
    f.db.prepare("UPDATE outbox_entries SET delivery_state = 'delivered' WHERE outbox_id = 'plain-1'").run();
    bridged("wake-intent-q1", { queueWake: true, automatic: true });
    for (let i = 0; i < 6; i++) await f.tick();
    // (The stand-in stop leaves the seat running, so it may sleep again within these passes.)
    expect(f.stops.length).toBeGreaterThan(0);
    expect(f.stops.every(stop => (stop as { reason: string }).reason === "work_done")).toBe(true);
  });

  it("entering and leaving idle reaping's cap doesn't restart an on_demand seat's quiet clock", async () => {
    const f = onDemandFixture(); f.result(stopped);
    f.settings.onDemandQuietSeconds = 120;
    await f.tick(30);   // its clock starts
    // The cap is reached (one idle reap, cap one), then left (that reap ages out of the day), 60 s into the window.
    f.settings.maxReapsPer24h = 1;
    f.db.transaction(() => f.bus.persistWithinTransaction({ type: "seat.reaped", phase: "effect", reason: "idle_reap", budgetConsumed: true,
      timestampMs: 0, operator: "daemon:seat-reaper", passId: "earlier" } as never))();
    await f.tick(30);
    f.settings.maxReapsPer24h = 12;
    await f.tick(30);
    // 60 s of quiet so far (its clock started at 30 s); the 120 s window ends at 150 s, unchanged by the cap's comings and
    // goings (a restart at either would push it to 180 s or 210 s).
    expect(f.stops).toEqual([]);
    await f.tick(60);
    expect(f.stops).toEqual([expect.objectContaining({ reason: "work_done" })]);
  });

  it("the reaper's latest reason for leaving a seat awake is readable (a draft in its box)", async () => {
    const f = onDemandFixture(); f.result(stopped);
    f.input.empty = false;
    for (let i = 0; i < 4; i++) await f.tick();
    expect(f.service.decisionFor("a")).toMatchObject({ decision: "input-not-empty" });
  });

  it("a protected rig's on_demand seat stays awake", async () => {
    const f = onDemandFixture(); f.result(stopped); f.settings.protectedRigs = ["test"];
    for (let i = 0; i < 4; i++) await f.tick();
    expect(f.stops).toEqual([]);
  });

  it("guard: a seat that isn't on_demand, in a rig not opted in, is left alone", async () => {
    const f = onDemandFixture({ onDemand: false }); f.result(stopped);
    for (let i = 0; i < 70; i++) await f.tick();
    expect(f.stops).toEqual([]);
  });

  it("guard: an ordinary reaped seat with a blocked row still isn't reaped, and is reaped as idle_reap", async () => {
    const f = onDemandFixture({ onDemand: false, optedIn: true }); f.result(stopped);
    row(f, "blocked");
    for (let i = 0; i < 70; i++) await f.tick();
    expect(f.stops).toEqual([]);
    f.db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = 'q'").run();
    for (let i = 0; i < 70; i++) await f.tick();
    expect(f.stops).toEqual([expect.objectContaining({ reason: "idle_reap" })]);
  });
});

describe("work that arrived during a stop is woken again", () => {
  it("rewakeAfterStandbyStop nudges each pending row for the seat once, oldest first, and leaves claimed or done rows", async () => {
    const f = fixture();
    const queue = new QueueRepository(f.db, f.bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queue.attachTransport({ send: async () => ({ ok: true, sent: true, verified: true }) } as never);
    const nudged = vi.spyOn(queue, "maybeNudge").mockResolvedValue(undefined);
    for (const [id, state, at] of [["q-old", "pending", "1"], ["q-new", "pending", "2"], ["q-done", "done", "0"], ["q-claimed", "in-progress", "0"]] as const) {
      f.db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES (?,?,?,'lead@test','worker@test',?,'b')`).run(id, at, at, state);
    }
    expect(await queue.rewakeAfterStandbyStop("worker@test")).toEqual(["q-old", "q-new"]);
    expect(nudged.mock.calls.map(call => call[0])).toEqual(["q-old", "q-new"]);
  });
});

describe("work_done is a standby stop: new work wakes it into the same conversation", () => {
  function reap(reason: string) {
    const f = fixture();
    f.db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = 's'").run();
    f.db.prepare("UPDATE bindings SET attachment_type = 'tmux' WHERE id = 'b'").run();
    f.db.transaction(() => f.bus.persistWithinTransaction({ type: "session.stopped", rigId: "r", nodeId: "a", sessionName: "worker@test",
      sessionId: "s", reason, operator: "daemon:seat-reaper", standbyPane: "$7|4242|1700000000|%1" } as never))();
    return f;
  }
  it.each(["work_done", "idle_reap"])("%s reads as standby, and cold start treats it as the daemon's own reclaim", reason => {
    const f = reap(reason);
    expect(readStandbyStop(f.db, "a")).toMatchObject({ sessionId: "s", pane: "%1" });
    expect(classifyColdStartStop(f.db, "a")).toEqual({ kind: "daemon_reclaim", operator: "daemon:seat-reaper", reason });
    expect(getNodeInventory(f.db, "r")[0]).toMatchObject({ standbyStopped: true });
  });
  it("guard: any other reason from the reaper isn't standby", () => {
    const f = reap("something_else");
    expect(readStandbyStop(f.db, "a")).toBeNull();
    expect(classifyColdStartStop(f.db, "a").kind).toBe("intentional");
  });
});

describe("on_demand in the RigSpec and the lead's view", () => {
  const raw = (pod: Record<string, unknown>, member: Record<string, unknown> = {}) => ({ version: "0.2", name: "team",
    pods: [{ id: "dev", label: "Dev", ...pod, members: [{ id: "impl", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "/tmp", ...member }], edges: [] }], edges: [] });

  it("validates as a boolean on a pod or a member", () => {
    expect(RigSpecSchema.validate(raw({ on_demand: true })).valid).toBe(true);
    expect(RigSpecSchema.validate(raw({}, { on_demand: "yes" })).errors.join(" ")).toContain("on_demand: must be a boolean");
    expect(RigSpecSchema.validate(raw({ on_demand: 1 })).errors.join(" ")).toContain("on_demand: must be a boolean");
  });

  it("round-trips, and a member's own flag wins over its pod's", () => {
    const spec = RigSpecSchema.normalize(raw({ on_demand: true }, { on_demand: false })) as RigSpec;
    expect(spec.pods[0]!.onDemand).toBe(true);
    expect(spec.pods[0]!.members[0]!.onDemand).toBe(false);
    expect(onDemandInSpec(spec, "dev.impl")).toBe(false);
    expect(onDemandInSpec(RigSpecSchema.normalize(raw({ on_demand: true })) as RigSpec, "dev.impl")).toBe(true);
    expect(onDemandInSpec(spec, "dev.other")).toBe(false);
    const yaml = RigSpecCodec.serialize(spec);
    expect(yaml).toContain("on_demand: true");
    expect(yaml).toContain("on_demand: false");
  });

  it("rig ps reads onDemand from the seat's launch recipe", () => {
    const f = fixture();
    const spec = RigSpecSchema.normalize({ version: "0.2", name: "test", pods: [{ id: "worker", label: "W", on_demand: true,
      members: [{ id: "worker", agent_ref: "local:a", profile: "default", runtime: "pi", cwd: "/tmp" }], edges: [] }], edges: [] }) as RigSpec;
    f.db.prepare("UPDATE nodes SET logical_id = 'worker.worker', launch_recipe_json = ? WHERE id = 'a'")
      .run(JSON.stringify({ version: 1, rigRoot: "/fixture", rigSpec: spec }));
    expect(getNodeInventory(f.db, "r")[0]).toMatchObject({ onDemand: true });
    f.db.prepare("UPDATE nodes SET launch_recipe_json = NULL WHERE id = 'a'").run();
    expect(getNodeInventory(f.db, "r")[0]!.onDemand).toBeUndefined();
  });
});
