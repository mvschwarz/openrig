import { expect, it, vi } from "vitest";
import { fixture } from "./seat-reaper-fixture.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { noticeRosterReady, rosterReadyNoticeId } from "../src/domain/roster-ready-notice.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatReaperService } from "../src/domain/seat-reaper-service.js";

it.each([false, true])("uses the real checked stop and lifecycle lease with an open roster-ready notice (uncertain=%s)", async uncertain => {
  // Given real lifecycle/guard/adapter services, with only OS terminal effects replaced.
  const f = fixture(); let killed = false;
  expect(await noticeRosterReady(new QueueRepository(f.db, f.bus, {}), "r", ["worker@test"])).toEqual([]);
  const commands: string[] = [];
  const tmux = new TmuxAdapter(async command => {
    commands.push(command);
    if (command.includes("has-session")) return "";
    if (command.includes("list-panes")) return "%1|0|/fixture|120|40|1";
    if (command.includes("show-environment")) return "OPENRIG_NODE_ID=a";
    if (command.startsWith("kill -")) {
      expect(f.events().at(-1)).toMatchObject({ phase: "capture", sessionId: "s" });
      if (uncertain) throw Error("kill interrupted");
      killed = true; return "";
    }
    if (command.includes("remain-on-exit")) return "";
    if (command.includes("#{session_windows}")) return `$7|4242|1700000000|%1|${killed ? 1 : 0}|worker@test|1|1`;
    if (command.includes("#{pane_dead}")) return killed ? "1" : "0";
    if (command.includes("#{pane_pid}")) return "4343";
    throw Error(`unexpected command ${command}`);
  });
  tmux.standbyProcessCensus = async () => ({ permissionHiddenPids: [], rows: killed ? [] : [
    { pid: 4343, ppid: 1, pgid: 4343, tpgid: 4343, executableName: "fixture", startedAt: "fixture", command: "fixture" },
  ] });
  const guard = new SeatDeliveryGuard(f.db, name => resolveGuardTarget(f.db, name)); tmux.deliveryGuard = guard; // the adapter attaches its own input reader; the test reads an empty composer instead
  guard.attachInputInspection(async () => ({ state: "empty" }) as never, async () => false);
  const lifecycle = new SeatLifecycleService({ db: f.db, rigRepo: new RigRepository(f.db), sessionRegistry: new SessionRegistry(f.db), eventBus: f.bus, tmuxAdapter: tmux,
    inPlaceRestartTiming: { pollMs: 1, timeoutMs: 1, sleep: async () => {} } });
  let at = 0;
  const service = new SeatReaperService({ ...f.deps, guard, lifecycle, now: () => at });
  // When the eligible seat reaches its threshold under the real guard.
  for (let i = 0; i <= 60; i++) { at += 60_000; await service.tick(); }
  // Then only the reviewed tmux session is targeted, and effects match the receipt.
  expect(commands.filter(command => command.startsWith("kill -"))).toEqual(uncertain
    ? ["kill -TERM -4343", "kill -KILL -4343"] : ["kill -TERM -4343"]);
  expect(commands.some(command => command.includes("kill-session") || command.includes("detach-client"))).toBe(false);
  expect(killed).toBe(!uncertain);
  expect(f.events()).not.toContainEqual(expect.objectContaining({ decision: "pending-work" }));
  expect(f.db.prepare("SELECT state FROM queue_items WHERE qitem_id = ?").get(rosterReadyNoticeId("r", "worker@test")))
    .toEqual({ state: "pending" });
  expect(f.events()).toContainEqual(expect.objectContaining({ phase: "effect", budgetConsumed: true,
    eligibility: expect.objectContaining({ inbox: 0 }),
    result: expect.objectContaining(uncertain ? { ok: false, code: "stop_uncertain" } : { ok: true }) }));
  if (!uncertain) {
    expect(f.db.prepare("SELECT status,intentionally_stopped FROM sessions WHERE id='s'").get()).toEqual({ status: "exited", intentionally_stopped: 1 });
    expect(f.bus.replayAll(0)).toContainEqual(expect.objectContaining({ type: "session.stopped", reason: "idle_reap", operator: "daemon:seat-reaper" }));
  } else {
    expect(f.db.prepare("SELECT startup_status FROM sessions WHERE id='s'").get()).toEqual({ startup_status: "attention_required" });
  }
});

/** The real checked stop and standby helper, with only tmux's commands replaced. `on` answers a command first (undefined:
 *  the default answer); the runner exits on KILL, or on TERM when `exitsOnTerm`. */
