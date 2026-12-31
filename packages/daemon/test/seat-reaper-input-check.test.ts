import { expect, it, vi } from "vitest";
import { fixture } from "./seat-reaper-fixture.js";
import { inputBoxMustReadEmpty } from "../src/domain/seat-reaper-eligibility.js";

// Idle reaping reads the seat's input box before it stops the seat: a stop ends the agent and a draft with it. Only on a
// runtime whose box the guard can read (Claude, Codex); other runtimes keep today's behaviour.

/** The fixture's seat, as a Claude seat. */
function claudeFixture() {
  const f = fixture();
  f.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = 'a'").run();
  return f;
}

const stopped = { ok: true, stopPhase: "completed" } as never;

it("a draft in an idle seat's input box keeps it up, and costs no capture", async () => {
  const f = claudeFixture(); f.result(stopped);
  f.inputBox.empty = false;
  await f.mature();
  expect(f.stops).toEqual([]);
  expect(f.events().some(e => e.decision === "input-not-empty")).toBe(true);
  expect(f.events().some(e => e.phase === "capture")).toBe(false);
});

it("a draft started during the capture keeps it up", async () => {
  const f = claudeFixture(); f.result(stopped);
  const capture = f.deps.capture;
  f.deps.capture = async () => { f.inputBox.empty = false; return capture(); };
  await f.mature();
  expect(f.stops).toEqual([]);
  expect(f.events().some(e => e.phase === "capture")).toBe(true);
  expect(f.events().some(e => e.decision === "input-not-empty")).toBe(true);
});

/** The fixture's Claude seat, with its second box read (the one just before the stop) held until the test says. */
function heldFinalRead() {
  const f = claudeFixture(); f.result(stopped);
  let reads = 0, release!: (empty: boolean) => void;
  const held = new Promise<boolean>(resolve => { release = resolve; });
  let waiting = false;
  f.deps.guard.inputPositivelyEmpty = async () => {
    if (++reads < 2) return f.inputBox.empty === true;
    waiting = true; return held;
  };
  return { f, release: (empty: boolean) => release(empty), waiting: () => waiting };
}

it("the daemon shutting down during the last box read stops nothing", async () => {
  const { f, release, waiting } = heldFinalRead();
  const passes = f.mature();
  await vi.waitFor(() => expect(waiting()).toBe(true));
  f.service.stop();
  release(true);
  await f.service.drain(); await passes;
  expect(f.stops).toEqual([]);
  expect(f.events().some(e => e.phase === "effect")).toBe(false);
});

it("activity that moves during the last box read stops nothing", async () => {
  const { f, release, waiting } = heldFinalRead();
  const passes = f.mature();
  await vi.waitFor(() => expect(waiting()).toBe(true));
  f.state.seq += 1;   // a turn starts while the box is read
  release(true);
  await passes;
  expect(f.stops).toEqual([]);
  expect(f.events().some(e => e.phase === "effect")).toBe(false);
});

it("activity that moves while the stop probes the seat refuses the stop, and that isn't a failed pass", async () => {
  const f = claudeFixture(); f.result(stopped);
  f.hooks.duringStop = () => { f.state.seq += 1; f.hooks.duringStop = undefined; };
  await f.mature();
  expect(f.stops).toHaveLength(1);   // the stop was asked for, and its own recheck refused it before any effect
  expect(f.events().some(e => e.decision === "activity-moved")).toBe(true);
  expect(f.events().some(e => e.phase === "effect")).toBe(false);
  expect(f.events().some(e => e.phase === "terminal")).toBe(false);
});

it("an unchanged idle seat with an empty box is still stopped once", async () => {
  const { f, release, waiting } = heldFinalRead();
  const passes = f.mature();
  await vi.waitFor(() => expect(waiting()).toBe(true));
  release(true);
  await passes;
  expect(f.stops).toEqual([expect.objectContaining({ reason: "idle_reap" })]);
  expect(f.events().filter(e => e.phase === "effect")).toHaveLength(1);
});

it("an input box that can't be read keeps it up: unknown isn't empty", async () => {
  const f = claudeFixture(); f.result(stopped);
  f.inputBox.empty = null;
  await f.mature();
  expect(f.stops).toEqual([]);
});

it("once the box is empty, the idle seat is reaped as before", async () => {
  const f = claudeFixture(); f.result(stopped);
  f.inputBox.empty = false;
  await f.mature();
  expect(f.stops).toEqual([]);
  f.inputBox.empty = true;
  await f.tick();
  expect(f.stops).toEqual([expect.objectContaining({ reason: "idle_reap" })]);
});

it("a Pi seat has no input-box condition yet: it's reaped as today, draft or not", async () => {
  const f = fixture(); f.result(stopped);   // the fixture's seat is a Pi seat
  f.inputBox.empty = false;
  await f.mature();
  expect(f.stops).toEqual([expect.objectContaining({ reason: "idle_reap" })]);
});

it("the input-box condition applies to Claude and Codex seats only", () => {
  expect(["claude-code", "codex", "pi", "omp", "terminal", null].map(inputBoxMustReadEmpty)).toEqual([true, true, false, false, false, false]);
});
