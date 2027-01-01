// `rig daemon start` against a daemon that is already running: when its team couldn't start because no coding agent was
// signed in when it started (kernel_state auth_blocked), it asks that daemon to start the team (POST /api/kernel/boot)
// instead of failing on "already running". Any other running daemon gets today's answer, unchanged.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { daemonCommand } from "../src/commands/daemon.js";
import { CLI_VERSION } from "../src/version.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";

vi.mock("../src/system-preflight.js", () => ({ SystemPreflight: class { run = async () => ({ ready: true, checks: [] }); }, quietPreflightExec: async () => "" }));

const PID = 4242;
let home: string;
let server: Server;
let port: number;
let logs: string[];
let errors: string[];
let kernel: { kernel_state: string; detail?: string | null; sign_in_unconfirmed?: string };
let boot: { status: number; body: Record<string, unknown> };
/** Later answers, in order, after the first: the kernel status the wait reads, and the boot's next answers (the last repeats). */
let laterKernel: Array<{ kernel_state: string; detail?: string | null; sign_in_unconfirmed?: string }>;
let laterBoot: Array<{ status: number; body: Record<string, unknown> }>;
let requests: Array<{ method: string; path: string; authorization?: string }>;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "daemon-start-kernel-boot-"));
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "");
  logs = [];
  errors = [];
  requests = [];
  kernel = { kernel_state: "auth_blocked", detail: "Error: Kernel rig cannot boot — no AI runtime is authenticated." };
  boot = { status: 200, body: { started: true, kernel_state: "booting", detail: null } };
  laterKernel = [];
  laterBoot = [];
  // The running daemon: its kernel status, and the boot again.
  server = createServer((req: IncomingMessage, res) => {
    requests.push({ method: req.method ?? "", path: req.url ?? "", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) });
    req.resume();
    req.on("end", () => {
      const answer = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.method === "GET" && req.url === "/api/kernel/status") {
        const now = kernel;
        if (laterKernel.length > 0) kernel = laterKernel.length > 1 ? laterKernel.shift()! : laterKernel[0]!;
        return answer(200, { agents: [], variant: null, ...now });
      }
      if (req.method === "POST" && req.url === "/api/kernel/boot") {
        const now = boot;
        if (laterBoot.length > 0) boot = laterBoot.length > 1 ? laterBoot.shift()! : laterBoot[0]!;
        return answer(now.status, now.body);
      }
      return answer(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
  process.exitCode = undefined;
});

/** This home's daemon.json names a live daemon on the stub's port, and its health probe answers: it's running. */
function runningDeps(): LifecycleDeps {
  const state = JSON.stringify({ pid: PID, port, host: "127.0.0.1", db: "fixture.db", startedAt: "2026-12-20T00:00:00Z" });
  return {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => { throw new Error("a running daemon is never started again"); }),
    // This install's own version: the start's version read finds nothing to say; these tests are about the team start.
    fetch: vi.fn(async () => ({ ok: true, json: async () => ({ pid: PID, semver: CLI_VERSION.split(" ")[0] }) })),
    isPortOccupied: vi.fn(async () => true),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => p === STATE_FILE ? state : null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

async function start(...args: string[]) {
  const deps = runningDeps();
  await daemonCommand(deps).parseAsync(["start", ...args], { from: "user" });
  expect(deps.spawn).not.toHaveBeenCalled();
  return requests.filter((r) => r.path === "/api/kernel/boot");
}

const ALREADY_RUNNING = () => `Daemon already running (pid ${PID} on port ${port})`;

it("an auth-blocked team: asks the running daemon to start it, and says it's starting", async () => {
  const boots = await start();
  expect(boots).toEqual([{ method: "POST", path: "/api/kernel/boot" }]);
  expect(logs).toEqual([
    `${ALREADY_RUNNING()}. Its team didn't start earlier because no coding agent was signed in; it's starting now.`,
    "See how it's going with: rig status",
  ]);
  expect(errors).toEqual([]);
  expect(process.exitCode).toBeUndefined();
});

it("sends the terminal credential with the request, as the startup writes do", async () => {
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "terminal-token");
  const boots = await start();
  expect(boots).toEqual([{ method: "POST", path: "/api/kernel/boot", authorization: "Bearer terminal-token" }]);
});

it("still nobody signed in: says Core's reason and fails", async () => {
  boot = { status: 200, body: { started: true, kernel_state: "auth_blocked", detail: "Error: Kernel rig cannot boot — no AI runtime is authenticated.\nFix: Run `claude auth login`" } };
  await start();
  expect(errors).toEqual([`${ALREADY_RUNNING()}. Its team still can't start:\nError: Kernel rig cannot boot — no AI runtime is authenticated.\nFix: Run \`claude auth login\``]);
  expect(process.exitCode).toBe(1);
});

it("a daemon older than this rig, with no such request: says to restart it", async () => {
  boot = { status: 404, body: { error: "not found" } };
  await start();
  expect(errors).toEqual([`${ALREADY_RUNNING()}. Its team didn't start because no coding agent was signed in, and this daemon is older than this rig, so it can't start the team while it runs. Restart it with: rig daemon restart`]);
  expect(process.exitCode).toBe(1);
});

it.each(["ready", "booting", "partial_ready", "skipped", "spec_missing", "bootstrap_failed"])("a %s kernel: today's answer, and nothing is asked", async (state) => {
  kernel = { kernel_state: state, detail: null };
  expect(await start()).toEqual([]);
  expect(errors).toEqual([ALREADY_RUNNING()]);
  expect(logs).toEqual([]);
  expect(process.exitCode).toBe(1);
});

it("--no-kernel: today's answer, and nothing is asked", async () => {
  expect(await start("--no-kernel")).toEqual([]);
  expect(requests).toEqual([]);
  expect(errors).toEqual([ALREADY_RUNNING()]);
  expect(process.exitCode).toBe(1);
});

// Another start or setup holds the daemon's kernel lock (its 409): that isn't the team starting.
const BUSY = { status: 409, body: { ok: false, code: "operation_in_progress", message: "This operation is already running. Refresh to reconcile its result." } };

it("another start or setup holds it off: says so, never that the team is starting, and keeps exit 1", async () => {
  boot = BUSY;
  expect(await start()).toHaveLength(1);
  expect(errors).toEqual([`${ALREADY_RUNNING()}. Its team didn't start because no coding agent was signed in, and another start or setup of it is in progress, so this didn't ask again. Check on it with: rig status`]);
  expect(logs.join("\n")).not.toMatch(/starting now/);
  expect(process.exitCode).toBe(1);
});

it("--wait-for-kernel waits out another start holding it off, then follows the kernel to ready", async () => {
  boot = BUSY;
  laterBoot = [{ status: 200, body: { started: false, kernel_state: "booting", detail: null } }];
  laterKernel = [{ kernel_state: "ready", detail: null }];
  const boots = await start("--wait-for-kernel", "--wait-for-kernel-ms", "10000");
  expect(boots.length).toBeGreaterThanOrEqual(2);
  expect(logs).toEqual([
    `${ALREADY_RUNNING()}. Its team didn't start earlier because no coding agent was signed in; it's starting now.`,
    "Kernel ready; variant=(none)",
  ]);
  expect(errors).toEqual([]);
  expect(process.exitCode).toBeUndefined();
});

it("--wait-for-kernel: a team it starts with Claude's sign-in unconfirmed reads as started, not ready, as a fresh start's does", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  laterKernel = [{ kernel_state: "ready", detail: null, sign_in_unconfirmed: note }];
  await start("--wait-for-kernel", "--wait-for-kernel-ms", "10000");
  expect(logs).toEqual(expect.arrayContaining([
    `${ALREADY_RUNNING()}. Its team didn't start earlier because no coding agent was signed in; it's starting now.`,
    "Kernel started, but its Claude seats' sign-in isn't confirmed (kernel_state=ready); variant=(none)",
    `  ${note}`,
  ]));
  expect(logs).not.toContain("Kernel ready; variant=(none)");
  expect(process.exitCode).toBeUndefined();
});

