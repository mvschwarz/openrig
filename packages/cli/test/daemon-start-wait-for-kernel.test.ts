import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { waitForKernelReady, type KernelReadyResult } from "../src/daemon-lifecycle.js";
import { daemonCommand } from "../src/commands/daemon.js";
import { checkKernelAttention } from "../src/seat-attention.js";

vi.mock("../src/daemon-lifecycle.js", async (original) => {
  const actual = await original<typeof import("../src/daemon-lifecycle.js")>();
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "stopped" })),
    startDaemon: vi.fn(async () => ({ pid: 4242, port: 7433, host: "127.0.0.1" })),
    waitForKernelReady: vi.fn(),
    // The start reports its Studio after the daemon binds; no daemon runs here, so these cases see none configured.
    waitForStudioReady: vi.fn(async () => ({ state: "not-configured" as const })),
  };
});
// The held-seat read goes to the daemon this start reports; never a real one from a test.
vi.mock("../src/seat-attention.js", async (original) => ({
  ...await original<typeof import("../src/seat-attention.js")>(),
  checkKernelAttention: vi.fn(async () => ({ attention: [], unknown: [] })),
}));
vi.mock("../src/system-preflight.js", () => ({ SystemPreflight: class { run = async () => ({ ready: true, checks: [] }); }, quietPreflightExec: async () => "" }));
let home: string;
let errors: string[];
let logs: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "daemon-start-wait-for-kernel-"));
  vi.stubEnv("OPENRIG_HOME", home);
  errors = [];
  logs = [];
  vi.mocked(checkKernelAttention).mockReset().mockResolvedValue({ attention: [], unknown: [] });
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); process.exitCode = undefined; });

async function startWaiting(result: Partial<KernelReadyResult>) {
  vi.mocked(waitForKernelReady).mockResolvedValue({ ok: false, kernelState: null, variant: null, detail: null, ...result });
  await daemonCommand({} as never).parseAsync(["start", "--wait-for-kernel"], { from: "user" });
  return errors.join("\n");
}

it("a kernel already down before this start: says so and how to bring it back, not a timeout or an auth fix", async () => {
  const out = await startWaiting({ kernelState: "skipped",
    detail: "kernel rig already managed; it was already down before this daemon start, so it was not restored. Bring it back with: rig up kernel --existing" });
  expect(out).toContain("Kernel auto-boot skipped: kernel rig already managed; it was already down before this daemon start");
  expect(out).toContain("rig up kernel --existing");
  expect(out).not.toContain("did not reach ready");
  expect(out).not.toContain("auth status");
  expect(process.exitCode).toBe(1);
});

it("a kernel skipped on purpose: names the opt-out, not a timeout or an auth fix", async () => {
  const out = await startWaiting({ kernelState: "skipped", detail: "OPENRIG_NO_KERNEL=1" });
  expect(out).toContain("Kernel auto-boot skipped (--no-kernel or test mode)");
  expect(out).not.toContain("did not reach ready");
  expect(out).not.toContain("auth status");
  expect(process.exitCode).toBe(1);
});

it("reports a degraded kernel as not ready", async () => {
  const out = await startWaiting({ kernelState: "degraded" });
  expect(out).toContain("did not reach ready");
  expect(out).toContain("kernel_state=degraded");
});

it.each(["auth_blocked", "spec_missing", "bootstrap_failed"])("reports the observed %s failure without claiming the wait expired", async kernelState => {
  const out = await startWaiting({ kernelState, detail: "fixture detail" });
  expect(out).toContain("Error: kernel failed to start.");
  expect(out).toContain(`kernel_state=${kernelState}; fixture detail`);
  expect(out).not.toContain("60000ms");
  expect(process.exitCode).toBe(1);
});

it("a kernel still booting at the deadline keeps the timeout and its fix", async () => {
  const out = await startWaiting({ kernelState: "booting" });
  expect(out).toContain("Error: kernel did not reach ready / partial_ready within 60000ms.");
  expect(out).toContain("Reason: kernel_state=booting");
  expect(out).toContain("Fix: inspect `rig ps --rig kernel` for stalled agents");
  expect(process.exitCode).toBe(1);
});

it("a partial_ready kernel names the seat that needs attention and why, and any it couldn't check (D#52)", async () => {
  vi.mocked(checkKernelAttention).mockResolvedValue({
    attention: [{ seat: "advisor-lead@kernel", reason: "Startup requires attention: Login expired · Please run /login", waitingOnPerson: false }],
    unknown: [{ seat: "queue-worker@kernel", why: "not in kernel's seats on this daemon" }] });
  await startWaiting({ ok: true, kernelState: "partial_ready", variant: "claude-only" });
  expect(logs).toContain("Kernel partial_ready; variant=claude-only");
  expect(logs).toContain("  advisor-lead@kernel needs attention: Startup requires attention: Login expired · Please run /login. Look at it with: rig capture advisor-lead@kernel");
  expect(logs).toContain("  Couldn't check whether queue-worker@kernel needs attention: not in kernel's seats on this daemon.");
  expect(process.exitCode).toBeUndefined();
});

