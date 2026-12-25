// #3766 fleet form of `rig seat restart`: what it posts, what it prints, how it follows a run, and its exit codes. The
// daemon side is packages/daemon/test/claude-fleet-restart.test.ts.
import { describe, it, expect, vi, afterEach } from "vitest";
import { Command } from "commander";
import { createRequire } from "node:module";
import { seatCommand } from "../src/commands/seat.js";
import { runFleetRestart } from "../src/commands/seat-fleet-restart.js";
import { DaemonTimeoutError, type DaemonClient } from "../src/client.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

const require = createRequire(import.meta.url);

function lifecycleDeps(): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => p === STATE_FILE
      ? JSON.stringify({ pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-04-20T00:00:00Z" } as DaemonState) : null),
    writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn((p: string) => p === STATE_FILE), mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
  };
}

type Call = { method: "get" | "post"; path: string; body?: unknown };
type Answer = { status: number; data: unknown } | Error;

/** A daemon double: each path answers from its own list, the last answer repeating. */
function daemon(answers: Record<string, Answer[]>) {
  const calls: Call[] = [];
  const answer = async (method: "get" | "post", path: string, body?: unknown) => {
    calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
    const list = answers[path] ?? [{ status: 404, data: { ok: false, code: "no_route", message: path } }];
    const next = list.length > 1 ? list.shift()! : list[0]!;
    if (next instanceof Error) throw next;
    return next;
  };
  const client = { get: vi.fn((path: string) => answer("get", path)), post: vi.fn((path: string, body: unknown) => answer("post", path, body)) };
  const deps: StatusDeps = { lifecycleDeps: lifecycleDeps(), clientFactory: () => client as unknown as ReturnType<StatusDeps["clientFactory"]> };
  return { calls, client: client as unknown as DaemonClient, deps };
}

function command(deps: StatusDeps): Command {
  const program = new Command();
  program.addCommand(seatCommand(deps));
  const exitOverride = (cmd: Command) => { cmd.exitOverride(); for (const sub of cmd.commands) exitOverride(sub as Command); };
  exitOverride(program);
  return program;
}

async function capture(fn: () => Promise<unknown>): Promise<{ out: string; err: string; exitCode: number | undefined }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const before = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });
  try { await fn(); } finally { vi.restoreAllMocks(); }
  const exitCode = process.exitCode;
  process.exitCode = before;
  return { out: logs.join("\n"), err: errors.join("\n"), exitCode };
}

const plan = {
  digest: "abc123def456", selection: "Claude Code only, in alpha", waitForIdle: null,
  rows: [
    { seat: "a@alpha", rigName: "alpha", verdict: "would_restart", reasons: ["version 2.1.1 → 2.1.5"], unknown: [], refusal: null,
      versions: { runningBefore: "2.1.1", target: "2.1.5" }, activity: { state: "working" }, readiness: null, childProcesses: [], singleSeatCommand: "x",
      lastRestart: { outcome: "restarted", finishedAt: "t", fleetRun: "fleet-0" } },
    { seat: "me@alpha", rigName: "alpha", verdict: "not_included", reasons: [], unknown: [], refusal: null, versions: null, activity: null,
      readiness: null, childProcesses: [], singleSeatCommand: "rig seat restart me@alpha --keep-conversation --reason <text>" },
  ],
  caller: { note: "me@alpha runs this command, so it's left out" }, notes: ["Claude Code only: no --runtime given."], runs: [],
  suggestedApply: "rig seat restart --rig alpha --keep-conversation --apply abc123def456 --reason <text>",
};

const run = (state: string, results: unknown[], extra: Record<string, unknown> = {}) => ({ status: 200, data: { ok: true, run: {
  handle: "fleet-1", digest: "abc123def456", state, current: state === "ended" ? null : { seat: "a@alpha", doing: "restarting" },
  results, outcome: state === "ended" ? "completed" : null, message: state === "ended" ? "done" : "running", ...extra } } });

afterEach(() => { delete process.env["OPENRIG_SESSION_NAME"]; });

