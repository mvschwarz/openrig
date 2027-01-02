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
const acl = vi.hoisted(() => ({ calls: [] as unknown[][], fails: false, copyError: null as object | null }));
vi.mock("../src/domain/windows-owned-text.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  windowsAuthFile: (...args: string[]) => { // makes the folder, as the native helper does
    acl.calls.push(args);
    if (acl.fails) throw new Error("EACCES");
    if (args[0]!.startsWith("auth-copy")) {
      if (acl.copyError) throw acl.copyError;
      fs.copyFileSync(args[1]!, args[2]!);
      return "";
    }
    if (args[0] === "auth-mode") return "600";
    fs.mkdirSync(args[1]!, { recursive: true });
    return "";
  },
}));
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
const { authLogin, authSave, authSwitch, resolveCodexHome } = await import("../src/domain/codex-auth.js");

let root: string;
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "codexauth-login-win-")); job.calls = []; job.disposed = 0; acl.calls = []; acl.fails = false; acl.copyError = null; });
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

  it("gives the sign-in folder an owner-only ACL, which its attempts inherit, before codex starts; without one it refuses", async () => {
    const atSpawn: unknown[][] = [];
    const login = () => authLogin(resolveCodexHome({ CODEX_HOME: root }), "work", {
      env: { CODEX_HOME: root }, heartbeatMs: 60_000,
      spawn: (() => { atSpawn.push([...acl.calls]); return fakeChild(); }) as never,
    });
    Object.defineProperty(process, "platform", { value: "win32" });
    await login();
    acl.fails = true;
    const refused = await login();
    Object.defineProperty(process, "platform", platform);
    expect(atSpawn).toEqual([[["auth-directory", path.join(root, "auth-login")]]]);
    expect(refused).toMatchObject({ outcome: "refused", reason: "unsafe_path" });
  });
});