it("--wait-for-kernel waits out another start holding it off, and reports the kernel failing to start", async () => {
  boot = BUSY;
  laterBoot = [{ status: 200, body: { started: false, kernel_state: "booting", detail: null } }];
  laterKernel = [{ kernel_state: "bootstrap_failed", detail: "fixture: a seat failed" }];
  await start("--wait-for-kernel", "--wait-for-kernel-ms", "10000");
  expect(errors.join("\n")).toContain("Error: kernel failed to start.\nReason: kernel_state=bootstrap_failed; fixture: a seat failed");
  expect(process.exitCode).toBe(1);
});

it("--wait-for-kernel while another start holds it off past the wait: says the outcome isn't known", async () => {
  boot = BUSY;
  const boots = await start("--wait-for-kernel", "--wait-for-kernel-ms", "1200");
  expect(boots.length).toBeGreaterThanOrEqual(2);
  expect(errors).toEqual([`${ALREADY_RUNNING()}. Another start or setup of its team was still in progress when the wait ended, so whether the team starts isn't known. Check on it with: rig status`]);
  expect(process.exitCode).toBe(1);
});

it("an answer with no kernel state: says whether the team is starting isn't known, exit 1", async () => {
  boot = { status: 200, body: {} };
  await start();
  expect(errors).toEqual([`${ALREADY_RUNNING()}. It was asked to start its team, but its answer didn't give the kernel's state, so whether the team is starting isn't known. Check on it with: rig status`]);
  expect(logs).toEqual([]);
  expect(process.exitCode).toBe(1);
});

it("--wait-for-kernel with an answer that has no kernel state: waits for the kernel's own state", async () => {
  boot = { status: 200, body: {} };
  laterKernel = [{ kernel_state: "ready", detail: null }];
  await start("--wait-for-kernel", "--wait-for-kernel-ms", "10000");
  expect(logs).toEqual([
    `${ALREADY_RUNNING()}. It was asked to start its team, but its answer didn't give the kernel's state; waiting for it.`,
    "Kernel ready; variant=(none)",
  ]);
  expect(process.exitCode).toBeUndefined();
});

it.each([["--port", "7500"], ["--db", "other.sqlite"]])("a start that asks for another daemon (%s %s): today's answer, and the running daemon's team isn't asked to start", async (flag, value) => {
  expect(await start(flag, value)).toEqual([]);
  expect(errors).toContain(ALREADY_RUNNING());
  expect(logs.filter((line) => /starting now/.test(line))).toEqual([]);
  expect(process.exitCode).toBe(1);
});
