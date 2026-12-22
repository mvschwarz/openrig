// authLogin on Windows: codex runs inside a job object that ends its whole process tree (an npm install's Node launcher
// doesn't pass a kill on to the codex it starts). The job wrapper and the launcher lookup are stubbed: nothing here runs
// on Windows, and the real wrapper is exercised only there.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const job = vi.hoisted(() => ({ calls: [] as unknown[][], disposed: 0 }));
vi.mock("../src/domain/windows-provider-command.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveCodexCommand: () => ({ command: "C:\\\\node.exe", prefix: ["C:\\\\codex\\\\bin\\\\codex.js"] }),
}));
vi.mock("../src/domain/windows-job-process.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prepareWindowsJobProcess: (file: string, args: string[], options: object) => {
    job.calls.push([file, args, options]);
    return { file: "powershell.exe", args: ["-File", "launch.ps1"], options: { ...options, marker: "job" }, dispose: () => { job.disposed++; } };
  },
}));
const { authLogin, resolveCodexHome } = await import("../src/domain/codex-auth.js");

let root: string;
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "codexauth-login-win-")); job.calls = []; job.disposed = 0; });
afterEach(() => { Object.defineProperty(process, "platform", platform); fs.rmSync(root, { recursive: true, force: true }); });

function fakeChild() {
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null as number | null, signalCode: null, stdout: new PassThrough(), kill: () => true });
  setTimeout(() => { child.exitCode = 1; child.emit("exit", 1); child.emit("close", 1); }, 10);
  return child;
}

describe("authLogin on Windows", () => {
  it("runs codex login --device-auth inside the job wrapper, with stdout piped, and disposes of it after", async () => {
    const spawned: unknown[][] = [];
    Object.defineProperty(process, "platform", { value: "win32" });
    const result = await authLogin(resolveCodexHome({ CODEX_HOME: root }), "work", {
      env: { CODEX_HOME: root }, heartbeatMs: 60_000,
      spawn: ((file: string, args: string[], options: object) => { spawned.push([file, args, options]); return fakeChild(); }) as never,
    });
    Object.defineProperty(process, "platform", platform);
    expect(result.outcome).toBe("failed");
    expect(job.calls).toHaveLength(1);
    expect(job.calls[0]![0]).toBe("C:\\\\node.exe");
    expect(job.calls[0]![1]).toEqual(["C:\\\\codex\\\\bin\\\\codex.js", "login", "--device-auth"]);
    expect(job.calls[0]![2]).toMatchObject({ stdio: ["ignore", "pipe", "ignore"] });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]![0]).toBe("powershell.exe");
    expect(spawned[0]![2]).toMatchObject({ marker: "job", stdio: ["ignore", "pipe", "ignore"] });
    expect(job.disposed).toBe(1);
  });
});
