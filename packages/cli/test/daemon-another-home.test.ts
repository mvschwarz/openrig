// Two OpenRig homes on one machine: when this home has no daemon record (no daemon.json, no OPENRIG_URL), its CLI probes
// this home's configured address and used to take whatever daemon answered there as its own, even another home's. It now
// asks whose daemon answered, with the rule DaemonClient.localInstanceId uses: the daemon's /healthz host id against the
// one in this home's database.
// 1. This home's own daemon (the same id): used as before, with nothing new said.
// 2. Another home's (a different id): not used. Commands say whose it is and how to reach this home's own daemon; nothing
//    is sent to it, and `rig up` doesn't try to start a second daemon on the taken port.
// 3. It can't be told (no id from the daemon, or none readable here): used as before, with a warning that says so.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDaemonStatus, startDaemon, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { daemonMayAnswer, shouldAutoStartDaemon } from "../src/daemon-reachability.js";
import { createProgram } from "../src/index.js";
import { runProgram } from "../src/cli-error.js";

const HOMES = "/fake/homes";
const THIS_HOME = `${HOMES}/.openrig`;
const OTHER_HOME = `${HOMES}/.openrig-a`;
const THIS_ID = "host-b0b0b0b0";
const OTHER_ID = "host-a1a1a1a1";
const OTHER_PID = 4242;

let scratch: string;
let dbPath: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "openrig-another-home-"));
  dbPath = join(scratch, "openrig.sqlite");
  // This home's database, the one readLocalOrigin reads: seeded with this home's own id.
  vi.stubEnv("OPENRIG_DB", dbPath);
  const db = new Database(dbPath);
  db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT)");
  db.prepare("INSERT INTO self_host_identity VALUES (1, ?)").run(THIS_ID);
  db.close();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

/** No daemon.json in this home. The daemon at the configured address (127.0.0.1:7433) answers /healthz with `selfHostId`
 *  (none when undefined). With `sibling`, a home beside this one records that daemon's PID in its own daemon.json. */
function deps(selfHostId: string | undefined, sibling = false): LifecycleDeps {
  const siblingState = `${OTHER_HOME}/daemon.json`;
  return {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => { throw new Error("no daemon is started here"); }) as unknown as LifecycleDeps["spawn"],
    fetch: vi.fn(async (url: string) => {
      expect(url).toBe("http://127.0.0.1:7433/healthz");
      return { ok: true, json: async () => ({ status: "ok", pid: OTHER_PID, ...(selfHostId ? { selfHostId } : {}) }) };
    }),
    isPortOccupied: vi.fn(async () => true),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => (sibling && p === siblingState ? JSON.stringify({ pid: OTHER_PID, port: 7433 }) : null)),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => sibling && p === siblingState),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn((pid: number) => pid === OTHER_PID),
    sleep: async () => {},
    homeDir: THIS_HOME,
    listDir: vi.fn((p: string) => (p === HOMES ? [".openrig", ".openrig-a"] : [])),
  };
}

/** A daemon client that records where it was built for and what it was asked; every read is an empty rig list. */
function clients() {
  const urls: string[] = [];
  const requests: string[] = [];
  const answer = async (path: string) => {
    requests.push(path);
    return { status: 200, data: [], headers: new Headers({ "x-openrig-archived-count": "0" }) };
  };
  const factory = (url: string) => {
    urls.push(url);
    return { baseUrl: url, get: answer, post: answer, getText: answer, postText: answer, delete: answer, postExpectText: answer } as never;
  };
  return { urls, requests, factory };
}

