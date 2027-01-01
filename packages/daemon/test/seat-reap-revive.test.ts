import { expect, it, vi } from "vitest";
import { fixture } from "./seat-reaper-fixture.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatReaperService } from "../src/domain/seat-reaper-service.js";
import { classifyColdStartStop } from "../src/domain/seat-cold-start.js";
import { readStandbyStop } from "../src/domain/seat-standby.js";

// #2829 slices 1+2 — the seam that makes the pair an architecture: the reaper stops a
// seat through the REAL checked-stop path (only OS terminal effects replaced), and cold
// start must read that exact stop as revivable; a human stop on the same seat must not be.

function wiring(f: ReturnType<typeof fixture>, processState: "gone" | "unknown" | "survives" | "regrouped" | "backgrounded" | "exit unknown" = "gone") {
  let dead = false;
  const backgrounded = processState === "backgrounded";
  const tmux = new TmuxAdapter(async command => {
    if (command.includes("has-session")) return "";
    if (command.includes("list-panes")) return "%1|0|/fixture|120|40|1";
    if (command.includes("show-environment")) return "OPENRIG_NODE_ID=a";
    if (command.includes("kill-session")) return "";
    if (command.includes("detach-client")) return "";
    if (command.includes("set-option")) return "";
    if (command.includes("show-options")) return "";   // the pane sets no remain-on-exit of its own
    if (command === "kill -TERM -4300") return "";
    if (backgrounded && command === "kill -TERM -4242") { dead = true; return ""; }
    if (command === "kill -TERM 4242") { dead = true; return ""; }
    if (command.includes("#{session_windows}")) return `$7|4242|1700000000|%1|${Number(dead)}|worker@test|1|1`;
    if (command.includes("#{pane_pid}")) return "4242";
    if (command.includes("#{pane_dead}")) return String(Number(dead));
    if (command.startsWith("tmux display-message")) return "$7|4242|1700000000";
    throw Error(`unexpected command ${command}`);
  });
  tmux.standbyProcessCensus = async () => {
    if (processState === "unknown" || (dead && processState === "exit unknown")) throw new Error("process table unavailable");
    const common = { tpgid: backgrounded ? 4242 : 4300, startedAt: "fixture", executableName: "fixture", command: "fixture" };
    return { permissionHiddenPids: [], rows: [
      ...(!dead ? [{ ...common, pid: 4242, ppid: 1, pgid: 4242 }] : []),
      ...(backgrounded && !dead ? [{ ...common, pid: 4299, ppid: 4242, pgid: 4300 }] : []),
      ...(!dead || backgrounded || processState === "survives" || processState === "regrouped"
        ? [{ ...common, pid: 4300, ppid: dead ? 1 : backgrounded ? 4299 : 4242,
          pgid: dead && processState === "regrouped" ? 4400 : 4300 }] : []),
    ] };
  };
  const guard = new SeatDeliveryGuard(f.db, name => resolveGuardTarget(f.db, name));
  tmux.deliveryGuard = guard; // the adapter attaches its own input reader; the test reads an empty composer instead
  guard.attachInputInspection(async () => ({ state: "empty" }) as never, async () => false);
  const lifecycle = new SeatLifecycleService({ db: f.db, rigRepo: new RigRepository(f.db),
    sessionRegistry: new SessionRegistry(f.db), eventBus: f.bus, tmuxAdapter: tmux,
    inPlaceRestartTiming: { timeoutMs: 100, sleep: async () => {} } });
  return { guard, lifecycle, tmux, paneExited: () => dead };
}

it.each(["relaunch_fresh", "resume_if_possible"])("reaper standby honors declared policy over legacy session %s", async policy => {
  const f = fixture(); f.db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = 'a'").run(policy);
  const { guard, lifecycle, paneExited } = wiring(f); let at = 0;
  const service = new SeatReaperService({ ...f.deps, guard, lifecycle, now: () => at });
  for (let i = 0; i <= 60; i++) { at += 60_000; await service.tick(); }
  expect(paneExited()).toBe(policy === "resume_if_possible");
  expect(f.bus.replayAll(0).filter(e => e.type === "session.stopped")).toHaveLength(policy === "resume_if_possible" ? 1 : 0);
});

