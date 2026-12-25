// #3766 fleet form: the plan, its digest, the run queue, the run loop, idle-only, cancel and the journal rebuild, with
// the single-seat restart replaced by a double that keeps each seat's plan and records every call. The real single-seat
// restart under a real tmux pane is claude-fleet-restart-native.test.ts.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { fleetDigest, fleetResultsOk, fleetRuns, planFleet, reconstructFleetRun, type FleetDeps } from "../src/domain/claude-fleet-restart.js";

interface Seat {
  fingerprint: string;
  applies: boolean;
  refuse?: string;
  outcome?: "restarted" | "not_started" | "incomplete" | "native_unknown";
  /** Successive send-readiness readings (the last repeats). */
  readiness?: string[];
  /** Successive pane-only readings under the lease (the last repeats). `timed_out`, here or above: none completed in time. */
  pane?: string[];
  /** #5480: the Claude version a `draft` pane-only reading names, when OpenRig hasn't recorded it. */
  unrecordedVersion?: string;
  activity?: string;
  /** Held until released: a restart under way. */
  hold?: Promise<void>;
  /** How long (ms, on the test clock) each send-readiness reading takes. */
  readingMs?: number;
  /** Send-readiness readings taken so far. */
  reads?: number;
  /** How long (ms, on the test clock) its restart waits for the seat's lease, before the idle check under it. */
  leaseMs?: number;
  /** How long (ms, on the test clock) its pane-only reading under the lease takes. */
  paneMs?: number;
  /** Another restart of the seat finished after the run's (a single-seat one, say): its verify is that one's. */
  since?: string;
  /** Between the restart and its verify the seat's name went to another Claude seat, which this run also restarted. */
  nameMoved?: boolean;
  /** The restart (not the plan) throws this. */
  throws?: string;
  /** Called during its send-readiness reading, with that reading's count (the plan's is 1). */
  onReading?: (n: number) => void;
  /** Called during its pane-only reading under the lease. */
  onPane?: () => void;
  /** Called while its restart waits for the seat's lease, before anything under it. */
  onLease?: () => void;
}