function standbyStop(opts: { exitsOnTerm?: boolean; on?: (command: string) => Promise<string | undefined> | string | undefined } = {}) {
  const f = fixture(); let killed = false; let remain: string | null = null; let pid = 4242;
  const commands: string[] = [];
  const tmux = new TmuxAdapter(async command => {
    commands.push(command);
    const answered = await opts.on?.(command);
    if (answered !== undefined) return answered;
    if (command.includes("has-session")) return "";
    if (command.includes("list-panes")) return "%1|0|/fixture|120|40|1";
    if (command.includes("show-environment")) return "OPENRIG_NODE_ID=a";
    if (command.startsWith("kill -TERM")) { if (opts.exitsOnTerm) killed = true; return ""; }
    if (command.startsWith("kill -KILL")) { killed = true; return ""; }
    if (command.includes("show-options") && command.includes("remain-on-exit")) return remain === null ? "" : `${remain}\n`;
    if (command.includes("set-option") && command.includes("remain-on-exit")) {
      // The option is unset with -u (quoted, when it's a restore); otherwise its value is the command's last word.
      remain = /(^| |')-u('| )/.test(command) ? null : /on'?$/.test(command.trim()) ? "on" : "off"; return "";
    }
    if (command.includes("#{session_windows}")) return `$7|${pid}|1700000000|%1|${killed ? 1 : 0}|worker@test|1|1`;
    if (command.includes("#{pane_dead}")) return killed ? "1" : "0";
    if (command.includes("#{pane_pid}")) return "4343";
    throw Error(`unexpected command ${command}`);
  });
  tmux.standbyProcessCensus = async () => ({ permissionHiddenPids: [], rows: killed ? [] : [
    { pid: 4343, ppid: 1, pgid: 4343, tpgid: 4343, executableName: "fixture", startedAt: "fixture", command: "fixture" },
  ] });
  const guard = new SeatDeliveryGuard(f.db, name => resolveGuardTarget(f.db, name)); tmux.deliveryGuard = guard;
  let box = "empty";
  guard.attachInputInspection(async () => ({ state: box }) as never, async () => false);
  const lifecycle = new SeatLifecycleService({ db: f.db, rigRepo: new RigRepository(f.db), sessionRegistry: new SessionRegistry(f.db), eventBus: f.bus, tmuxAdapter: tmux,
    inPlaceRestartTiming: { pollMs: 1, timeoutMs: 1, sleep: async () => {} } });
  let at = 0;
  const service = new SeatReaperService({ ...f.deps, guard, lifecycle, now: () => at });
  const run = async () => { for (let i = 0; i <= 60; i++) { at += 60_000; await service.tick(); } };
  return { f, tmux, guard, lifecycle, service, commands, run, remain: () => remain, setRemain: (value: string | null) => { remain = value; },
    setBox: (state: string) => { box = state; },
    killed: () => killed, changeIdentity: () => { pid = 9999; },
    signals: () => commands.filter(command => command.startsWith("kill -")),
    terminal: () => (f.db.prepare("SELECT terminal_reason FROM seat_reaper_control WHERE singleton = 1").get() as { terminal_reason: string | null } | undefined)?.terminal_reason ?? null };
}

