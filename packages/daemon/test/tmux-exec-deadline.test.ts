import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import { execArgvCommand, execCommand, execShellCommand, execTmuxCommand, setTmuxExecTimeoutMs, TMUX_EXEC_TIMEOUT_MS } from "../src/adapters/tmux-exec.js";
import { ComposeServicesAdapter } from "../src/adapters/compose-services-adapter.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";

// This owns only a fake executable and child in a private home; it never contacts a tmux server.
// The deadline is injected (1.5 s here) so each stall ends in a second or two instead of the real 30 s; the real value is pinned below.
const DEADLINE_MS = 1_500;
describe.skipIf(process.platform === "win32")("tmux execution deadline", () => {
afterEach(() => setTmuxExecTimeoutMs());
it("allows a non-tmux scope stop its own deadline without extending ordinary clients", async () => {
  setTmuxExecTimeoutMs(20);
  const command = `exec ${shellQuote(process.execPath)} -e 'setTimeout(() => process.stdout.write("finished"), 100)'`;
  await expect(execTmuxCommand(command, { timeoutMs: 5_000 })).resolves.toBe("finished");
  await expect(execTmuxCommand(command)).rejects.toThrow();
});
it("keeps kill on the shell builtin when PATH has no kill executable", async () => {
  const home = mkdtempSync(join(tmpdir(), "openrig-tmux-kill-builtin-"));
  vi.stubEnv("PATH", home);
  try { await expect(execTmuxCommand(`kill -0 ${process.pid}`)).resolves.toBe(""); }
  finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
});

it("ends one call at its own shorter timeoutMs and settles only after the program has ended", async () => {
  const home = mkdtempSync(join(tmpdir(), "openrig-exec-call-timeout-"));
  const pidFile = join(home, "pid"), program = join(home, "slow-reader");
  writeFileSync(program, `#!/bin/sh\necho "$$" > ${shellQuote(pidFile)}\nexec sleep 60\n`, { mode: 0o755 });
  try {
    expect(TMUX_EXEC_TIMEOUT_MS).toBe(30_000);
    const started = performance.now();
    await expect(execArgvCommand([program, "list-clients"], { timeoutMs: DEADLINE_MS })).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(TMUX_EXEC_TIMEOUT_MS / 2);
    // The call settled after the program ended, not beside a program still running.
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(() => process.kill(pid, 0)).toThrow();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("bounds tmux commands on execCommand with the shared deadline instead of the child_process default", async () => {
  const home = mkdtempSync(join(tmpdir(), "openrig-exec-command-bound-"));
  writeFileSync(join(home, "tmux"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${home}:/usr/bin:/bin`);
  try {
    setTmuxExecTimeoutMs(DEADLINE_MS);
    const started = performance.now();
    await expect(execCommand("tmux capture-pane -p")).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(TMUX_EXEC_TIMEOUT_MS / 2);
  } finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
});

it("does not apply the tmux deadline to non-tmux commands on execCommand", async () => {
  const home = mkdtempSync(join(tmpdir(), "openrig-exec-command-unbounded-"));
  const program = join(home, "slow-program");
  writeFileSync(program, "#!/bin/sh\nsleep 3\necho done\n", { mode: 0o755 });
  try {
    setTmuxExecTimeoutMs(DEADLINE_MS);
    await expect(execCommand(shellQuote(program))).resolves.toBe("done\n");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("runs a tmux-prefixed checkpoint command on the Compose shell executor without the tmux deadline", async () => {
  const home = mkdtempSync(join(tmpdir(), "openrig-checkpoint-unbounded-"));
  writeFileSync(join(home, "tmux"), "#!/bin/sh\nsleep 3\necho checkpointed\n", { mode: 0o755 });
  vi.stubEnv("PATH", `${home}:/usr/bin:/bin`);
  try {
    setTmuxExecTimeoutMs(DEADLINE_MS);
    const adapter = new ComposeServicesAdapter(execShellCommand);
    await expect(adapter.runCheckpointExport("tmux checkpoint --export /fixture/out")).resolves.toEqual({ ok: true });
  } finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
});

it.each(["argv", "shell"] as const)("kills a stalled %s client and releases the next operation for that seat", async mode => {
  const home = mkdtempSync(join(tmpdir(), "openrig-tmux-deadline-"));
  const pidFile = join(home, "child.json"), calls = join(home, "calls");
  const seat = "deadline-worker@fixture";
  // Exercise both -s meanings.
  const stalled = mode === "argv" ? ["tmux", "list-panes", "-s", "-t", seat] : ["tmux", "set-option", "-s", "exit-empty", "off"];
  const execute = (argv: string[]) => mode === "argv"
    ? execArgvCommand(argv) : execTmuxCommand(`tmux ${argv.slice(1).map(shellQuote).join(" ")}`);
  // A plain shell client, not a node process: the deadline covers the client's whole life, and a node start can take
  // seconds under parallel contention, longer than the injected deadline. Ignoring SIGTERM survives the exec into sleep.
  writeFileSync(join(home, "tmux"), `#!/bin/sh
echo "$1" >> ${shellQuote(calls)}
if [ "$1" = ${shellQuote(stalled[1]!)} ]; then
  trap '' TERM
  printf '{"pid":%s,"owner":%s}' "$$" ${shellQuote(JSON.stringify(home))} > ${shellQuote(pidFile)}
  exec sleep 60
fi
echo "next operation completed"
`, { mode: 0o755 });
  vi.stubEnv("PATH", `${home}:${process.env.PATH ?? ""}`);
  expect(TMUX_EXEC_TIMEOUT_MS).toBe(30_000);
  setTmuxExecTimeoutMs(DEADLINE_MS);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const target = { nodeId: "deadline-node", session: seat, occupant: "g1", pane: "%1" };
  const db = { prepare: () => ({ get: () => undefined, all: () => [] }) };
  const guard = new SeatDeliveryGuard(db as never, name => name === seat ? target : null);
  let pid: number | undefined, settled = false, nextStarted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = guard.operation(seat, () => execute(stalled))
    .then(value => { settled = true; return { kind: "resolved" as const, value }; },
      error => { settled = true; return { kind: "rejected" as const, error }; });
  let next: Promise<unknown> | undefined;
  const ownedPid = () => {
    const record = JSON.parse(readFileSync(pidFile, "utf8"));
    expect(record.owner).toBe(home);
    expect(Number.isSafeInteger(record.pid) && record.pid > 0).toBe(true);
    return record.pid as number;
  };
  try {
    await expect.poll(() => existsSync(pidFile), { timeout: 10_000 }).toBe(true);
    pid = ownedPid();
    next = guard.operation(seat, async () => {
      nextStarted = true;
      return execute(["tmux", "display-message", "-p", "-t", seat]);
    });
    expect(nextStarted).toBe(false);
    const result = await Promise.race([first, new Promise<{ kind: "not-settled" }>(resolve => {
      timer = setTimeout(() => resolve({ kind: "not-settled" }), DEADLINE_MS + 10_000);
    })]);
    expect(result).toMatchObject({ kind: "rejected", error: {
      killed: true, signal: "SIGKILL", message: expect.stringContaining("tmux did not answer within 1.5 s and its client was ended; the write may still have happened. Check with rig capture before resending."),
    } });
    expect(() => process.kill(pid!, 0)).toThrow(/ESRCH/);
    expect(await next).toBe("next operation completed\n");
    expect(nextStarted).toBe(true);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([stalled[1], "display-message"]);
    expect(warn).toHaveBeenCalledWith("[tmux] execution deadline exceeded; client killed", {
      command: stalled[1], target: mode === "argv" ? seat : "(server)", timeoutMs: DEADLINE_MS,
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (!settled && existsSync(pidFile)) {
      try { process.kill(pid ?? ownedPid(), "SIGKILL"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await Promise.allSettled([first, ...(next ? [next] : [])]);
    warn.mockRestore(); vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
});