it.each([
  ["relaunch_fresh", "resume_if_possible"], ["checkpoint_only", "resume_if_possible"], [null, "relaunch_fresh"],
])("non-resume idle seats are ineligible without capture or failed passes (node=%s, session=%s)", async (policy, sessionPolicy) => {
  const f = fixture(); const { guard, lifecycle } = wiring(f);
  f.db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = 'a'").run(policy);
  f.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = 's'").run(sessionPolicy);
  const capture = vi.fn(f.deps.capture); let at = 0;
  const service = new SeatReaperService({ ...f.deps, guard, lifecycle, capture, now: () => at });
  const tick = async () => { at += 60_000; await service.tick(); };
  await tick();
  for (const id of ["b", "c"]) {
    f.db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,cwd,restore_policy) VALUES (?, 'r', ?, 'pi', '/fixture', ?)").run(id, `worker-${id}`, policy);
    f.db.prepare("INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES (?, ?, ?, '%1')").run(`bind-${id}`, id, `worker-${id}@test`);
    f.db.prepare("INSERT INTO sessions(id,node_id,session_name,status,origin,startup_status,resume_token,resume_type,restore_policy) VALUES (?, ?, ?, 'running', 'launched', 'ready', '/fixture/session.jsonl', 'pi_session_file', ?)").run(`s-${id}`, id, `worker-${id}@test`, sessionPolicy);
    f.db.prepare("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES (?, ?, 1, ?, 'fresh')").run(`g-${id}`, id, `generation-${id}`);
    await tick();
  }
  // Staggered clocks reach the threshold in three consecutive passes; repeat across two idle thresholds.
  for (let i = 3; i < 130; i++) await tick();
  expect(f.db.prepare("SELECT terminal_reason FROM seat_reaper_control WHERE singleton=1").get()).toEqual({ terminal_reason: null });
  expect(capture).not.toHaveBeenCalled();
  expect(f.events().filter(e => e.phase === "effect" || e.phase === "terminal")).toEqual([]);
  for (const id of ["a", "b", "c"]) {
    const decisions = f.events().filter(e => e.nodeId === id && e.decision === "ineligible");
    expect(decisions.length).toBeGreaterThan(0); expect(decisions.length).toBeLessThanOrEqual(3);
  }
  // The service is still live, not merely silent: a resumable seat reaps normally afterwards.
  f.db.prepare("UPDATE nodes SET restore_policy = 'resume_if_possible' WHERE id = 'a'").run();
  for (let i = 0; i <= 60; i++) await tick();
  expect(capture).toHaveBeenCalledTimes(1);
  expect(f.events()).toContainEqual(expect.objectContaining({ phase: "effect", result: expect.objectContaining({ ok: true }) }));
  expect(f.db.prepare("SELECT status FROM sessions WHERE id='s'").get()).toEqual({ status: "exited" });
});

it("an idle Claude seat with text in its composer isn't reaped, through the real guard reading", async () => {
  const f = fixture();
  f.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = 'a'").run();
  const { guard, lifecycle, paneExited } = wiring(f);
  guard.attachInputInspection(async () => ({ state: "text" }) as never, async () => false);
  let at = 0;
  const service = new SeatReaperService({ ...f.deps, guard, lifecycle, now: () => at });
  for (let i = 0; i <= 62; i++) { at += 60_000; await service.tick(); }
  expect(paneExited()).toBe(false);
  expect(f.bus.replayAll(0)).not.toContainEqual(expect.objectContaining({ type: "session.stopped" }));
});