it("A: a daemon shutdown while the stop sets remain-on-exit sends no signal, puts the option back, and doesn't end the reaper", async () => {
  let release!: () => void; let held = false;
  const s = standbyStop({ on: command => command.includes("set-option") && command.includes("remain-on-exit on") && !held
    ? (held = true, new Promise<undefined>(resolve => { release = () => resolve(undefined); })) : undefined });
  const passes = s.run();
  await vi.waitFor(() => expect(held).toBe(true));
  s.service.stop();
  release();
  await s.service.drain(); await passes;
  expect(s.signals()).toEqual([]);
  expect(s.remain()).toBe(null);   // the pane set none of its own before, and sets none after
  expect(s.f.db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id='s'").get()).toEqual({ status: "running", intentionally_stopped: 0 });
  expect(s.f.events()).not.toContainEqual(expect.objectContaining({ phase: "effect" }));
  expect(s.terminal()).toBe(null);
  // A reaper built on the same database afterwards (the next daemon start) still runs.
  const next = new SeatReaperService({ ...s.f.deps, guard: s.guard, lifecycle: s.lifecycle, now: () => 0 });
  await next.tick();
  expect(s.f.events()).not.toContainEqual(expect.objectContaining({ phase: "terminal" }));
});

it("B: a daemon shutdown during the wait after TERM still lets that stop's KILL finish, as a completed stop", async () => {
  let shut = false;
  const s = standbyStop({ on: command => { if (command.startsWith("kill -TERM") && !shut) { shut = true; queueMicrotask(() => s.service.stop()); } return undefined; } });
  await s.run();
  await s.service.drain();
  expect(s.signals()).toEqual(["kill -TERM -4343", "kill -KILL -4343"]);
  expect(s.f.events()).toContainEqual(expect.objectContaining({ phase: "effect", result: expect.objectContaining({ ok: true }) }));
  expect(s.terminal()).toBe(null);
});

it("B, control: a pane whose identity changed after TERM isn't sent KILL", async () => {
  let changed = false;
  const s = standbyStop({ on: command => { if (command.startsWith("kill -TERM") && !changed) { changed = true; s.changeIdentity(); } return undefined; } });
  await s.run();
  expect(s.signals()).toEqual(["kill -TERM -4343"]);
  expect(s.killed()).toBe(false);
});

it("C1: a TERM the adapter refuses before attempting it isn't a signal: when the seat then works again, no KILL is sent", async () => {
  // The pane's pid can't be read for that TERM (the adapter refuses before its onAttempt), and the seat starts working
  // while the stop waits; the pid reads again for KILL.
  let setOn = false, refused = false;
  const s = standbyStop({ on: command => {
    if (command.includes("set-option") && command.includes("remain-on-exit on")) setOn = true;
    if (setOn && !refused && command.includes("#{pane_pid}")) { refused = true; s.f.state.seq += 1; return ""; }
    return undefined;
  } });
  await s.run();
  expect(refused).toBe(true);
  expect(s.signals()).toEqual([]);
  expect(s.f.events()).not.toContainEqual(expect.objectContaining({ phase: "effect" }));
  expect(s.terminal()).toBe(null);
});

it("C2: a TERM that was attempted, then the seat's activity moving as it exits: KILL still finishes on the same pane", async () => {
  let termed = false;
  const s = standbyStop({ on: command => { if (command.startsWith("kill -TERM") && !termed) { termed = true; s.f.state.seq += 1; } return undefined; } });
  await s.run();
  expect(s.signals()).toEqual(["kill -TERM -4343", "kill -KILL -4343"]);
  expect(s.f.events()).toContainEqual(expect.objectContaining({ phase: "effect", result: expect.objectContaining({ ok: true }) }));
});

it("C3: a refused stop whose pane option can't be put back says so, signals nothing, and leaves the seat running", async () => {
  let release!: () => void; let held = false, restoreTried = false;
  const s = standbyStop({ on: command => {
    if (command.includes("set-option") && command.includes("remain-on-exit on") && !held) {
      held = true; return new Promise<undefined>(resolve => { release = () => resolve(undefined); });
    }
    if (held && command.includes("set-option") && command.includes("remain-on-exit") && !command.includes("remain-on-exit on")) {
      restoreTried = true; throw Object.assign(new Error("server exited unexpectedly"), { stderr: "server exited unexpectedly" });
    }
    return undefined;
  } });
  const passes = s.run();
  await vi.waitFor(() => expect(held).toBe(true));
  s.service.stop();
  release();
  await s.service.drain(); await passes;
  expect(restoreTried).toBe(true);
  expect(s.signals()).toEqual([]);
  expect(s.remain()).toBe("on");
  expect(s.f.events()).toContainEqual(expect.objectContaining({ decision: "pane-option-unrestored" }));
  expect(s.f.events()).not.toContainEqual(expect.objectContaining({ decision: "activity-moved" }));
  expect(s.f.db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id='s'").get()).toEqual({ status: "running", intentionally_stopped: 0 });
  expect(s.terminal()).toBe(null);
});

it("C4: a pane whose remain-on-exit can't be read is neither changed nor signalled", async () => {
  const s = standbyStop({ on: command => { if (command.includes("show-options") && command.includes("remain-on-exit")) throw new Error("no server"); return undefined; } });
  await s.run();
  expect(s.commands.some(command => command.includes("set-option") && command.includes("remain-on-exit"))).toBe(false);
  expect(s.signals()).toEqual([]);
});

it("D1: an option someone else changed before this stop set it isn't this stop's to put back", async () => {
  // While the stop observes the pane's runner, the operator sets remain-on-exit off and the daemon begins shutting down;
  // the stop's first check then refuses, before it sets the option.
  let changed = false;
  const s = standbyStop();
  const census = s.tmux.standbyProcessCensus.bind(s.tmux);
  s.tmux.standbyProcessCensus = async (...args: Parameters<typeof census>) => {
    if (!changed) { changed = true; s.setRemain("off"); s.service.stop(); }
    return census(...args);
  };
  await s.run(); await s.service.drain();
  expect(changed).toBe(true);
  expect(s.commands.some(command => command.includes("set-option") && command.includes("remain-on-exit on"))).toBe(false);
  expect(s.signals()).toEqual([]);
  expect(s.remain()).toBe("off");
});

it("D2: a hold call that failed but applied is still put back", async () => {
  let failed = false;
  const s = standbyStop({ on: command => {
    if (!failed && command.includes("set-option") && command.includes("remain-on-exit on")) {
      failed = true; s.setRemain("on"); throw Object.assign(new Error("server exited unexpectedly"), { stderr: "server exited unexpectedly" });
    }
    return undefined;
  } });
  await s.run();
  expect(failed).toBe(true);
  expect(s.signals()).toEqual([]);
  expect(s.remain()).toBe(null);
});

it("D3: when the pane changes after the hold, the outcome says no signal was sent, not that the seat is running", async () => {
  let held = false;
  const s = standbyStop({ on: command => {
    if (!held && command.includes("set-option") && command.includes("remain-on-exit on")) { held = true; s.service.stop(); s.changeIdentity(); }
    return undefined;
  } });
  await s.run(); await s.service.drain();
  expect(s.signals()).toEqual([]);
  const decision = s.f.events().find(e => e.decision === "pane-option-unrestored") as { message?: string } | undefined;
  expect(decision?.message).toContain("sent no signal");
  expect(decision?.message).not.toContain("still running");
});

it("D4: an option someone else changed after this stop set it is theirs too: it's kept, not put back", async () => {
  // The stop sets remain-on-exit on; the operator then sets it off, and the daemon begins shutting down, so the stop's next
  // check refuses before any signal.
  let held = false, edited = false;
  const s = standbyStop({ on: command => {
    // The next tmux read after the hold: by then the option is on, and the operator's edit and the shutdown land.
    if (held && !edited) { edited = true; s.setRemain("off"); s.service.stop(); }
    if (!held && command.includes("set-option") && command.includes("remain-on-exit on")) held = true;
    return undefined;
  } });
  await s.run(); await s.service.drain();
  expect(edited).toBe(true);
  expect(s.signals()).toEqual([]);
  expect(s.remain()).toBe("off");
  expect(s.f.events()).not.toContainEqual(expect.objectContaining({ decision: "pane-option-unrestored" }));
});

it("E1: a draft typed in the seat's box while the stop runs keeps it up: no signal", async () => {
  // A Claude seat, so its box must read empty; the person starts typing once the stop has set its hold.
  const s = standbyStop({ on: command => { if (command.includes("set-option") && command.includes("remain-on-exit on")) s.setBox("typed"); return undefined; } });
  s.f.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = 'a'").run();
  await s.run();
  expect(s.signals()).toEqual([]);
  expect(s.f.events()).toContainEqual(expect.objectContaining({ decision: "input-not-empty" }));
  expect(s.terminal()).toBe(null);
});

it("E2: activity that moves during the adapter's own reads, just before the signal, keeps the seat up: no signal", async () => {
  // After the hold, the adapter reads the pane's pid for TERM; a turn starts as it does.
  let held = false, moved = false;
  const s = standbyStop({ on: command => {
    if (command.includes("set-option") && command.includes("remain-on-exit on")) held = true;
    if (held && !moved && command.includes("#{pane_pid}")) { moved = true; s.f.state.seq += 1; }
    return undefined;
  } });
  await s.run();
  expect(moved).toBe(true);
  expect(s.signals()).toEqual([]);
  expect(s.f.events()).toContainEqual(expect.objectContaining({ decision: "activity-moved" }));
  expect(s.terminal()).toBe(null);
});

it("E3: a draft typed during the adapter's own reads, just before the signal, with no new turn, keeps the seat up: no signal", async () => {
  // A Claude seat. Its box reads empty through the stop's earlier checks; the person types while the adapter reads the
  // pane's pid for TERM, and no turn starts.
  let held = false, typed = false;
  const s = standbyStop({ on: command => {
    if (command.includes("set-option") && command.includes("remain-on-exit on")) held = true;
    if (held && !typed && command.includes("#{pane_pid}")) { typed = true; s.setBox("typed"); }
    return undefined;
  } });
  s.f.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = 'a'").run();
  await s.run();
  expect(typed).toBe(true);
  expect(s.signals()).toEqual([]);
  expect(s.f.events()).toContainEqual(expect.objectContaining({ decision: "input-not-empty" }));
  expect(s.terminal()).toBe(null);
});