// #5275: every seat started and none was signed in. "Ready" would tell the person the seats can help, so the kernel reads as
// started, each Claude seat's sign-in is listed, and the exit status stays 0 (the wait was for the kernel to start).
it("a kernel whose Claude sign-in wasn't confirmed reads as started, not ready, and lists each Claude seat's sign-in", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  vi.mocked(checkKernelAttention).mockResolvedValue({
    attention: [{ seat: "operator-agent@kernel", reason: "provider_auth_error (authentication_failed)", waitingOnPerson: false }],
    unknown: [],
    signIn: { note, seats: ["advisor-lead@kernel", "operator-agent@kernel"], confirmed: [], unconfirmed: ["advisor-lead@kernel"],
      signedOut: ["operator-agent@kernel"] } });
  await startWaiting({ ok: true, kernelState: "ready", variant: "rig-claude-only.yaml", signInUnconfirmed: note });
  expect(checkKernelAttention).toHaveBeenCalledTimes(1);
  expect(logs).toEqual(expect.arrayContaining([
    "Kernel started, but its Claude seats' sign-in isn't confirmed (kernel_state=ready); variant=rig-claude-only.yaml",
    `  ${note}`,
    "  operator-agent@kernel needs attention: provider_auth_error (authentication_failed). Look at it with: rig capture operator-agent@kernel",
    "  advisor-lead@kernel: Claude sign-in not confirmed. It hasn't finished a turn and has no sign-in failure recorded, so OpenRig can't tell whether it can work. Look at it with: rig capture advisor-lead@kernel",
    // The proven recovery for the seat that failed its sign-in, never rig seat continue.
    '    rig seat launch operator-agent@kernel --fresh --stop --reason "Claude sign-in"',
  ]));
  expect(logs).not.toContain("Kernel ready; variant=rig-claude-only.yaml");
  expect(process.exitCode).toBeUndefined();
});

it("a kernel whose Claude seats have each finished a turn reads ready again, with what showed it", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  vi.mocked(checkKernelAttention).mockResolvedValue({ attention: [], unknown: [],
    signIn: { note, seats: ["advisor-lead@kernel"], confirmed: ["advisor-lead@kernel"], unconfirmed: [], signedOut: [] } });
  await startWaiting({ ok: true, kernelState: "ready", variant: "rig-claude-only.yaml", signInUnconfirmed: note });
  expect(logs).toContain("Kernel ready; variant=rig-claude-only.yaml");
  expect(logs).toContain("  advisor-lead@kernel finished a turn, so its Claude sign-in works.");
  expect(logs).not.toContain(`  ${note}`);
});

it("a kernel whose sign-in couldn't be checked at all stays started, never ready", async () => {
  const note = "Claude's sign-in wasn't confirmed: `claude auth status` didn't answer within 5 s.";
  vi.mocked(checkKernelAttention).mockResolvedValue({ attention: [], unknown: [{ seat: "kernel", why: "the kernel status couldn't be read (HTTP 503)" }] });
  await startWaiting({ ok: true, kernelState: "ready", variant: "rig-claude-only.yaml", signInUnconfirmed: note });
  expect(logs).toContain("Kernel started, but its Claude seats' sign-in isn't confirmed (kernel_state=ready); variant=rig-claude-only.yaml");
  expect(logs).toContain("  Couldn't check whether kernel needs attention: the kernel status couldn't be read (HTTP 503).");
});

it("a ready kernel asks nothing more of the daemon", async () => {
  await startWaiting({ ok: true, kernelState: "ready", variant: "claude-only" });
  expect(checkKernelAttention).not.toHaveBeenCalled();
});

// #5275: a boot that failed because a Claude seat's startup turn failed on its sign-in. The kernel's detail carries that seat's
// recorded error, which says to continue it; with the sign-in unconfirmed, the seat's one recovery is the fresh launch.
it("a kernel that failed on a seat's Claude sign-in gives that seat only the fresh launch, not the detail's continue advice", async () => {
  const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
  const detail = "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context. "
    + "Continuing delivers the whole startup again, the refused turn included.; "
    + "After resolving it in queue-worker@kernel, run: rig seat continue 'queue-worker@kernel'";
  vi.mocked(checkKernelAttention).mockResolvedValue({
    attention: [{ seat: "queue-worker@kernel", reason: "provider_auth_error (authentication_failed)", waitingOnPerson: false }],
    unknown: [],
    signIn: { note, seats: ["queue-worker@kernel"], confirmed: [], unconfirmed: [], signedOut: ["queue-worker@kernel"] } });
  const out = await startWaiting({ ok: false, kernelState: "bootstrap_failed", variant: "rig-claude-only.yaml", detail, signInUnconfirmed: note });
  expect(out).toContain("Reason: kernel_state=bootstrap_failed; Claude is running but cannot continue until the user logs in.; "
    + "The seat hasn't read its startup context.\n");
  expect(out).not.toContain("rig seat continue 'queue-worker@kernel'");
  expect(out).not.toContain("Continuing delivers");
  expect(errors).toContain('    rig seat launch queue-worker@kernel --fresh --stop --reason "Claude sign-in"');
  expect(process.exitCode).toBe(1);
});

it("a failed kernel whose sign-in was confirmed keeps the detail's own advice", async () => {
  const detail = "Startup requires attention: the workspace trust dialog is open.; After resolving it in trust@kernel, run: rig seat continue 'trust@kernel'";
  const out = await startWaiting({ ok: false, kernelState: "bootstrap_failed", variant: "rig-claude-only.yaml", detail });
  expect(out).toContain(`Reason: kernel_state=bootstrap_failed; ${detail}\n`);
});