describe("fleet restart (#3766)", () => {
  let db: Database.Database;
  let seats: Map<string, Seat>;
  let calls: Array<{ seat: string; fleetRun?: string; idleCheck: boolean; fingerprint?: string | null }>;
  /** Each verify the run asked for, with the node it named. */
  let verifies: Array<{ seat: string; nodeId?: string }>;
  /** The sibling reads each seat's plan was given. */
  let planReads: unknown[];
  let clock: number;

  beforeEach(() => { fleetRuns.reset(); calls = []; verifies = []; planReads = []; seats = new Map(); clock = Date.parse("2026-12-05T03:00:00Z"); });
  afterEach(() => { fleetRuns.reset(); db?.close(); });

  function rig(name: string, members: Array<[string, string]>) {
    const setup = createTestApp(db);
    const r = setup.rigRepo.createRig(name);
    for (const [logical, runtime] of members) {
      const node = setup.rigRepo.addNode(r.id, logical, { runtime, cwd: "/work" });
      const session = setup.sessionRegistry.registerSession(node.id, `${logical.replace(".", "-")}@${name}`);
      setup.sessionRegistry.updateStatus(session.id, "running");
    }
    return r;
  }

  function next(list: string[] | undefined, fallback: string): string {
    if (!list || list.length === 0) return fallback;
    return list.length > 1 ? list.shift()! : list[0]!;
  }

  function deps(): FleetDeps {
    return {
      db, hostId: "host-test",
      now: () => new Date(clock),
      sleep: async (ms) => { clock += ms; },
      restartInPlace: async (input) => {
        const seat = seats.get(input.seatRef)!;
        if (seat.refuse) return { ok: false, code: seat.refuse, message: `refused: ${seat.refuse}` } as never;
        const report = {
          ok: true, runtime: "claude-code", planOnly: !!input.plan, fingerprint: seat.fingerprint, message: "plan",
          change: { applies: seat.applies, reasons: seat.applies ? ["version 2.1.1 → 2.1.5"] : [], unknown: [] },
          versions: { runningBefore: { value: "2.1.1", detail: "" }, target: { executable: "/c", value: "2.1.5", detail: "" } },
          activity: { state: seat.activity ?? "idle", needsInput: null, detail: "" }, childProcesses: [], lastRestart: null,
        };
        if (input.plan) { planReads.push((input as { siblingReads?: unknown }).siblingReads); return report as never; }
        calls.push({ seat: input.seatRef, ...(input.fleetRun ? { fleetRun: input.fleetRun } : {}), idleCheck: !!input.idleCheck, fingerprint: input.fingerprint ?? null });
        if (input.fingerprint !== seat.fingerprint) return { ok: false, code: "plan_changed", message: "changed" } as never;
        if (seat.throws) throw new Error(seat.throws);
        seat.onLease?.();
        if (input.idleCheck) {
          clock += seat.leaseMs ?? 0;
          const check = await input.idleCheck();
          if (!check.idle) return { ok: false, code: "not_idle", message: "not idle" } as never;
        }
        await seat.hold;
        const outcome = seat.outcome ?? "restarted";
        if (outcome === "restarted") { seat.fingerprint = `${seat.fingerprint}+`; seat.applies = false; }
        return { ...report, planOnly: false, outcome, message: outcome,
          ...(outcome === "native_unknown" ? { remainingStep: "check the pane", recoveryCommand: "claude --resume x" } : {}) } as never;
      },
      verifyRestartInPlace: async (input) => {
        verifies.push({ seat: input.seatRef, ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}) });
        // The seat's latest finished restart: another one's, when `since` says so.
        const since = seats.get(input.seatRef)?.since;
        // The name reaches the other seat now: a verify pinned to the restarted node is refused as the restart would be;
        // one by name alone reads the other seat's evidence, this run's handle and all.
        if (seats.get(input.seatRef)?.nameMoved) {
          if (input.nodeId !== undefined) return { ok: false, code: "seat_name_shared", message: `"${input.seatRef}" now names another seat; nothing was verified.` } as never;
          return { ok: true, runtime: "claude-code", message: "verified (the other seat)", cutover: { state: "verified", detail: "" },
            conversation: { requested: "y", stored: "y", state: "same", detail: "" }, settings: [],
            versions: { target: null, observedAfter: { value: "2.1.9" } } } as never;
        }
        if (since && input.fleetRun !== undefined) return { ok: false, code: "restart_superseded", message: `another restart (${since}) since run ${input.fleetRun}'s` } as never;
        return { ok: true, runtime: "claude-code", message: "verified", cutover: { state: "verified", detail: "" },
          conversation: { requested: "x", stored: "x", state: "same", detail: "" }, settings: [],
          versions: { target: null, observedAfter: { value: since ? "2.1.6" : "2.1.5" } } } as never;
      },
      readiness: async (seat, opts) => {
        const s = seats.get(seat)!;
        if (!opts.paneOnly) { clock += s.readingMs ?? 0; s.reads = (s.reads ?? 0) + 1; s.onReading?.(s.reads); } else { clock += s.paneMs ?? 0; s.onPane?.(); }
        const state = opts.paneOnly ? next(s.pane, "idle") : next(s.readiness, "idle");
        if (state === "timed_out") return { state: "unknown", detail: "no observation completed", timedOut: true };
        return { state, detail: state, ...(opts.paneOnly && state === "draft" && s.unrecordedVersion ? { unrecordedVersion: s.unrecordedVersion } : {}) };
      },
    };
  }

  it("plans one row per Claude seat: each verdict, the caller left out, other runtimes counted, Claude Code only named", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"], ["c.claude", "claude-code"], ["d.claude", "claude-code"],
      ["e.claude", "claude-code"], ["f.codex", "codex"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true });
    seats.set("b-claude@alpha", { fingerprint: "fb", applies: false });
    seats.set("c-claude@alpha", { fingerprint: "fc", applies: true, refuse: "session_not_live" });
    seats.set("d-claude@alpha", { fingerprint: "fd", applies: true, refuse: "claimed_session" });
    seats.set("e-claude@alpha", { fingerprint: "fe", applies: true });
    const planned = await planFleet(deps(), { rigs: ["alpha"], caller: "e-claude@alpha" });
    if (!planned.ok) throw new Error(planned.message);
    expect(planned.plan.rows.map((r) => [r.seat, r.verdict, r.refusal?.code ?? null])).toEqual([
      ["a-claude@alpha", "would_restart", null],
      ["b-claude@alpha", "nothing_to_change", null],
      ["c-claude@alpha", "not_running", "session_not_live"],
      ["d-claude@alpha", "refused", "claimed_session"],
      ["e-claude@alpha", "not_included", null],
    ]);
    expect(planned.plan.selection).toMatch(/^Claude Code only/);
    expect(planned.plan.otherRuntimeSeats).toBe(1);
    expect(planned.plan.caller?.note).toContain("rig seat restart e-claude@alpha --keep-conversation");
    expect(planned.plan.notes.join(" ")).toMatch(/don't survive a daemon restart/);
    expect(planned.plan.suggestedApply).toContain(`--apply ${planned.plan.digest}`);
    // A caller this daemon doesn't know leaves nobody out, and says so.
    const unknownCaller = await planFleet(deps(), { rigs: ["alpha"], caller: "someone@elsewhere" });
    expect(unknownCaller.ok && unknownCaller.plan.rows.find((r) => r.seat === "e-claude@alpha")?.verdict).toBe("would_restart");
    expect(unknownCaller.ok && unknownCaller.plan.caller?.note).toMatch(/no seat is left out/);
  });

  // PR #4488, the maintainer's question on plan time: one fleet plan hands every seat's plan the same sibling reads (each
  // other Claude seat read once per plan); the next plan starts afresh.
  it("one fleet plan shares its sibling reads across its seats' plans; the next plan has its own", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"]]);
    rig("beta", [["c.claude", "claude-code"]]);
    for (const [seat, fingerprint] of [["a-claude@alpha", "fa"], ["b-claude@alpha", "fb"], ["c-claude@beta", "fc"]] as const) {
      seats.set(seat, { fingerprint, applies: true });
    }
    await planFleet(deps(), { rigs: ["alpha", "beta"] });
    const first = planReads.splice(0);
    expect(first).toHaveLength(3);
    expect(first[0]).toBeDefined();
    expect(first.every((reads) => reads === first[0])).toBe(true);
    await planFleet(deps(), { rigs: ["alpha", "beta"] });
    expect(planReads).toHaveLength(3);
    expect(planReads[0]).not.toBe(first[0]);
  });

  it("refuses another runtime with not supported, and an unknown rig", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true });
    expect(await planFleet(deps(), { rigs: ["alpha"], runtime: "codex" })).toMatchObject({ ok: false, code: "runtime_not_supported",
      // Round 5 (4816369524): a command the CLI would run as shown, with the --keep-conversation and --reason it requires.
      guidance: expect.stringContaining("rig seat restart <seat> --keep-conversation --reason <text>") });
    expect(await planFleet(deps(), { rigs: ["nope"] })).toMatchObject({ ok: false, code: "unknown_rig" });
    expect(await planFleet(deps(), { rigs: ["alpha"], runtime: "claude-code" })).toMatchObject({ ok: true });
  });

  it("the digest ignores activity and readiness, and covers each seat's fingerprint and verdict", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, activity: "idle", readiness: ["idle"] });
    const first = await planFleet(deps(), { rigs: ["alpha"], waitForIdle: 60 });
    seats.get("a-claude@alpha")!.activity = "working";
    seats.get("a-claude@alpha")!.readiness = ["running"];
    const busy = await planFleet(deps(), { rigs: ["alpha"], waitForIdle: 60 });
    expect(first.ok && busy.ok && first.plan.digest).toBe(busy.ok && busy.plan.digest);
    expect(busy.ok && busy.plan.rows[0]!.readiness?.state).toBe("running");
    seats.get("a-claude@alpha")!.fingerprint = "fa2";
    const changed = await planFleet(deps(), { rigs: ["alpha"], waitForIdle: 60 });
    expect(changed.ok && changed.plan.digest).not.toBe(first.ok && first.plan.digest);
    // Idle-only is part of what the run does.
    const noWait = await planFleet(deps(), { rigs: ["alpha"] });
    expect(noWait.ok && noWait.plan.digest).not.toBe(changed.ok && changed.plan.digest);
    expect(typeof fleetDigest).toBe("function");
  });

  it("restarts one seat at a time with the run's handle; an unknown on one seat doesn't stop the others", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"], ["c.claude", "claude-code"], ["d.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, outcome: "native_unknown" });
    seats.set("b-claude@alpha", { fingerprint: "fb", applies: true });
    seats.set("c-claude@alpha", { fingerprint: "fc", applies: false });
    seats.set("d-claude@alpha", { fingerprint: "fd", applies: true });
    const planned = await planFleet(deps(), { rigs: ["alpha"], caller: "d-claude@alpha" });
    if (!planned.ok) throw new Error(planned.message);
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], caller: "d-claude@alpha", digest: planned.plan.digest, reason: "update" });
    if (!accepted.ok) throw new Error(accepted.message);
    const run = await fleetRuns.settled(accepted.run.handle);
    // Each restart takes the run's check under the lease, which without --wait-for-idle checks only for a cancel.
    expect(calls.map((c) => [c.seat, c.fleetRun, c.idleCheck])).toEqual([
      ["a-claude@alpha", accepted.run.handle, true],
      ["b-claude@alpha", accepted.run.handle, true],
    ]);
    const kinds = Object.fromEntries(run!.results.map((r) => [r.seat, r.kind]));
    expect(kinds).toEqual({ "a-claude@alpha": "native_unknown", "b-claude@alpha": "restarted", "c-claude@alpha": "nothing_to_change",
      "d-claude@alpha": "not_included" });
    // The seat left out carries its own command in its detail (the caller note), and no second copy as a recovery.
    const leftOut = run!.results.find((r) => r.seat === "d-claude@alpha")!;
    expect(leftOut.detail).toContain("rig seat restart d-claude@alpha --keep-conversation");
    expect(leftOut.recovery).toBeUndefined();
    const unknown = run!.results.find((r) => r.seat === "a-claude@alpha")!;
    expect(unknown.recovery).toEqual({ step: "check the pane", command: "claude --resume x" });
    expect(run!.results.find((r) => r.seat === "b-claude@alpha")!.verify).toMatchObject({ cutover: "verified", conversation: "same" });
    expect(run!.outcome).toBe("completed");
    expect(fleetResultsOk(run!.results)).toBe(false);
  });

  it("an apply whose plan changed restarts nothing and returns the current plan", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true });
    const planned = await planFleet(deps(), { rigs: ["alpha"] });
    if (!planned.ok) throw new Error(planned.message);
    seats.get("a-claude@alpha")!.fingerprint = "restarted-by-hand";
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    const run = await fleetRuns.settled(accepted.ok ? accepted.run.handle : "");
    expect(run).toMatchObject({ outcome: "plan_changed", results: [] });
    expect(run!.plan?.digest).not.toBe(planned.plan.digest);
    // The plan was read while this run was active; once it has ended it isn't a run to follow.
    expect(run!.plan!.runs.map((r) => r.handle)).not.toContain(run!.handle);
    expect(calls).toEqual([]);
  });

  it("two requests take turns; the same digest follows the accepted run; a repeat after it ended can't repeat a cutover", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"]]);
    rig("beta", [["b.claude", "claude-code"]]);
    let release!: () => void;
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, hold: new Promise<void>((r) => { release = r; }) });
    seats.set("b-claude@beta", { fingerprint: "fb", applies: true });
    const alpha = await planFleet(deps(), { rigs: ["alpha"] });
    const beta = await planFleet(deps(), { rigs: ["beta"] });
    if (!alpha.ok || !beta.ok) throw new Error("plan");
    const first = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: alpha.plan.digest, reason: "update" });
    const second = fleetRuns.accept(deps(), { rigs: ["beta"], digest: beta.plan.digest, reason: "update" });
    const again = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: alpha.plan.digest, reason: "update" });
    if (!first.ok || !second.ok || !again.ok) throw new Error("accept");
    expect(second.run).toMatchObject({ state: "waiting", waitingBehind: first.run.handle });
    expect(second.run.message).toMatch(/Waiting for run/);
    expect(again).toMatchObject({ following: true, run: { handle: first.run.handle } });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls.map((c) => c.seat)).toEqual(["a-claude@alpha"]);
    release();
    await fleetRuns.settled(first.run.handle);
    const ran = await fleetRuns.settled(second.run.handle);
    expect(ran!.results.map((r) => r.kind)).toEqual(["restarted"]);
    // The first run's digest again, after it ended: its seat restarted, so the plan changed and nothing runs twice.
    const repeat = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: alpha.plan.digest, reason: "update" });
    const repeated = await fleetRuns.settled(repeat.ok ? repeat.run.handle : "");
    expect(repeated!.outcome).toBe("plan_changed");
    expect(repeated!.plan!.runs.map((r) => r.handle)).not.toContain(repeated!.handle);
    expect(calls.map((c) => c.seat)).toEqual(["a-claude@alpha", "b-claude@beta"]);
  });

  it("cancel lets the restart under way finish and starts no further seat", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"]]);
    let release!: () => void;
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, hold: new Promise<void>((r) => { release = r; }) });
    seats.set("b-claude@alpha", { fingerprint: "fb", applies: true });
    const planned = await planFleet(deps(), { rigs: ["alpha"] });
    if (!planned.ok) throw new Error(planned.message);
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    if (!accepted.ok) throw new Error(accepted.message);
    await new Promise((r) => setTimeout(r, 10));
    expect(fleetRuns.cancel()).toMatchObject({ ok: true, run: { cancelRequested: true } });
    release();
    const run = await fleetRuns.settled(accepted.run.handle);
    expect(run!.outcome).toBe("cancelled");
    expect(Object.fromEntries(run!.results.map((r) => [r.seat, [r.kind, r.detail]]))).toEqual({
      "a-claude@alpha": ["restarted", "restarted"], "b-claude@alpha": ["not_reached", "The run was cancelled before this seat's turn; nothing was done to it."] });
    expect(calls.map((c) => c.seat)).toEqual(["a-claude@alpha"]);
    expect(fleetRuns.cancel(accepted.run.handle)).toMatchObject({ ok: false, code: "nothing_to_cancel" });
  });

  // PR #4488 review, round 5 (4816355451): without --wait-for-idle, a cancel accepted while a seat's restart waits for its
  // lease stops that restart under the lease, before anything is stopped; the seat and those after it are not reached.
  it("a cancel accepted while a seat's restart waits for its lease restarts nothing, without --wait-for-idle too", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, onLease: () => { fleetRuns.cancel(); } });
    seats.set("b-claude@alpha", { fingerprint: "fb", applies: true });
    const planned = await planFleet(deps(), { rigs: ["alpha"] });
    if (!planned.ok) throw new Error(planned.message);
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    if (!accepted.ok) throw new Error(accepted.message);
    const run = await fleetRuns.settled(accepted.run.handle);
    expect(run!.outcome).toBe("cancelled");
    expect(seats.get("a-claude@alpha")!.fingerprint).toBe("fa");
    expect(calls.map((c) => c.seat)).toEqual(["a-claude@alpha"]);
    expect(Object.fromEntries(run!.results.map((r) => [r.seat, [r.kind, r.detail]]))).toEqual({
      "a-claude@alpha": ["not_reached", "The run was cancelled before this seat's turn; nothing was done to it."],
      "b-claude@alpha": ["not_reached", "The run was cancelled before this seat's turn; nothing was done to it."] });
  });

  it("idle-only: passes over a busy seat and returns to it, rechecks the pane under the lease, and reports a seat never idle", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"], ["c.claude", "claude-code"], ["d.claude", "claude-code"]]);
    // a: busy, then idle. b: idle. c: idle by the hook, a draft in its pane under the lease once, then idle. d: never idle.
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, readiness: ["running", "idle"] });
    seats.set("b-claude@alpha", { fingerprint: "fb", applies: true, readiness: ["idle"] });
    seats.set("c-claude@alpha", { fingerprint: "fc", applies: true, readiness: ["idle"], pane: ["needs_input", "idle"] });
    seats.set("d-claude@alpha", { fingerprint: "fd", applies: true, readiness: ["needs_input"] });
    const planned = await planFleet(deps(), { rigs: ["alpha"], waitForIdle: 60 });
    if (!planned.ok) throw new Error(planned.message);
    // The plan's reading consumed one of each sequence, and the run's own re-plan reads once more: set them again.
    seats.get("a-claude@alpha")!.readiness = ["running", "running", "idle"];
    seats.get("c-claude@alpha")!.pane = ["needs_input", "idle"];
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update", waitForIdle: 60 });
    if (!accepted.ok) throw new Error(accepted.message);
    const run = await fleetRuns.settled(accepted.run.handle);
    // Every restart call is idle-checked; c's first is refused under the lease (nothing stopped) and tried again.
    expect(calls.map((c) => [c.seat, c.idleCheck])).toEqual([
      ["b-claude@alpha", true], ["c-claude@alpha", true], ["a-claude@alpha", true], ["c-claude@alpha", true]]);
    const by = Object.fromEntries(run!.results.map((r) => [r.seat, [r.kind, r.detail]]));
    expect(by["a-claude@alpha"]![0]).toBe("restarted");
    expect(by["b-claude@alpha"]![0]).toBe("restarted");
    expect(by["c-claude@alpha"]![0]).toBe("restarted");
    expect(by["d-claude@alpha"]).toEqual(["not_restarted_waiting", "not restarted: needs_input when the wait ended (unknown means not seen idle)"]);
  });

  // PR #4488 review: the deadline is checked before each reading and again before a restart, so no seat is restarted
  // after the wait ended, however its last reading came out.
  it("idle-only: nothing starts after the wait ended, whether the seat reads idle after a sleep or during a slow reading", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"]]);
    // a: busy on the first pass, idle on the next (after the one-second wait has been slept through).
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, readiness: ["running", "running", "running", "idle"] });
    const planned = await planFleet(deps(), { rigs: ["alpha"], waitForIdle: 1 });
    if (!planned.ok) throw new Error(planned.message);
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update", waitForIdle: 1 });
    if (!accepted.ok) throw new Error(accepted.message);
    const run = await fleetRuns.settled(accepted.run.handle);
    expect(calls).toEqual([]);
    expect(run!.results.map((r) => [r.seat, r.kind, r.detail])).toEqual([["a-claude@alpha", "not_restarted_waiting",
      "not restarted: running when the wait ended (unknown means not seen idle)"]]);
    // Read by the plan, the run's own re-plan and its one pass: not again once the wait had been slept through.
    expect(seats.get("a-claude@alpha")!.reads).toBe(3);

    // b: idle, but its one reading takes two seconds of a one-second wait.
    fleetRuns.reset(); calls = []; seats = new Map();
    db.close(); db = createFullTestDb();
    rig("beta", [["b.claude", "claude-code"]]);
    seats.set("b-claude@beta", { fingerprint: "fb", applies: true, readiness: ["idle"] });
    const plannedB = await planFleet(deps(), { rigs: ["beta"], waitForIdle: 1 });
    if (!plannedB.ok) throw new Error(plannedB.message);
    seats.get("b-claude@beta")!.readingMs = 2_000;
    const acceptedB = fleetRuns.accept(deps(), { rigs: ["beta"], digest: plannedB.plan.digest, reason: "update", waitForIdle: 1 });
    if (!acceptedB.ok) throw new Error(acceptedB.message);
    const runB = await fleetRuns.settled(acceptedB.run.handle);
    expect(calls).toEqual([]);
    // Said once: the seat's own sentence, not "<state> when the wait ended" with a second ending.
    expect(runB!.results.map((r) => [r.seat, r.kind, r.detail])).toEqual([["b-claude@beta", "not_restarted_waiting",
      "not restarted: it read idle only after the wait ended"]]);

    // c: idle, but its restart waits two seconds for the seat's lease: the check under the lease finds the wait ended.
    fleetRuns.reset(); calls = []; seats = new Map();
    db.close(); db = createFullTestDb();
    rig("gamma", [["c.claude", "claude-code"]]);
    seats.set("c-claude@gamma", { fingerprint: "fc", applies: true, readiness: ["idle"] });
    const plannedC = await planFleet(deps(), { rigs: ["gamma"], waitForIdle: 1 });
    if (!plannedC.ok) throw new Error(plannedC.message);
    seats.get("c-claude@gamma")!.leaseMs = 2_000;
    const acceptedC = fleetRuns.accept(deps(), { rigs: ["gamma"], digest: plannedC.plan.digest, reason: "update", waitForIdle: 1 });
    if (!acceptedC.ok) throw new Error(acceptedC.message);
    const runC = await fleetRuns.settled(acceptedC.run.handle);
    expect(calls.map((c) => c.seat)).toEqual(["c-claude@gamma"]);
    expect(runC!.results.map((r) => [r.seat, r.kind, r.detail])).toEqual([["c-claude@gamma", "not_restarted_waiting",
      "not restarted: the wait ended before its turn under the lease"]]);

    // d (PR #4488 review, round 2): its turn under the lease starts in time, but the pane reading there takes two
    // seconds of a one-second wait and comes back idle: refused under the lease, nothing stopped, said once.
    fleetRuns.reset(); calls = []; seats = new Map();
    db.close(); db = createFullTestDb();
    rig("delta", [["d.claude", "claude-code"]]);
    seats.set("d-claude@delta", { fingerprint: "fd", applies: true, readiness: ["idle"], pane: ["idle"] });
    const plannedD = await planFleet(deps(), { rigs: ["delta"], waitForIdle: 1 });
    if (!plannedD.ok) throw new Error(plannedD.message);
    seats.get("d-claude@delta")!.paneMs = 2_000;
    const acceptedD = fleetRuns.accept(deps(), { rigs: ["delta"], digest: plannedD.plan.digest, reason: "update", waitForIdle: 1 });
    if (!acceptedD.ok) throw new Error(acceptedD.message);
    const runD = await fleetRuns.settled(acceptedD.run.handle);
    expect(seats.get("d-claude@delta")!.fingerprint).toBe("fd");
    expect(runD!.results.map((r) => [r.seat, r.kind, r.detail])).toEqual([["d-claude@delta", "not_restarted_waiting",
      "not restarted: it read idle only after the wait ended"]]);
  });

  // #5480: a seat whose input box couldn't be read, because its pane shows a Claude version OpenRig hasn't recorded, was
  // reported as busy. It reads idle, so nobody could tell why it was passed over.
  const waited = async (name: string, waitForIdle: number, set: Seat, atRun: Partial<Seat> = {}) => {
    fleetRuns.reset(); calls = []; seats = new Map();
    db?.close(); db = createFullTestDb();
    rig(name, [["a.claude", "claude-code"]]);
    seats.set(`a-claude@${name}`, set);
    const planned = await planFleet(deps(), { rigs: [name], waitForIdle });
    if (!planned.ok) throw new Error(planned.message);
    Object.assign(set, { reads: 0 }, atRun);
    const accepted = fleetRuns.accept(deps(), { rigs: [name], digest: planned.plan.digest, reason: "update", waitForIdle });
    if (!accepted.ok) throw new Error(accepted.message);
    const run = await fleetRuns.settled(accepted.run.handle);
    expect(run!.results).toHaveLength(1);
    return { ...run!.results[0]!, singleSeatCommand: planned.plan.rows[0]!.singleSeatCommand };
  };
  const unrecordedOn = (rigName: string) => "not restarted: the pane shows Claude Code v2.1.300, a version OpenRig hasn't recorded, so its input box "
    + "couldn't be read as empty. It wasn't seen busy then; check its input box for unsent text "
    + `(\`rig capture a-claude@${rigName}\`), then restart it on its own.`;

  it("idle-only: a seat showing an unrecorded Claude version is reported as that, not as busy, with its own restart command; a draft is as before", async () => {
    const unrecorded = await waited("alpha", 60, { fingerprint: "fa", applies: true, pane: ["draft"], unrecordedVersion: "2.1.300" });
    expect([unrecorded.kind, unrecorded.detail]).toEqual(["not_restarted_waiting", unrecordedOn("alpha")]);
    expect(unrecorded.singleSeatCommand).toContain("rig seat restart a-claude@alpha");
    expect(unrecorded.recovery).toEqual({ command: unrecorded.singleSeatCommand });
    const draft = await waited("beta", 60, { fingerprint: "fb", applies: true, pane: ["draft"] });
    expect([draft.kind, draft.detail]).toEqual(["not_restarted_waiting",
      "not restarted: busy under the lease when the wait ended (unknown means not seen idle)"]);
  });

  it("idle-only: the unrecorded version is the reason only while it's what the last reading found", async () => {
    // Seen busy after it: busy is the reason. (Reads: the run's own re-plan, its first pass, then its next.)
    const busy = await waited("alpha", 60, { fingerprint: "fa", applies: true, pane: ["draft"], unrecordedVersion: "2.1.300" },
      { readiness: ["idle", "idle", "running"] });
    expect(busy.detail).toBe("not restarted: running when the wait ended (unknown means not seen idle)");
    // The next idle reading outlasts the wait: the version is still why it wasn't restarted, not the wait.
    const slow: Seat = { fingerprint: "fb", applies: true, pane: ["draft"], unrecordedVersion: "2.1.300" };
    expect((await waited("beta", 60, slow, { onReading: (n) => { if (n === 2) slow.readingMs = 60_000; } })).detail).toBe(unrecordedOn("beta"));
    // Every later reading times out, before the lease or under it: that says nothing about the seat, so the version stays.
    expect((await waited("delta", 60, { fingerprint: "fd", applies: true, pane: ["draft"], unrecordedVersion: "2.1.300" },
      { readiness: ["idle", "idle", "timed_out"] })).detail).toBe(unrecordedOn("delta"));
    expect((await waited("epsilon", 60, { fingerprint: "fe", applies: true, pane: ["draft", "timed_out"], unrecordedVersion: "2.1.300" })).detail).toBe(unrecordedOn("epsilon"));
    // A completed reading that can't tell (its session is gone, say) does take its place.
    expect((await waited("zeta", 60, { fingerprint: "ff", applies: true, pane: ["draft"], unrecordedVersion: "2.1.300" },
      { readiness: ["idle", "idle", "unknown"] })).detail).toBe("not restarted: unknown when the wait ended (unknown means not seen idle)");
    // The banner scrolled away, and the box read empty only once the wait had ended.
    const cleared: Seat = { fingerprint: "fc", applies: true, pane: ["draft", "idle"], unrecordedVersion: "2.1.300" };
    expect((await waited("gamma", 60, cleared, { onPane: () => { if (cleared.pane!.length === 2) cleared.paneMs = 60_000; } })).detail)
      .toBe("not restarted: it read idle only after the wait ended");
  });

  // PR #4488 review, round 4 (4813864344): a cancel accepted while a seat's idle reading is under way, or while its pane
  // is read under the lease, starts no restart: the seat stays pending and is recorded as not reached.
  it("idle-only: a cancel accepted during a seat's reading, or its reading under the lease, restarts nothing", async () => {
    for (const during of ["reading", "lease"] as const) {
      fleetRuns.reset(); calls = []; seats = new Map();
      db?.close(); db = createFullTestDb();
      rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"]]);
      seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, readiness: ["idle"], pane: ["idle"] });
      seats.set("b-claude@alpha", { fingerprint: "fb", applies: true, readiness: ["idle"], pane: ["idle"] });
      const planned = await planFleet(deps(), { rigs: ["alpha"], waitForIdle: 60 });
      if (!planned.ok) throw new Error(planned.message);
      const a = seats.get("a-claude@alpha")!;
      // Reading 1 is the plan's and 2 the run's own re-plan; 3 is the run's reading before a's restart.
      if (during === "reading") a.onReading = (n) => { if (n === 3) fleetRuns.cancel(); };
      else a.onPane = () => { fleetRuns.cancel(); };
      const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update", waitForIdle: 60 });
      if (!accepted.ok) throw new Error(accepted.message);
      const run = await fleetRuns.settled(accepted.run.handle);
      expect([during, run!.outcome]).toEqual([during, "cancelled"]);
      expect([during, a.fingerprint]).toEqual([during, "fa"]);
      expect([during, calls.map((c) => c.seat)]).toEqual([during, during === "lease" ? ["a-claude@alpha"] : []]);
      expect([during, Object.fromEntries(run!.results.map((r) => [r.seat, [r.kind, r.detail]]))]).toEqual([during, {
        "a-claude@alpha": ["not_reached", "The run was cancelled before this seat's turn; nothing was done to it."],
        "b-claude@alpha": ["not_reached", "The run was cancelled before this seat's turn; nothing was done to it."] }]);
    }
  });

  // PR #4488 review: the run verifies its own restart. Another restart that lands meanwhile lends it nothing.
  it("a restart of the seat that lands during the run's verify lends the run neither its verdict nor its version", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, since: "a single-seat restart" });
    const planned = await planFleet(deps(), { rigs: ["alpha"] });
    if (!planned.ok) throw new Error(planned.message);
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    if (!accepted.ok) throw new Error(accepted.message);
    const run = await fleetRuns.settled(accepted.run.handle);
    const a = run!.results[0]!;
    expect(a.kind).toBe("restarted");
    expect(a.verify).toBeNull();
    expect(a.versions!.observedAfter).toBeNull();
    expect(a.detail).toContain("isn't available");
  });

  // PR #4488 review (4811130830): the run verifies the node it restarted, not whichever seat holds the name by then.
  it("a seat name that reaches another seat by the run's verify lends the run neither that seat's verdict nor its version", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, nameMoved: true });
    const planned = await planFleet(deps(), { rigs: ["alpha"] });
    if (!planned.ok) throw new Error(planned.message);
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    if (!accepted.ok) throw new Error(accepted.message);
    const run = await fleetRuns.settled(accepted.run.handle);
    const a = run!.results[0]!;
    expect(a.kind).toBe("restarted");
    expect(a.verify).toBeNull();
    expect(a.versions!.observedAfter).toBeNull();
    expect(a.detail).toBe("restarted Its live verification isn't available: the seat's name no longer reaches this seat alone.");
    // Round 4 (4813864360): the verify names exactly the node the plan restarted.
    expect(verifies).toEqual([{ seat: "a-claude@alpha", nodeId: planned.plan.rows[0]!.nodeId }]);
  });

  it("without --wait-for-idle a busy seat is restarted as the single-seat restart does, its activity shown", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"]]);
    let paneReads = 0;
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, activity: "working", readiness: ["running"], pane: ["running"],
      onPane: () => { paneReads += 1; } });
    const planned = await planFleet(deps(), { rigs: ["alpha"] });
    if (!planned.ok) throw new Error(planned.message);
    expect(planned.plan.rows[0]).toMatchObject({ verdict: "would_restart", activity: { state: "working" }, readiness: null });
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    const run = await fleetRuns.settled(accepted.ok ? accepted.run.handle : "");
    expect(run!.results[0]!.kind).toBe("restarted");
    // The check under its lease looks only for a cancel: the pane isn't read, so its activity refuses nothing.
    expect(calls[0]!.idleCheck).toBe(true);
    expect(paneReads).toBe(0);
  });

  it("after a daemon restart, a run is rebuilt only from journals marked with its handle, says what isn't known, and doesn't resume", async () => {
    db = createFullTestDb();
    const r = rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"]]);
    const insert = db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)");
    const nodes = db.prepare("SELECT id FROM nodes WHERE rig_id = ? ORDER BY logical_id").all(r.id) as Array<{ id: string }>;
    const [a, b] = nodes.map((n) => n.id);
    const started = (node: string, seat: string, fleetRun?: string) => insert.run(r.id, node, "seat.restart_in_place_started",
      JSON.stringify({ type: "seat.restart_in_place_started", nodeId: node, sessionName: seat, reason: "update", ...(fleetRun ? { fleetRun } : {}) }));
    const finished = (node: string, seat: string, outcome: string, fleetRun?: string) => insert.run(r.id, node, "seat.restart_in_place_finished",
      JSON.stringify({ type: "seat.restart_in_place_finished", nodeId: node, sessionName: seat, outcome, finishedAt: "t", ...(fleetRun ? { fleetRun } : {}) }));
    started(a!, "a-claude@alpha", "fleet-1"); finished(a!, "a-claude@alpha", "restarted", "fleet-1");
    started(b!, "b-claude@alpha", "fleet-1");
    // A later single-seat restart of a: no handle, so it can't pass for the run's.
    started(a!, "a-claude@alpha"); finished(a!, "a-claude@alpha", "incomplete");
    fleetRuns.reset();
    expect(fleetRuns.view("fleet-1")).toBeNull();
    const view = reconstructFleetRun(db, "fleet-1");
    expect(view).toMatchObject({ reconstructed: true, state: "ended" });
    expect(Object.fromEntries(view!.results.map((x) => [x.seat, x.kind]))).toEqual({ "a-claude@alpha": "restarted", "b-claude@alpha": "native_unknown" });
    expect(view!.results.find((x) => x.seat === "a-claude@alpha")!.detail).toBe("Restarted by this run (from its restart journal).");
    // Either cause is named: a daemon that kept running forgets runs older than the last ones it keeps.
    expect(view!.message).toMatch(/restarted since, or the run is older than the last 20 it keeps/);
    // Said once, in the message: notKnown says only what isn't known.
    expect(view!.notKnown).not.toMatch(/doesn't hold this run/);
    expect(view!.notKnown).toMatch(/^Results for seats that weren't restarted/);
    expect(reconstructFleetRun(db, "fleet-unknown")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("a throw in one seat's restart is that seat's unknown, with its recovery; the run carries on with the others", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, throws: "the lease's database write failed" });
    seats.set("b-claude@alpha", { fingerprint: "fb", applies: true });
    const planned = await planFleet(deps(), { rigs: ["alpha"] });
    if (!planned.ok) throw new Error(planned.message);
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    if (!accepted.ok) throw new Error(accepted.message);
    const run = await fleetRuns.settled(accepted.run.handle);
    expect(run!.outcome).toBe("completed");
    expect(calls.map((c) => c.seat)).toEqual(["a-claude@alpha", "b-claude@alpha"]);
    const a = run!.results.find((r) => r.seat === "a-claude@alpha")!;
    expect(a).toMatchObject({ kind: "native_unknown", recovery: { command: "rig seat restart a-claude@alpha --keep-conversation --plan" } });
    expect(a.detail).toContain("the lease's database write failed");
    expect(a.recovery!.step).toMatch(/lastRestart, with this run's handle/);
    expect(run!.results.find((r) => r.seat === "b-claude@alpha")!.kind).toBe("restarted");
  });

  it("a cancelled run's digest applied again: the plan changed, so nothing restarts twice", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"]]);
    let release!: () => void;
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, hold: new Promise<void>((r) => { release = r; }) });
    seats.set("b-claude@alpha", { fingerprint: "fb", applies: true });
    const planned = await planFleet(deps(), { rigs: ["alpha"] });
    if (!planned.ok) throw new Error(planned.message);
    const first = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    if (!first.ok) throw new Error(first.message);
    await new Promise((r) => setTimeout(r, 10));
    fleetRuns.cancel(first.run.handle);
    release();
    expect((await fleetRuns.settled(first.run.handle))!.outcome).toBe("cancelled");
    const again = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    if (!again.ok) throw new Error(again.message);
    expect(again.following).toBe(false);
    expect((await fleetRuns.settled(again.run.handle))!.outcome).toBe("plan_changed");
    expect(calls.map((c) => c.seat)).toEqual(["a-claude@alpha"]);
  });

  it("a seat whose name now names another seat too gets no command that wouldn't reach it, in the plan and the run", async () => {
    db = createFullTestDb();
    rig("alpha", [["a.claude", "claude-code"], ["b.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true, refuse: "seat_name_shared" });
    seats.set("b-claude@alpha", { fingerprint: "fb", applies: true });
    const planned = await planFleet(deps(), { rigs: ["alpha"] });
    if (!planned.ok) throw new Error(planned.message);
    const row = planned.plan.rows.find((r) => r.seat === "a-claude@alpha")!;
    expect(row).toMatchObject({ verdict: "refused", singleSeatCommand: null, refusal: { code: "seat_name_shared", guidance: expect.stringMatching(/No single-seat command reaches this seat/) } });
    const accepted = fleetRuns.accept(deps(), { rigs: ["alpha"], digest: planned.plan.digest, reason: "update" });
    const run = await fleetRuns.settled(accepted.ok ? accepted.run.handle : "");
    const a = run!.results.find((r) => r.seat === "a-claude@alpha")!;
    expect(a.kind).toBe("refused");
    expect(a.recovery).toEqual({ step: expect.stringMatching(/No single-seat command reaches this seat/) });
    expect(a.recovery!.step).toContain("restart it with rig seat restart <seat> --keep-conversation --reason <text>.");
  });

  // PR #4488 review, round 4 (4813864334): the suggested apply names the rigs the plan selected by id, in order, so a name
  // two rigs share doesn't make the apply refuse what the preview selected. An all-rigs preview keeps --all-rigs.
  it("the suggested apply selects the plan's rigs by id, in order, and plans the same digest", async () => {
    db = createFullTestDb();
    const first = rig("alpha", [["a.claude", "claude-code"]]);
    const twin = rig("alpha", [["b.claude", "claude-code"]]);
    const beta = rig("beta", [["c.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true });
    seats.set("b-claude@alpha", { fingerprint: "fb", applies: true });
    seats.set("c-claude@beta", { fingerprint: "fc", applies: true });
    const planned = await planFleet(deps(), { rigs: [beta.id, twin.id] });
    if (!planned.ok) throw new Error(planned.message);
    expect(planned.plan.suggestedApply).toBe(
      `rig seat restart --rig ${beta.id} --rig ${twin.id} --keep-conversation --apply ${planned.plan.digest} --reason <text>`);
    const rigs = [...planned.plan.suggestedApply.matchAll(/--rig (\S+)/g)].map((m) => m[1]!);
    const again = await planFleet(deps(), { rigs });
    expect(again.ok && again.plan.digest).toBe(planned.plan.digest);
    expect(first.id).not.toBe(twin.id);
    const all = await planFleet(deps(), { allRigs: true });
    expect(all.ok && all.plan.suggestedApply).toMatch(/^rig seat restart --all-rigs --keep-conversation --apply /);
  });

  it("an archived rig isn't selected by its id any more than by its name", async () => {
    db = createFullTestDb();
    const archived = rig("alpha", [["a.claude", "claude-code"]]);
    seats.set("a-claude@alpha", { fingerprint: "fa", applies: true });
    expect(await planFleet(deps(), { rigs: [archived.id] })).toMatchObject({ ok: true });
    db.prepare("UPDATE rigs SET archived_at = datetime('now') WHERE id = ?").run(archived.id);
    expect(await planFleet(deps(), { rigs: [archived.id] })).toMatchObject({ ok: false, code: "unknown_rig" });
    expect(await planFleet(deps(), { rigs: ["alpha"] })).toMatchObject({ ok: false, code: "unknown_rig" });
  });
});