it("a reaper stop is recorded generation-exactly and classifies as revivable", async () => {
  // Given a real reaper over the real checked-stop path.
  const f = fixture();
  const { guard, lifecycle } = wiring(f);
  let at = 0;
  const service = new SeatReaperService({ ...f.deps, guard, lifecycle, now: () => at });
  // When the seat crosses the threshold and is reaped.
  for (let i = 0; i <= 60; i++) { at += 60_000; await service.tick(); }
  // Then the stop names the exact session and the daemon's own attribution.
  expect(f.bus.replayAll(0)).toContainEqual(expect.objectContaining({
    type: "session.stopped", sessionId: "s", operator: "daemon:seat-reaper", reason: "idle_reap" }));
  // And cold start reads it as reclaimable, not as an operator decision.
  expect(classifyColdStartStop(f.db, "a")).toMatchObject({ kind: "daemon_reclaim",
    operator: "daemon:seat-reaper", reason: "idle_reap" });
});

it("an on_demand seat's sleep goes through the same real checked stop, as a standby stop with reason work_done", async () => {
  // Given a real reaper over the real checked-stop path, an on_demand seat in a rig not opted in to idle reaping, and an
  // input box the guard's composer reading shows empty (the pane itself present: the pane-gone probe says no).
  const f = fixture();
  f.settings.optInRigs = [];
  const { guard, lifecycle, paneExited } = wiring(f);
  guard.attachInputInspection(async () => ({ state: "empty" }) as never, async () => false);
  let at = 0;
  const service = new SeatReaperService({ ...f.deps, guard, lifecycle, now: () => at, onDemand: () => true });
  // When its quiet window passes (minutes, not the hour-long idle threshold).
  for (let i = 0; i < 4; i++) { at += 60_000; await service.tick(); }
  // Then the real stop ran its standby branch: the runner ended, the pane identity was kept, and the stop says work_done.
  expect(paneExited()).toBe(true);
  expect(f.bus.replayAll(0)).toContainEqual(expect.objectContaining({
    type: "session.stopped", sessionId: "s", operator: "daemon:seat-reaper", reason: "work_done", standbyPane: expect.stringMatching(/\|%1$/) }));
  expect(readStandbyStop(f.db, "a")).toMatchObject({ sessionId: "s", pane: "%1" });
  expect(classifyColdStartStop(f.db, "a")).toMatchObject({ kind: "daemon_reclaim", reason: "work_done" });
});

it("an on_demand Claude seat with text in its input box isn't stopped, through the real guard reading", async () => {
  const f = fixture();
  f.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = 'a'").run();
  f.settings.optInRigs = [];
  const { guard, lifecycle, paneExited } = wiring(f);
  guard.attachInputInspection(async () => ({ state: "text" }) as never, async () => false);
  let at = 0;
  const service = new SeatReaperService({ ...f.deps, guard, lifecycle, now: () => at, onDemand: () => true });
  for (let i = 0; i < 6; i++) { at += 60_000; await service.tick(); }
  expect(paneExited()).toBe(false);
  expect(f.bus.replayAll(0)).not.toContainEqual(expect.objectContaining({ type: "session.stopped" }));
});

it.each(["unknown", "survives", "regrouped", "exit unknown"] as const)("does not record standby when runner observation is %s", async state => {
  const f = fixture();
  const { lifecycle } = wiring(f, state);
  const pre = lifecycle.stopPrecondition("worker@test");
  if (!("expected" in pre)) throw new Error("fixture missing stop selection");
  const result = await lifecycle.stopSeat({ seatRef: "worker@test", expected: pre.expected,
    operator: "daemon:seat-reaper", reason: "idle_reap" });
  expect(result.ok).toBe(false);
  expect(f.bus.replayAll(0)).not.toContainEqual(expect.objectContaining({ type: "session.stopped" }));
});

it("does not record standby when an already backgrounded runner outlives its shell and wrapper", async () => {
  const f = fixture();
  const { lifecycle, paneExited } = wiring(f, "backgrounded");
  const pre = lifecycle.stopPrecondition("worker@test");
  if (!("expected" in pre)) throw new Error("fixture missing stop selection");

  const result = await lifecycle.stopSeat({ seatRef: "worker@test", expected: pre.expected,
    operator: "daemon:seat-reaper", reason: "idle_reap" });

  expect(paneExited()).toBe(true);
  expect(result).toMatchObject({ ok: false, code: "stop_uncertain" });
  expect(f.bus.replayAll(0)).not.toContainEqual(expect.objectContaining({ type: "session.stopped" }));
});