describe("rig seat restart, fleet form (#3766)", () => {
  it("plans: posts the selection with the calling seat, omits an unasked runtime, and prints each row and the apply", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "me@alpha";
    const d = daemon({ "/api/seat/restart-fleet-plan": [{ status: 200, data: { ok: true, plan } }] });
    const { out, exitCode } = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--rig", "alpha", "--keep-conversation"]));
    expect(d.calls).toEqual([{ method: "post", path: "/api/seat/restart-fleet-plan", body: { rigs: ["alpha"], allRigs: false, caller: "me@alpha" } }]);
    expect(out).toContain("digest abc123def456: Claude Code only, in alpha");
    expect(out).toContain("a@alpha  would restart: version 2.1.1 → 2.1.5  [activity working, last restart restarted in run fleet-0]");
    expect(out).toContain("not included: runs this command; on its own: rig seat restart me@alpha --keep-conversation");
    expect(out).toContain("--wait-for-idle 1800");
    expect(exitCode).toBeUndefined();
  });

  it("passes --runtime, --all-rigs and --wait-for-idle as given", async () => {
    const d = daemon({ "/api/seat/restart-fleet-plan": [{ status: 200, data: { ok: true, plan } }] });
    await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--all-rigs", "--runtime", "claude-code", "--wait-for-idle", "1800", "--keep-conversation", "--json"]));
    expect(d.calls[0]!.body).toEqual({ rigs: [], allRigs: true, runtime: "claude-code", waitForIdle: 1800 });
  });

  it("a refused runtime prints the daemon's not supported message and exits 1", async () => {
    const d = daemon({ "/api/seat/restart-fleet-plan": [{ status: 400, data: { ok: false, code: "runtime_not_supported", message: "The fleet restart supports Claude Code seats only; codex seats were not restarted or checked." } }] });
    const { err, exitCode } = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--rig", "alpha", "--runtime", "codex", "--keep-conversation"]));
    expect(err).toContain("not restarted or checked");
    expect(exitCode).toBe(1);
  });

  it("applies, then follows the run: each result as it lands, exit 0 when every seat ended well", async () => {
    const d = daemon({
      "/api/seat/restart-fleet": [{ status: 202, data: { ok: true, following: false, run: { handle: "fleet-1", state: "running", message: "Accepted." } } }],
      "/api/seat/restart-fleet/fleet-1": [run("running", []), run("ended", [
        { seat: "a@alpha", kind: "restarted", detail: "Restarted.", versions: { runningBefore: "2.1.1", target: "2.1.5", observedAfter: "2.1.5" }, verify: { cutover: "verified", conversation: "same" } },
        { seat: "me@alpha", kind: "not_included", detail: "Left out." }])],
    });
    const { out, exitCode } = await capture(() => runFleetRestart({ rig: ["alpha"], apply: "abc123def456", reason: "update" }, { client: d.client, caller: null, pollMs: 1 }));
    expect(d.calls[0]).toEqual({ method: "post", path: "/api/seat/restart-fleet", body: { rigs: ["alpha"], allRigs: false, digest: "abc123def456", reason: "update" } });
    expect(out).toContain("Accepted as run fleet-1.");
    expect(out).toContain("Ctrl-C ends the following, not the run. Follow again: rig seat restart --follow fleet-1. Cancel: rig seat restart --cancel fleet-1.");
    expect(out).toContain("a@alpha: restarted (2.1.1 → 2.1.5); cutover verified, conversation same.");
    expect(out).toContain("Run fleet-1 completed");
    expect(exitCode).toBe(0);
  });

  it("an unknown or a seat left waiting exits 1, with the recovery printed", async () => {
    const d = daemon({ "/api/seat/restart-fleet/fleet-1": [run("ended", [
      { seat: "a@alpha", kind: "native_unknown", detail: "Unknown.", recovery: { step: "Check the pane.", command: "claude --resume x" } }])] });
    const { out, exitCode } = await capture(() => runFleetRestart({ follow: "fleet-1" }, { client: d.client, caller: null, pollMs: 1 }));
    expect(out).toContain("Next: Check the pane.");
    expect(out).toContain("Command: claude --resume x");
    expect(exitCode).toBe(1);
  });

  it("Ctrl-C ends the following, not the run: nothing is cancelled, and it says how to follow again", async () => {
    const d = daemon({ "/api/seat/restart-fleet/fleet-1": [run("running", [])] });
    const controller = new AbortController();
    const following = capture(() => runFleetRestart({ follow: "fleet-1" }, { client: d.client, caller: null, pollMs: 50, signal: controller.signal }));
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    const { out, exitCode } = await following;
    expect(out).toContain("Stopped following; run fleet-1 goes on in the daemon");
    expect(d.calls.every((c) => c.method === "get")).toBe(true);
    // The run's result isn't known yet, so not 0 (every seat ended well): 130, Ctrl-C's usual code.
    expect(exitCode).toBe(130);
  });

  it("a lost reply to the apply, with the daemon not answering after: says not to apply again, and doesn't resend it", async () => {
    const d = daemon({ "/api/seat/restart-fleet": [new DaemonTimeoutError("timeout")] });
    const { err, exitCode } = await capture(() => runFleetRestart({ rig: ["alpha"], apply: "abc123def456", reason: "update" }, { client: d.client, caller: null }));
    expect(err).toContain("may have been accepted");
    expect(err).toContain("Don't apply again");
    expect(d.calls.filter((c) => c.path === "/api/seat/restart-fleet")).toHaveLength(1);
    expect(exitCode).toBe(1);
  });

  it("a lost reply to the apply follows the run the daemon holds for this digest; it never applies again", async () => {
    const d = daemon({
      "/api/seat/restart-fleet": [new DaemonTimeoutError("timeout")],
      "/api/seat/restart-fleet-plan": [{ status: 200, data: { ok: true, plan: { ...plan, runs: [
        { handle: "fleet-other", digest: "000000000000", state: "running" }, { handle: "fleet-1", digest: "abc123def456", state: "waiting" }] } } }],
      "/api/seat/restart-fleet/fleet-1": [run("ended", [{ seat: "a@alpha", kind: "restarted", detail: "Restarted." }])],
    });
    const { out, exitCode } = await capture(() => runFleetRestart({ rig: ["alpha"], apply: "abc123def456", reason: "update" }, { client: d.client, caller: null, pollMs: 1 }));
    expect(d.calls.map((c) => [c.method, c.path])).toEqual([
      ["post", "/api/seat/restart-fleet"], ["post", "/api/seat/restart-fleet-plan"], ["get", "/api/seat/restart-fleet/fleet-1"]]);
    expect(d.calls[1]!.body).toEqual({ rigs: ["alpha"], allRigs: false });
    expect(out).toContain("holds run fleet-1 for this plan (waiting); following it, not applying again");
    expect(out).toContain("Run fleet-1 completed");
    expect(exitCode).toBe(0);
  });

  it("a lost reply to the apply, and no run for this digest: it may have ended, and how to check", async () => {
    const d = daemon({
      "/api/seat/restart-fleet": [new DaemonTimeoutError("timeout")],
      "/api/seat/restart-fleet-plan": [{ status: 200, data: { ok: true, plan: { ...plan, runs: [{ handle: "fleet-other", digest: "000000000000", state: "running" }] } } }],
    });
    const { err, exitCode } = await capture(() => runFleetRestart({ rig: ["alpha"], apply: "abc123def456", reason: "update" }, { client: d.client, caller: null, pollMs: 1 }));
    expect(err).toContain("Don't apply again");
    expect(err).toContain("it wasn't accepted, or it has already ended");
    expect(err).toContain("rig seat restart --follow <handle>");
    expect(d.calls.filter((c) => c.path === "/api/seat/restart-fleet")).toHaveLength(1);
    expect(d.calls.some((c) => c.method === "get")).toBe(false);
    expect(exitCode).toBe(1);
  });

  it("following with the daemon down says the following was lost and how to follow again", async () => {
    const d = daemon({ "/api/seat/restart-fleet/fleet-1": [new Error("connect ECONNREFUSED 127.0.0.1:7433")] });
    const { err, exitCode } = await capture(() => runFleetRestart({ follow: "fleet-1" }, { client: d.client, caller: null, pollMs: 1 }));
    expect(err).toContain("Lost the daemon while following run fleet-1");
    expect(err).toContain("Follow again: rig seat restart --follow fleet-1");
    expect(exitCode).toBe(1);
  });

  it("cancel posts the run it names; follow and cancel need no --keep-conversation, every other form does", async () => {
    const d = daemon({ "/api/seat/restart-fleet-cancel": [{ status: 200, data: { ok: true, run: { handle: "fleet-1", message: "Cancel requested." } } }],
      "/api/seat/restart-fleet/fleet-1": [run("ended", [])] });
    await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--cancel", "fleet-1"]));
    expect(d.calls.map((c) => c.body)).toEqual([{ handle: "fleet-1" }]);
    const followed = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--follow", "fleet-1"]));
    expect(followed.out).toContain("Run fleet-1 completed");
    for (const args of [["dev@r", "--plan"], ["dev@r", "--reason", "r"], ["--rig", "alpha"], ["--rig", "alpha", "--apply", "abc123def456", "--reason", "r"]]) {
      const refused = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", ...args]));
      expect(refused, args.join(" ")).toMatchObject({ exitCode: 1 });
      expect(refused.err).toContain("rig seat restart takes --keep-conversation");
    }
    expect(d.calls.map((c) => c.path)).toEqual(["/api/seat/restart-fleet-cancel", "/api/seat/restart-fleet/fleet-1"]);
  });

  // The team permission hook allows a lifecycle command carrying its read flag, giving each option it doesn't list a
  // value. So `--plan` beside an apply or a cancel reads to the hook as a preview: the fleet form must not act on it.
  it("a command the permission hook allows as a --plan preview never applies or cancels", async () => {
    const { decide } = require("../../daemon/assets/claude-team-permissions.cjs");
    const p = require("../../daemon/assets/claude-permission-policies.cjs");
    const policy = { allow: p.TEAM_CLAUDE_ALLOW, ask: p.TEAM_CLAUDE_ASK };
    const d = daemon({});
    for (const args of [
      ["--rig", "alpha", "--keep-conversation", "--apply", "abc123def456", "--reason", "r", "--plan"],
      ["--all-rigs", "--keep-conversation", "--plan", "--apply", "abc123def456", "--reason", "r"],
      ["--cancel", "fleet-1", "--keep-conversation", "--plan"],
    ]) {
      expect(decide(["rig", "seat", "restart", ...args].join(" "), policy), args.join(" ")).toBe("allow");
      const out = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", ...args]));
      expect(out, args.join(" ")).toMatchObject({ exitCode: 1 });
      expect(out.err).toContain("--plan only previews");
    }
    expect(d.calls).toEqual([]);
  });

  it("refuses a seat together with a rig selection, no selection at all, an apply without a reason, and --detach without --apply", async () => {
    const d = daemon({});
    const both = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "a@alpha", "--rig", "alpha", "--keep-conversation"]));
    expect(both).toMatchObject({ exitCode: 1 });
    expect(both.err).toContain("not both");
    const none = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--keep-conversation"]));
    expect(none.err).toContain("Name the seat to restart");
    const noReason = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--rig", "alpha", "--apply", "abc123def456", "--keep-conversation"]));
    expect(noReason.err).toContain("requires --reason");
    const detachAlone = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--rig", "alpha", "--keep-conversation", "--detach"]));
    expect(detachAlone).toMatchObject({ exitCode: 1 });
    expect(detachAlone.err).toContain("--detach goes with --apply");
    expect(d.calls).toEqual([]);
  });

  // PR #4488 review: a wait too large for a number would be sent as JSON null (no wait), and a blank handle would reach
  // the daemon as no handle, which cancels whichever run is active.
  it("refuses a wait that isn't a safe whole number and a blank cancel handle, sending nothing", async () => {
    const d = daemon({});
    for (const wait of ["1" + "0".repeat(309), "9007199254740993"]) {
      const out = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--rig", "alpha", "--keep-conversation", "--wait-for-idle", wait]));
      expect(out, wait.slice(0, 20)).toMatchObject({ exitCode: 1 });
      expect(out.err).toContain("--wait-for-idle takes a whole number of seconds above 0");
    }
    for (const handle of ["", "  "]) {
      const out = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--cancel", handle]));
      expect(out, JSON.stringify(handle)).toMatchObject({ exitCode: 1 });
      expect(out.err).toContain("--cancel takes the run's handle");
    }
    expect(d.calls).toEqual([]);
  });

  // PR #4488 review, round 4 (4813864317): with --json, a stopped daemon answers in JSON, as the single-seat form does.
  it("with --json and the daemon stopped, the fleet form prints the guard's JSON on stdout and sends nothing", async () => {
    const d = daemon({});
    // Stopped: no daemon.json, and the health probe is refused.
    d.deps.lifecycleDeps.exists = vi.fn(() => false);
    d.deps.lifecycleDeps.readFile = vi.fn(() => null);
    d.deps.lifecycleDeps.fetch = vi.fn(async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); });
    const { out, err, exitCode } = await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "--rig", "alpha", "--keep-conversation", "--json"]));
    expect(JSON.parse(out)).toMatchObject({ ok: false, error: { code: "daemon_not_running", outcome: "not_delivered" } });
    expect(err).toBe("");
    expect(exitCode).toBe(1);
    expect(d.calls).toEqual([]);
  });

  it("the single-seat command is unchanged: a seat's plan still goes to restart-plan", async () => {
    const d = daemon({ "/api/seat/restart-plan/dev%40r": [{ status: 409, data: { ok: false, code: "no_session", message: "no session" } }] });
    await capture(() => command(d.deps).parseAsync(["node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan"]));
    expect(d.calls).toEqual([{ method: "post", path: "/api/seat/restart-plan/dev%40r", body: {} }]);
  });
});
