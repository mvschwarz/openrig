import { describe, it, expect } from "vitest";
import { runOnSshHost } from "../src/lib/run-on-host.js";
import type { RunCrossHostCommandOpts, CrossHostResult } from "../src/cross-host-executor.js";
import type { HostEntry } from "../src/host-registry.js";

// #3628: `stream` writes a waiting remote command's stdout as it arrives (a sign-in's link and code), once, after the
// [via host=…] line, instead of all of it when the command ends.

const REGISTRY = { ok: true as const, registry: { hosts: [{ id: "box-ssh", transport: "ssh", target: "box.local" }] as HostEntry[] } };

async function capture(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const log = console.log, error = console.error, write = process.stdout.write, writeErr = process.stderr.write, exit = process.exitCode;
  console.log = (...a: unknown[]) => void lines.push(`out ${a.map(String).join(" ")}`);
  console.error = (...a: unknown[]) => void lines.push(`err ${a.map(String).join(" ")}`);
  process.stdout.write = ((chunk: string) => { lines.push(`out ${String(chunk).replace(/\n$/, "")}`); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string) => { lines.push(`err ${String(chunk).replace(/\n$/, "")}`); return true; }) as typeof process.stderr.write;
  try {
    await run();
  } finally {
    console.log = log; console.error = error; process.stdout.write = write; process.stderr.write = writeErr; process.exitCode = exit;
  }
  return lines;
}

describe("runOnSshHost stream", () => {
  it("writes each stdout chunk as it arrives, after the via line, and not again at the end", async () => {
    let sawCallback = false;
    const crossHostRun = async (_host: HostEntry, _argv: readonly string[], opts?: RunCrossHostCommandOpts): Promise<CrossHostResult> => {
      sawCallback = typeof opts?.onStdout === "function";
      opts?.onStdout?.("state: waiting\n");
      opts?.onStdout?.("outcome: saved\n");
      return { ok: true, failedStep: "none", stdout: "state: waiting\noutcome: saved\n", stderr: "", remoteExitCode: 0 };
    };
    const lines = await capture(() =>
      runOnSshHost("box-ssh", "auth login", ["auth", "login", "work"], { stream: true }, { hostRegistryLoader: () => REGISTRY, crossHostRun }));
    expect(sawCallback).toBe(true);
    expect(lines).toEqual(["err [via host=box-ssh (box.local)]", "out state: waiting", "out outcome: saved"]);
  });

  it("without stream, writes the whole stdout once the command ends, as before", async () => {
    const crossHostRun = async (_host: HostEntry, _argv: readonly string[], opts?: RunCrossHostCommandOpts): Promise<CrossHostResult> => {
      expect(opts?.onStdout).toBeUndefined();
      return { ok: true, failedStep: "none", stdout: "codex_home: /h\n", stderr: "", remoteExitCode: 0 };
    };
    const lines = await capture(() =>
      runOnSshHost("box-ssh", "auth status", ["auth", "status"], {}, { hostRegistryLoader: () => REGISTRY, crossHostRun }));
    expect(lines).toEqual(["err [via host=box-ssh (box.local)]", "out codex_home: /h"]);
  });

  it("a signal or a closed stdout while it streams stops the ssh and says the outcome is unknown, instead of ending this process", async () => {
    for (const end of ["SIGINT", "SIGTERM", "SIGHUP", "EPIPE"] as const) {
      let stopped = false;
      const crossHostRun = async (_host: HostEntry, _argv: readonly string[], opts?: RunCrossHostCommandOpts): Promise<CrossHostResult> => {
        if (end === "EPIPE") process.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        else process.emit(end);
        stopped = opts?.signal?.aborted === true;
        return { ok: false, failedStep: "ssh-unreachable", sshStderr: "stopped here; the remote command may still be running" };
      };
      const lines = await capture(() => runOnSshHost("box-ssh", "auth login", ["auth", "login", "work"],
        { stream: true, changes: { check: "rig auth list --host box-ssh" } }, { hostRegistryLoader: () => REGISTRY, crossHostRun }));
      expect(stopped, end).toBe(true);
      expect(lines.join("\n"), end).toContain("remote-outcome-unknown");
      expect(lines.join("\n"), end).toContain("rig auth list --host box-ssh");
      expect(process.listenerCount(end === "EPIPE" ? "SIGINT" : end), end).toBe(0);
    }
  });
});