it("does not record standby when a runner first appears in the second observation, outside the signalled group", async () => {
  const f = fixture();
  let dead = false;
  let looks = 0;
  const tmux = new TmuxAdapter(async command => {
    if (command.includes("has-session")) return "";
    if (command.includes("list-panes")) return "%1|0|/fixture|120|40|1";
    if (command.includes("show-environment")) return "OPENRIG_NODE_ID=a";
    if (command.includes("kill-session")) return "";
    if (command.includes("detach-client")) return "";
    if (command.includes("set-option")) return "";
    if (command.includes("show-options")) return "";   // the pane sets no remain-on-exit of its own
    if (command === "kill -TERM -4300") { dead = true; return ""; }
    if (command.includes("#{session_windows}")) return `$7|4242|1700000000|%1|${Number(dead)}|worker@test|1|1`;
    if (command.includes("#{pane_pid}")) return "4242";
    if (command.includes("#{pane_dead}")) return String(Number(dead));
    if (command.startsWith("tmux display-message")) return "$7|4242|1700000000";
    throw Error(`unexpected command ${command}`);
  });
  tmux.standbyProcessCensus = async () => {
    looks += 1;
    const common = { tpgid: 4300, startedAt: "fixture", executableName: "fixture", command: "fixture" };
    if (!dead) {
      // The second look (the one the signal verifier takes) also sees a runner the shell started in its own group.
      return { permissionHiddenPids: [], rows: [
        { ...common, pid: 4242, ppid: 1, pgid: 4242 },
        { ...common, pid: 4300, ppid: 4242, pgid: 4300 },
        ...(looks >= 2 ? [{ ...common, pid: 4500, ppid: 4242, pgid: 4500 }] : []),
      ] };
    }
    // The shell and its foreground wrapper are gone; the out-of-group runner survives.
    return { permissionHiddenPids: [], rows: [{ ...common, pid: 4500, ppid: 1, pgid: 4500 }] };
  };
  const guard = new SeatDeliveryGuard(f.db, name => resolveGuardTarget(f.db, name));
  tmux.deliveryGuard = guard; // the adapter attaches its own input reader; the test reads an empty composer instead
  guard.attachInputInspection(async () => ({ state: "empty" }) as never, async () => false);
  const lifecycle = new SeatLifecycleService({ db: f.db, rigRepo: new RigRepository(f.db),
    sessionRegistry: new SessionRegistry(f.db), eventBus: f.bus, tmuxAdapter: tmux,
    inPlaceRestartTiming: { timeoutMs: 100, sleep: async () => {} } });
  const pre = lifecycle.stopPrecondition("worker@test");
  if (!("expected" in pre)) throw new Error("fixture missing stop selection");

  const result = await lifecycle.stopSeat({ seatRef: "worker@test", expected: pre.expected,
    operator: "daemon:seat-reaper", reason: "idle_reap" });

  expect(looks).toBeGreaterThanOrEqual(2);
  expect(dead).toBe(true);
  expect(result).toMatchObject({ ok: false, code: "stop_uncertain" });
  expect(f.bus.replayAll(0)).not.toContainEqual(expect.objectContaining({ type: "session.stopped" }));
});

it("a human stop of the same seat is never revivable", async () => {
  // Given the same seat stopped by an operator through the same stop path.
  const f = fixture();
  const { lifecycle } = wiring(f);
  const result = await lifecycle.stopSeat({ seatRef: "worker@test", reason: "operator request" });
  expect(result.ok).toBe(true);
  // Then cold start treats it as an intentional end state.
  expect(classifyColdStartStop(f.db, "a")).toMatchObject({ kind: "intentional" });
});