// #5798: in an administrator shell Windows gives a new file to the Administrators group. Who may own a login is decided in
// the native helper (windows-owned-text-temp.test.ts runs that on Windows); here, what a person is told when it refuses.
describe("a login that belongs to somebody else, on Windows", () => {
  const refusal = (code: string, message: string) => Object.assign(new Error("exit 1"), { status: 1, stderr: `${code}\n${Buffer.from(message).toString("base64")}` });
  // A German Windows: the group is told by the helper's third line, never by its name.
  const notOwned = () => refusal("EOWNER", "VORDEFINIERT\\Administratoren\nPC\\Zoë\nadministrators");
  const onWindows = async <T>(run: () => T | Promise<T>): Promise<T> => {
    Object.defineProperty(process, "platform", { value: "win32" });
    try { return await run(); } finally { Object.defineProperty(process, "platform", platform); }
  };
  const home = () => resolveCodexHome({ CODEX_HOME: root });
  /** codex writes its login into the attempt's folder and ends well. */
  const signIn = () => onWindows(() => authLogin(home(), "work", {
    env: { CODEX_HOME: root }, heartbeatMs: 60_000,
    spawn: ((_file: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
      fs.writeFileSync(path.join(options.env.CODEX_HOME!, "auth.json"), '{"login":"new"}');
      const child = Object.assign(new EventEmitter(), { pid: 2 ** 30, exitCode: null as number | null, signalCode: null, stdout: new PassThrough(), kill: () => true });
      setTimeout(() => { child.exitCode = 0; child.emit("exit", 0); child.emit("close", 0); }, 10);
      return child;
    }) as never,
  }));

  it("rig auth save names the owner and the fix, and saves nothing", async () => {
    fs.writeFileSync(path.join(root, "auth.json"), "{}");
    acl.copyError = notOwned();
    const auth = path.join(root, "auth.json");
    const r = await onWindows(() => authSave(home(), "work"));
    expect(r).toMatchObject({ ok: false, reason: "not_owner" });
    const detail = (r as { detail: string }).detail;
    expect(detail).toContain(`${auth} belongs to VORDEFINIERT\\Administratoren, not to this account (PC\\Zoë).`);
    expect(detail).toContain("only from an administrator shell");
    expect(detail).toContain(`icacls "${auth}" /setowner "PC\\Zoë"`);
    expect(fs.existsSync(path.join(root, "auth-profiles", "work.json"))).toBe(false);
  });

  it("another person's login is to be left alone, not taken over from an administrator shell", async () => {
    fs.writeFileSync(path.join(root, "auth.json"), "{}");
    acl.copyError = refusal("EOWNER", "PC\\Sam\nS-1-5-21-7\nother");
    const { detail } = await onWindows(() => authSave(home(), "work")) as { detail: string };
    expect(detail).toContain("If it is PC\\Sam's login, leave it and sign in with rig auth login. Only if it is yours,");
    expect(detail).toContain('/setowner "*S-1-5-21-7"'); // an account without a name: icacls wants * before its SID
    expect(detail).not.toContain("administrator shell");
  });

  it("any other failed copy stays io_error, without words about an owner", async () => {
    fs.writeFileSync(path.join(root, "auth.json"), "{}");
    for (const error of [refusal("EACCES", "a\nb"), refusal("EOWNER", ""), Object.assign(new Error("timed out"), { status: null, stderr: "" })]) {
      acl.copyError = error;
      expect(await onWindows(() => authSave(home(), "work"))).toEqual({ ok: false, reason: "io_error" });
    }
  });

  it("only a save may take Administrators' file: a switch copies a saved profile under the old rule", async () => {
    fs.writeFileSync(path.join(root, "auth.json"), "{}");
    expect(await onWindows(() => authSave(home(), "work"))).toMatchObject({ ok: true });
    expect(await onWindows(() => authSwitch(home(), "work"))).toMatchObject({ ok: true });
    expect(acl.calls.map((c) => c[0]).filter((op) => String(op).startsWith("auth-copy"))).toEqual(["auth-copy-login", "auth-copy"]);
  });

  it("rig auth login keeps the staged login and says whose it is; once that's fixed, the next run saves it", async () => {
    acl.copyError = notOwned();
    const first = await signIn();
    expect(first).toMatchObject({ outcome: "unknown", reason: "not_owner", detail: expect.stringContaining("belongs to VORDEFINIERT\\Administratoren") });
    const staged = path.join(first.attemptDir!, "auth.json");
    expect(first.detail).toContain(`icacls "${staged}" /setowner`);
    expect(fs.readFileSync(staged, "utf8")).toBe('{"login":"new"}');
    // The run that left it is over: its record names this test's own process.
    const record = path.join(first.attemptDir!, "attempt.json");
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(fs.readFileSync(record, "utf8")), pid: 2 ** 30 }));
    const other = await onWindows(() => authLogin(home(), "other", { env: { CODEX_HOME: root }, heartbeatMs: 60_000, spawn: (() => fakeChild()) as never }));
    expect(other.earlierAttempts).toMatchObject([{ name: "work", outcome: "unknown", detail: first.detail }]);
    acl.copyError = null;
    expect(await signIn()).toMatchObject({ outcome: "saved", fromEarlierAttempt: true });
    expect(fs.readFileSync(path.join(root, "auth-profiles", "work.json"), "utf8")).toBe('{"login":"new"}');
    expect(fs.existsSync(first.attemptDir!)).toBe(false);
  });

  it("a refused owner doesn't matter once another run has saved the same login", async () => {
    acl.copyError = Object.defineProperty(notOwned(), "stderr", { get() { // that run's save lands while this one is refused
      fs.mkdirSync(path.join(root, "auth-profiles"), { recursive: true });
      fs.writeFileSync(path.join(root, "auth-profiles", "work.json"), '{"login":"new"}', { mode: 0o600 });
      return notOwned().stderr;
    } });
    const result = await signIn();
    expect(result.outcome).toBe("saved");
    expect(result.reason).toBeUndefined();
    expect(result.detail).toBeUndefined();
    expect(result.attemptDir).toBeUndefined();
  });
});