/** Runs one `rig` command line and returns what it printed and its exit code. */
async function rig(argv: string[], lifecycleDeps: LifecycleDeps, factory: ReturnType<typeof clients>["factory"], program = createProgram) {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { out.push(args.join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { err.push(args.join(" ")); });
  const statusDeps = { lifecycleDeps, clientFactory: factory };
  try {
    const exitCode = await runProgram(program({ psDeps: statusDeps, daemonDeps: lifecycleDeps, sendDeps: statusDeps, upDeps: statusDeps } as never),
      ["node", "rig", ...argv], { out: (l) => out.push(l), err: (l) => err.push(l), exit: () => undefined });
    return { out: out.join("\n"), err: err.join("\n"), exitCode };
  } finally {
    log.mockRestore();
    error.mockRestore();
    process.exitCode = undefined;
  }
}

describe("case 1: this home's own daemon on 7433, with no daemon.json and no OPENRIG_URL", () => {
  it("is used as before: the same status, and commands reach it with nothing new said", async () => {
    const d = deps(THIS_ID);
    expect(await getDaemonStatus(d)).toEqual({
      state: "running", restartMayRefuse: "no-record", host: "127.0.0.1", port: 7433, healthy: true,
    });

    const { urls, requests, factory } = clients();
    const ps = await rig(["ps", "--json"], d, factory);
    expect(ps.exitCode).toBe(0);
    expect(urls).toEqual(["http://127.0.0.1:7433"]);
    expect(requests[0]).toBe("/api/ps");
    expect(ps.err).not.toMatch(/another OpenRig home|couldn't tell/);

    const status = await rig(["daemon", "status"], d, factory);
    expect(status.out.split("\n")[0]).toBe("Daemon running on port 7433");
    expect(status.out).not.toMatch(/couldn't tell|another OpenRig home/);
  });
});

describe("case 2: another home's daemon on 7433, with no daemon.json and no OPENRIG_URL", () => {
  it("isn't this home's daemon: the status names whose it is, and no command may use it or start a daemon over it", async () => {
    const status = await getDaemonStatus(deps(OTHER_ID, true));
    expect(status).toEqual({
      state: "unverified", host: "127.0.0.1", port: 7433,
      otherHome: { resolvedHome: THIS_HOME, hostId: OTHER_ID, ownHostId: THIS_ID, pid: OTHER_PID, home: OTHER_HOME },
    });
    expect(daemonMayAnswer(status)).toBe(false);
    expect(shouldAutoStartDaemon(status)).toBe(false);
  });

  it("rig ps sends nothing to it, says why, and names how to reach each home's daemon", async () => {
    const { urls, requests, factory } = clients();
    const ps = await rig(["ps"], deps(OTHER_ID, true), factory);
    expect(urls).toEqual([]);
    expect(requests).toEqual([]);
    expect(ps.err).toContain(`Error: The daemon at 127.0.0.1:7433 (pid ${OTHER_PID}) belongs to another OpenRig home, ${OTHER_HOME}, not this one (${THIS_HOME}).`);
    expect(ps.err).toContain(`Its identity is ${OTHER_ID} and this home's is ${THIS_ID}, and this home has no daemon record. Nothing was sent to it.`);
    expect(ps.err).toContain(`To work in that home, set OPENRIG_HOME=${OTHER_HOME}. To run this home's own daemon beside it on another port: rig config set daemon.port 7434, then rig daemon start.`);
    expect(ps.exitCode).toBe(1);
  });

  it("rig ps --json gives the stable code, and with no home beside this one recording that PID it says to find that home's folder", async () => {
    const { urls, factory } = clients();
    const ps = await rig(["ps", "--json"], deps(OTHER_ID), factory);
    expect(urls).toEqual([]);
    const { ok, error } = JSON.parse(ps.out);
    expect(ok).toBe(false);
    expect(error).toMatchObject({ code: "daemon_other_home", outcome: "not_delivered" });
    expect(error.fact).toBe(`The daemon at 127.0.0.1:7433 (pid ${OTHER_PID}) belongs to another OpenRig home, not this one (${THIS_HOME}).`);
    expect(error.action).toContain("To work in that home, set OPENRIG_HOME to its folder.");
    expect(ps.exitCode).toBe(1);
  });

  it("rig send types nothing into that home's seat of the same name", async () => {
    const { urls, requests, factory } = clients();
    const send = await rig(["send", "dev@demo", "hello"], deps(OTHER_ID, true), factory);
    expect(urls).toEqual([]);
    expect(requests).toEqual([]);
    expect(send.err).toContain("belongs to another OpenRig home");
    expect(send.err).toContain(`set OPENRIG_HOME=${OTHER_HOME}`);
    expect(send.exitCode).toBe(1);
  });

  it("rig up doesn't launch through it, and doesn't try to start a second daemon on the taken port", async () => {
    const d = deps(OTHER_ID, true);
    const { urls, factory } = clients();
    const up = await rig(["up", "demo"], d, factory);
    expect(urls).toEqual([]);
    expect(d.spawn).not.toHaveBeenCalled();
    expect(up.err).toContain("belongs to another OpenRig home");
    expect(up.err).toContain("rig config set daemon.port 7434");
    expect(up.exitCode).toBe(1);
  });

  it("rig daemon status says whose it is in the command guard's words", async () => {
    const { factory } = clients();
    const status = await rig(["daemon", "status"], deps(OTHER_ID, true), factory);
    expect(status.exitCode).toBe(0);
    const lines = status.out.split("\n");
    expect(lines[0]).toBe(`The daemon at 127.0.0.1:7433 (pid ${OTHER_PID}) belongs to another OpenRig home, ${OTHER_HOME}, not this one (${THIS_HOME}).`);
    expect(lines[2]).toContain(`set OPENRIG_HOME=${OTHER_HOME}`);
    expect(status.out).not.toContain("Daemon running on port");
  });

  it("rig daemon start keeps its refusal to start over a daemon it has no record of, and now says whose it is", async () => {
    const d = deps(OTHER_ID, true);
    await expect(startDaemon({ port: 7433 }, d)).rejects.toThrow(
      `Daemon already running on port 7433, but daemon state is missing: The daemon at 127.0.0.1:7433 (pid ${OTHER_PID}) belongs to another OpenRig home, ${OTHER_HOME}`);
    expect(d.spawn).not.toHaveBeenCalled();
  });
});

describe("case 3: whose daemon it is can't be told, with no daemon.json and no OPENRIG_URL", () => {
  it("a daemon that reports no host id is used as before, with a warning, said once", async () => {
    const d = deps(undefined);
    // The warning is said once per process: a fresh module graph, so no earlier test has said it.
    vi.resetModules();
    const fresh = await import("../src/index.js");
    const { runProgram: freshRun } = await import("../src/cli-error.js");
    const { urls, requests, factory } = clients();
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { out.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { err.push(args.join(" ")); });
    const statusDeps = { lifecycleDeps: d, clientFactory: factory };
    const program = () => fresh.createProgram({ psDeps: statusDeps } as never);
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), exit: () => undefined };
    expect(await freshRun(program(), ["node", "rig", "ps", "--json"], io)).toBe(0);
    expect(await freshRun(program(), ["node", "rig", "ps", "--json"], io)).toBe(0);
    process.exitCode = undefined;
    expect(urls).toEqual(["http://127.0.0.1:7433", "http://127.0.0.1:7433"]);
    expect(requests.filter((p) => p === "/api/ps")).toHaveLength(2);
    const warnings = err.filter((line) => line.startsWith("Warning:"));
    expect(warnings).toEqual(["Warning: This OpenRig home has no daemon record, and OpenRig couldn't tell whether the daemon at 127.0.0.1:7433 "
      + "is this home's: the daemon didn't report which OpenRig home it belongs to. Commands from this home use it as this home's. If it "
      + "belongs to another OpenRig home, set OPENRIG_HOME to that home's folder, or run this home's own daemon on another port: "
      + "rig config set daemon.port 7434, then rig daemon start."]);
    expect(await getDaemonStatus(d)).toEqual({
      state: "running", restartMayRefuse: "no-record", host: "127.0.0.1", port: 7433, healthy: true, ownerUnread: "daemon",
    });
  });

  it("a home whose own id can't be read uses the daemon as before, and rig daemon status says it couldn't tell", async () => {
    vi.stubEnv("OPENRIG_DB", join(scratch, "missing.sqlite"));
    const d = deps(OTHER_ID, true);
    const { factory } = clients();
    const shown = await rig(["daemon", "status"], d, factory);
    const lines = shown.out.split("\n");
    expect(lines[0]).toBe("Daemon running on port 7433");
    expect(lines[1]).toContain("  Warning: This OpenRig home has no daemon record, and OpenRig couldn't tell whether the daemon at 127.0.0.1:7433 "
      + "is this home's: this home's own identity couldn't be read");
    const status = await getDaemonStatus(d);
    expect(status).toEqual({
      state: "running", restartMayRefuse: "no-record", host: "127.0.0.1", port: 7433, healthy: true, ownerUnread: "home",
    });
    expect(daemonMayAnswer(status)).toBe(true);
  });
});
