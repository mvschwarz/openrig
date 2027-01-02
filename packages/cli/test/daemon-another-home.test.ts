// Two OpenRig homes on one machine: when this home has no daemon record (no daemon.json, no OPENRIG_URL), its CLI probes
// this home's configured address and used to take whatever daemon answered there as its own, even another home's. It now
// asks whose daemon answered, with the rule DaemonClient.localInstanceId uses: the daemon's /healthz host id against the
// one in this home's database.
// 1. This home's own daemon (the same id): used as before, with nothing new said.
// 2. Another home's (a different id): still used, and the first command that checks the daemon (as most do) warns, once,
//    whose it is and how to reach this home's own daemon. `rig up` doesn't try to start a second daemon on the taken port, and rig daemon status
//    and rig daemon start's port check say whose daemon holds it.
// 3. It can't be told (no id from the daemon, or none readable here): used as before, with a warning that says so.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getDaemonStatus, ownerUnreadWords, startDaemon, statusGuardMessage, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { daemonMayAnswer, shouldAutoStartDaemon } from "../src/daemon-reachability.js";
import { SystemPreflight } from "../src/system-preflight.js";
import { ConfigStore } from "../src/config-store.js";

const THIS_ID = "host-b0b0b0b0";
const OTHER_ID = "host-a1a1a1a1";
const OTHER_PID = 4242;

let scratch: string;
let dbPath: string;
// Homes side by side in a real folder, since each home's own database is read to tell whose daemon answered.
let HOMES: string;
let THIS_HOME: string;
let OTHER_HOME: string;

/** A database at `file` whose minted identity is `id`, as a daemon leaves it. */
function seed(file: string, id: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT)");
  db.prepare("INSERT INTO self_host_identity VALUES (1, ?)").run(id);
  db.close();
}

// The cells run the whole CLI in a fresh module graph. Load it once first, under the hook's own time limit, so the first
// cell doesn't spend its 20 s compiling the CLI on a busy machine.
beforeAll(async () => { await import("../src/index.js"); }, 120_000);

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "openrig-another-home-"));
  HOMES = join(scratch, "homes");
  THIS_HOME = join(HOMES, ".openrig");
  OTHER_HOME = join(HOMES, ".openrig-a");
  dbPath = join(scratch, "openrig.sqlite");
  // This home's database, the one readLocalOrigin reads: seeded with this home's own id.
  vi.stubEnv("OPENRIG_DB", dbPath);
  seed(dbPath, THIS_ID);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

/** No daemon.json in this home. The daemon at the configured address (127.0.0.1:7433) answers /healthz with `selfHostId`
 *  (none when undefined), plus `health` when given. With `sibling`, that daemon's home sits beside this one: its database
 *  holds that id, and its daemon.json records the daemon's PID. */
function deps(selfHostId: string | undefined, sibling = false, health: object = {}): LifecycleDeps {
  const siblingState = join(OTHER_HOME, "daemon.json");
  if (sibling) seed(join(OTHER_HOME, "openrig.sqlite"), OTHER_ID);
  return {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => { throw new Error("no daemon is started here"); }) as unknown as LifecycleDeps["spawn"],
    fetch: vi.fn(async (url: string) => {
      expect(url).toBe("http://127.0.0.1:7433/healthz");
      return { ok: true, json: async () => ({ status: "ok", pid: OTHER_PID, ...(selfHostId ? { selfHostId } : {}), ...health }) };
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
  const posted = async (path: string) => {
    requests.push(path);
    return { status: 200, data: { ok: true }, headers: new Headers() };
  };
  const factory = (url: string) => {
    urls.push(url);
    return { baseUrl: url, get: answer, post: posted, getText: answer, postText: answer, delete: answer, postExpectText: answer } as never;
  };
  return { urls, requests, factory };
}

/** Runs `rig` command lines in one fresh module graph (one process, as far as the once-per-process warning goes) and
 *  returns what they printed and the last exit code. */
async function rig(argvs: string[] | string[][], lifecycleDeps: LifecycleDeps, factory: ReturnType<typeof clients>["factory"]) {
  vi.resetModules();
  const { createProgram } = await import("../src/index.js");
  const { runProgram } = await import("../src/cli-error.js");
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { out.push(args.join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { err.push(args.join(" ")); });
  const statusDeps = { lifecycleDeps, clientFactory: factory };
  const lines = (typeof argvs[0] === "string" ? [argvs] : argvs) as string[][];
  let exitCode = 0;
  try {
    for (const argv of lines) {
      exitCode = await runProgram(createProgram({ psDeps: statusDeps, daemonDeps: lifecycleDeps, sendDeps: statusDeps, upDeps: statusDeps,
        queueDeps: statusDeps } as never), ["node", "rig", ...argv], { out: (l) => out.push(l), err: (l) => err.push(l), exit: () => undefined });
    }
    return { out: out.join("\n"), err: err.join("\n"), warnings: err.filter((line) => line.startsWith("Warning:")), exitCode };
  } finally {
    log.mockRestore();
    error.mockRestore();
    process.exitCode = undefined;
  }
}

/** The warning the first command to use another home's daemon prints, with that home named or not. */
const otherHomeWarning = (named: boolean) => `Warning: The daemon at 127.0.0.1:7433 (pid ${OTHER_PID}) belongs to another OpenRig home`
  + `${named ? `, ${OTHER_HOME}` : ""}, not this one (${THIS_HOME}). Its identity is ${OTHER_ID} and this home's is ${THIS_ID}, and this home `
  + `has no daemon record. Commands from this home use it. To work in that home, `
  + `${named ? `set OPENRIG_HOME=${OTHER_HOME}` : "set OPENRIG_HOME to its folder"}. To run this home's own daemon beside it on another `
  + "port: rig config set daemon.port 7434, then rig daemon start.";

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
    expect(ps.warnings).toEqual([]);

    const status = await rig(["daemon", "status"], d, factory);
    expect(status.out.split("\n")[0]).toBe("Daemon running on port 7433");
    expect(status.out).not.toMatch(/couldn't tell|another OpenRig home/);
  });
});

describe("case 2: another home's daemon on 7433, with no daemon.json and no OPENRIG_URL", () => {
  it("is said to be another home's, and still answers: commands may use it, but nothing starts a daemon over it", async () => {
    const status = await getDaemonStatus(deps(OTHER_ID, true));
    expect(status).toEqual({
      state: "unverified", host: "127.0.0.1", port: 7433, healthy: true,
      otherHome: { resolvedHome: THIS_HOME, hostId: OTHER_ID, ownHostId: THIS_ID, pid: OTHER_PID, home: OTHER_HOME },
    });
    expect(daemonMayAnswer(status)).toBe(true);
    expect(shouldAutoStartDaemon(status)).toBe(false);
  });

  it("rig ps lists from it, and first warns, once, whose it is and how to reach each home's daemon", async () => {
    const { urls, requests, factory } = clients();
    const ps = await rig([["ps"], ["ps"]], deps(OTHER_ID, true), factory);
    expect(ps.warnings).toEqual([otherHomeWarning(true)]);
    expect(urls).toEqual(["http://127.0.0.1:7433", "http://127.0.0.1:7433"]);
    expect(requests.filter((p) => p === "/api/ps")).toHaveLength(2);
    expect(ps.exitCode).toBe(0);
  });

  it("rig ps --json keeps its JSON on stdout and the warning on stderr; with no home beside this one recording that PID, it says to find that home's folder", async () => {
    const { urls, factory } = clients();
    const ps = await rig(["ps", "--json"], deps(OTHER_ID), factory);
    expect(ps.warnings).toEqual([otherHomeWarning(false)]);
    expect(urls).toEqual(["http://127.0.0.1:7433"]);
    expect(JSON.parse(ps.out)).toEqual([]);
    expect(ps.exitCode).toBe(0);
  });

  it("rig send still sends through it, with the warning", async () => {
    const { urls, requests, factory } = clients();
    const send = await rig(["send", "dev@demo", "hello"], deps(OTHER_ID, true), factory);
    expect(send.warnings).toEqual([otherHomeWarning(true)]);
    expect(urls).toContain("http://127.0.0.1:7433");
    expect(requests).toContain("/api/transport/send");
    expect(send.exitCode).toBe(0);
  });

  it("the queue verbs still reach it, with the warning", async () => {
    const { urls, requests, factory } = clients();
    const queue = await rig(["queue", "list", "-A"], deps(OTHER_ID, true), factory);
    expect(queue.warnings).toEqual([otherHomeWarning(true)]);
    expect(urls).toEqual(["http://127.0.0.1:7433"]);
    expect(requests.some((p) => p.startsWith("/api/queue/list"))).toBe(true);
    expect(queue.exitCode).toBe(0);
  });

  it("rig up launches through it with the warning, and doesn't try to start a second daemon on the taken port", async () => {
    const d = deps(OTHER_ID, true);
    const { urls, requests, factory } = clients();
    const up = await rig(["up", "demo"], d, factory);
    expect(up.warnings).toEqual([otherHomeWarning(true)]);
    expect(urls).toEqual(["http://127.0.0.1:7433"]);
    expect(requests.length).toBeGreaterThan(0);
    expect(d.spawn).not.toHaveBeenCalled();
  });

  it("rig daemon status says whose it is, in the same words", async () => {
    const { factory } = clients();
    const status = await rig(["daemon", "status"], deps(OTHER_ID, true), factory);
    expect(status.exitCode).toBe(0);
    const lines = status.out.split("\n");
    expect(lines[0]).toBe(`The daemon at 127.0.0.1:7433 (pid ${OTHER_PID}) belongs to another OpenRig home, ${OTHER_HOME}, not this one (${THIS_HOME}).`);
    expect(lines[1]).toBe(`  Its identity is ${OTHER_ID} and this home's is ${THIS_ID}, and this home has no daemon record. Commands from this home use it.`);
    expect(lines[2]).toContain(`set OPENRIG_HOME=${OTHER_HOME}`);
    expect(status.out).not.toContain("Daemon running on port");
  });

  it("rig daemon start's port check says whose daemon holds the port", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const preflight = new SystemPreflight({
        exec: async (cmd: string) => (cmd.includes("tmux") ? "tmux 3.6a" : ""),
        configStore: new ConfigStore(join(scratch, "config.json")),
        getDaemonStatus: async () => ({ state: "unverified", host: "127.0.0.1", port,
          otherHome: { resolvedHome: THIS_HOME, hostId: OTHER_ID, ownHostId: THIS_ID, pid: OTHER_PID, home: OTHER_HOME } }),
        riggedHome: scratch,
      });
      const check = (await preflight.run({ port, host: "127.0.0.1" })).checks.find((c) => c.name === "port_available");
      expect(check).toMatchObject({ ok: false,
        error: `Port ${port} is already in use on 127.0.0.1, by another OpenRig home's daemon (pid ${OTHER_PID}, ${OTHER_HOME}).` });
      expect(check?.fix).toContain(`rig config set daemon.port ${port + 1}`);
    } finally { server.close(); }
  });

  it("the port check names no one when the other home's daemon answered at another host than the one being started", async () => {
    // The configured address (127.0.0.9, a loopback address) answered as another home's daemon; this start asks for
    // 127.0.0.1 at the same port, where some other process listens.
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const preflight = new SystemPreflight({
        exec: async (cmd: string) => (cmd.includes("tmux") ? "tmux 3.6a" : ""),
        configStore: new ConfigStore(join(scratch, "config.json")),
        getDaemonStatus: async () => ({ state: "unverified", host: "127.0.0.9", port,
          otherHome: { resolvedHome: THIS_HOME, hostId: OTHER_ID, ownHostId: THIS_ID, pid: OTHER_PID, home: OTHER_HOME } }),
        riggedHome: scratch,
      });
      const check = (await preflight.run({ port, host: "127.0.0.1" })).checks.find((c) => c.name === "port_available");
      expect(check).toMatchObject({ ok: false, error: `Port ${port} is already in use on 127.0.0.1.` });
    } finally { server.close(); }
  });

  it("a start that skips that check keeps its refusal to start over a daemon it has no record of, and says whose it is", async () => {
    const d = deps(OTHER_ID, true);
    await expect(startDaemon({ port: 7433 }, d)).rejects.toThrow(
      `Daemon already running on port 7433, but daemon state is missing: The daemon at 127.0.0.1:7433 (pid ${OTHER_PID}) belongs to another OpenRig home, ${OTHER_HOME}`);
    expect(d.spawn).not.toHaveBeenCalled();
  });

  it("keeps what that daemon reported about itself, since commands use it: rig ps still says a terminal server it can't reach", async () => {
    const terminals = { state: "degraded", servers: [{ socket: "/tmp/tmux-1000/default", state: "unreachable", since: "2027-01-01T00:00:00.000Z", cause: "no answer" }] };
    const backgroundWork = [{ nodeId: "n1", rigId: "demo", sessionName: "dev@demo", state: "unknown", reason: "its pane is gone",
      observedAt: "2027-01-01T00:00:00.000Z", processes: [{ pid: 777, startedAt: "2027-01-01T00:00:00.000Z", command: "node" }] }];
    const d = deps(OTHER_ID, true, { terminals, backgroundWork });
    expect(await getDaemonStatus(d)).toMatchObject({ state: "unverified", otherHome: { home: OTHER_HOME }, healthy: true, terminals, backgroundWork });
    const { factory } = clients();
    const ps = await rig(["ps"], d, factory);
    expect(ps.warnings).toEqual([otherHomeWarning(true)]);
    expect(ps.err).toContain("Terminals: the tmux server on /tmp/tmux-1000/default has not answered since 2027-01-01T00:00:00.000Z (no answer).");
    expect(ps.exitCode).toBe(0);
  });

  it.each(["OPENRIG_PORT", "RIGGED_PORT"])("with %s setting this home's port, the way to run its own daemon beside it changes that variable, which wins over daemon.port", async (variable) => {
    vi.stubEnv("OPENRIG_PORT", "");
    vi.stubEnv("RIGGED_PORT", "");
    vi.stubEnv(variable, "7433");
    const { action } = statusGuardMessage(await getDaemonStatus(deps(OTHER_ID, true)));
    expect(action).toContain(`To run this home's own daemon beside it on another port: change ${variable} to 7434 (it overrides daemon.port), then rig daemon start.`);
    expect(action).not.toContain("rig config set daemon.port");
  });

  it("at the top port, the way to run this home's own daemon beside it names the port below, one that exists", () => {
    vi.stubEnv("OPENRIG_PORT", "");
    vi.stubEnv("RIGGED_PORT", "");
    const otherHome = { resolvedHome: THIS_HOME, hostId: OTHER_ID, ownHostId: THIS_ID, pid: OTHER_PID, home: OTHER_HOME };
    expect(statusGuardMessage({ state: "unverified", host: "127.0.0.1", port: 65535, otherHome }).action)
      .toContain("another port: rig config set daemon.port 65534, then rig daemon start.");
    expect(ownerUnreadWords({ state: "running", host: "127.0.0.1", port: 65535, ownerUnread: "daemon" }))
      .toContain("another port: rig config set daemon.port 65534, then rig daemon start.");
  });
});

describe("case 2: rig roster's check-ins are read from the daemon that answers, as the rest of roster reads it", () => {
  /** roster's check-in read, called as roster calls it (no arguments), with this home's daemon read through `lifecycle`
   *  and its client answering the check-in request with `status` and `data`: the reader's own imports are replaced, so
   *  whichever version of it runs sees the same daemon and the same answer. */
  async function readCheckIns(lifecycle: LifecycleDeps, status: number, data: unknown) {
    const asked: string[] = [];
    vi.resetModules();
    vi.doMock("../src/commands/daemon.js", async (original) => ({ ...(await original<object>()), realDeps: () => lifecycle }));
    vi.doMock("../src/client.js", async (original) => ({ ...(await original<object>()), DaemonClient: class {
      constructor(readonly baseUrl: string) {}
      async get(path: string) { asked.push(`${this.baseUrl}${path}`); return { status, data }; }
    } }));
    try {
      const { readHostedCheckIns } = await import("../src/commands/roster.js");
      return { checkIns: await readHostedCheckIns(), asked };
    } finally {
      vi.doUnmock("../src/commands/daemon.js");
      vi.doUnmock("../src/client.js");
      vi.resetModules();
    }
  }

  it("asks that daemon, keeps what it answers, and warns once", async () => {
    const member = { seat: "dev@demo", status: "ok", lastCheckInAt: "2027-01-01T00:00:00Z" };
    const err: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { err.push(args.join(" ")); });
    const { checkIns, asked } = await readCheckIns(deps(OTHER_ID, true), 200, { hostId: OTHER_ID, members: [member] });
    expect(asked).toEqual(["http://127.0.0.1:7433/api/queue/hosted-members"]);
    expect(checkIns).toEqual({ hostId: OTHER_ID, members: [member] });
    expect(err).toEqual([otherHomeWarning(true)]);
  });

  it("still reads unknown when that daemon's answer fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { checkIns, asked } = await readCheckIns(deps(OTHER_ID, true), 500, { error: "boom" });
    expect(asked).toHaveLength(1);
    expect(checkIns).toBeNull();
  });
});

describe("case 2: the other home is named only when its own database holds the id that daemon reported", () => {
  /** Homes beside this one, listed in this order. Each may have a daemon.json and a config.json, written as given (a
   *  record given as text is written as that text). */
  function beside(homes: Array<[name: string, files?: { record?: object | string; config?: object }]>): Partial<LifecycleDeps> {
    for (const [name, files] of homes) {
      mkdirSync(join(HOMES, name), { recursive: true });
      if (files?.record) writeFileSync(join(HOMES, name, "daemon.json"), typeof files.record === "string" ? files.record : JSON.stringify(files.record));
      if (files?.config) writeFileSync(join(HOMES, name, "config.json"), JSON.stringify(files.config));
    }
    // The homes' files are real, and read as the status read's other file reads are.
    return {
      listDir: vi.fn((p: string) => (p === HOMES ? [".openrig", ...homes.map(([name]) => name)] : [])),
      readFile: vi.fn((p: string) => { try { return readFileSync(p, "utf8"); } catch { return null; } }),
      exists: vi.fn((p: string) => existsSync(p)),
    };
  }

  it("a stale daemon.json that still names the answering PID doesn't name its home; the home whose database holds the id does", async () => {
    // Home c's daemon stopped long ago, and its record kept pid 4242; home a's daemon, started later, was given 4242.
    seed(join(HOMES, ".openrig-c", "openrig.sqlite"), "host-c3c3c3c3");
    seed(join(OTHER_HOME, "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-c", { record: { pid: OTHER_PID, port: 7433 } }], [".openrig-a"]]) });
    expect(status.otherHome?.home).toBe(OTHER_HOME);
  });

  it("a home whose daemon.json names its database elsewhere is read there", async () => {
    const elsewhere = join(scratch, "elsewhere", "a.sqlite");
    seed(elsewhere, OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-a", { record: { pid: OTHER_PID, port: 7433, db: elsewhere } }]]) });
    expect(status.otherHome?.home).toBe(OTHER_HOME);
  });

  it("a recorded path through a symlink and '..' is opened as written: the file the OS resolves, not a collapsed one", async () => {
    // data/link points at else/nested, so data/link/../selected.sqlite is else/selected.sqlite; collapsing the ".." by
    // text would name data/selected.sqlite, which holds another home's id.
    mkdirSync(join(scratch, "else", "nested"), { recursive: true });
    mkdirSync(join(scratch, "data"), { recursive: true });
    symlinkSync(join(scratch, "else", "nested"), join(scratch, "data", "link"), "dir");
    seed(join(scratch, "else", "selected.sqlite"), OTHER_ID);
    seed(join(scratch, "data", "selected.sqlite"), "host-d0d0d0d0");
    const recorded = `${join(scratch, "data", "link")}/../selected.sqlite`;
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-a", { record: { pid: OTHER_PID, port: 7433, db: recorded } }]]) });
    expect(status.otherHome?.home).toBe(OTHER_HOME);
  });

  it("a leftover default database holding the id doesn't name a home whose configured db.path is elsewhere", async () => {
    // Home c uses data/c.sqlite (its config.json's db.path) and has no daemon.json; its old default file holds the id
    // of the daemon that answers, which belongs to a home that isn't beside this one.
    seed(join(scratch, "data", "c.sqlite"), "host-c3c3c3c3");
    seed(join(HOMES, ".openrig-c", "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-c", { config: { db: { path: join(scratch, "data", "c.sqlite") } } }]]) });
    expect(status.otherHome?.home).toBeUndefined();
    expect(statusGuardMessage(status).action).toContain("set OPENRIG_HOME to its folder");
  });

  it("with that leftover beside it, the home whose chosen database holds the id is still named", async () => {
    seed(join(scratch, "data", "c.sqlite"), "host-c3c3c3c3");
    seed(join(HOMES, ".openrig-c", "openrig.sqlite"), OTHER_ID);
    seed(join(OTHER_HOME, "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID),
      ...beside([[".openrig-c", { config: { db: { path: join(scratch, "data", "c.sqlite") } } }], [".openrig-a"]]) });
    expect(status.otherHome?.home).toBe(OTHER_HOME);
  });

  it("a home whose database is a relative path can't be read from here, so no home is named, not even one that matches", async () => {
    // Its daemon opened db.path from whatever folder it started in. The file that path names from inside that home holds
    // the id, but that may not be the file its daemon opened; and that home might be the daemon's, so a match elsewhere
    // isn't shown to be the only one.
    seed(join(HOMES, ".openrig-c", "c.sqlite"), OTHER_ID);
    seed(join(OTHER_HOME, "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-c", { config: { db: { path: "c.sqlite" } } }], [".openrig-a"]]) });
    expect(status.otherHome?.home).toBeUndefined();
    expect(status.otherHome).toMatchObject({ hostId: OTHER_ID, ownHostId: THIS_ID });
  });

  it.skipIf(process.platform === "win32")("a home whose daemon.json is a FIFO isn't read (the read would block), so no home is named, and the status read returns", async () => {
    mkdirSync(join(HOMES, ".openrig-f"), { recursive: true });
    execFileSync("mkfifo", [join(HOMES, ".openrig-f", "daemon.json")]);
    seed(join(OTHER_HOME, "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-f"], [".openrig-a"]]) });
    expect(status.otherHome).toMatchObject({ hostId: OTHER_ID, ownHostId: THIS_ID });
    expect(status.otherHome?.home).toBeUndefined();
  });

  it("two homes holding the same id (a copied home) name neither, and the words say to find that home's folder", async () => {
    seed(join(OTHER_HOME, "openrig.sqlite"), OTHER_ID);
    seed(join(HOMES, ".openrig-copy", "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-a"], [".openrig-copy"]]) });
    expect(status.otherHome).toMatchObject({ hostId: OTHER_ID, ownHostId: THIS_ID, pid: OTHER_PID });
    expect(status.otherHome?.home).toBeUndefined();
    expect(statusGuardMessage(status).action).toContain("set OPENRIG_HOME to its folder");
  });

  // What couldn't be read stays unknown: a home whose database can't be told from here might be the daemon's, so no home
  // is named, and the words say to find that home's folder. A file that isn't there is known to hold no id.
  it.each([
    ["cut short", (db: string) => `{"pid": 5151, "port": 7433, "db": ${JSON.stringify(db)}`],
    ["whose db isn't a file name", () => JSON.stringify({ pid: 5151, port: 7433, db: 42 })],
  ])("a home whose daemon.json is there but %s can't be told, so a leftover default database holding the id names no home", async (_why, record) => {
    // Home c's last launch used data/c.sqlite, which its daemon.json no longer shows; its old default file holds the id of
    // the daemon that answers, which belongs to a home that isn't beside this one.
    seed(join(scratch, "data", "c.sqlite"), "host-c3c3c3c3");
    seed(join(HOMES, ".openrig-c", "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-c", { record: record(join(scratch, "data", "c.sqlite")) }]]) });
    expect(status.otherHome).toMatchObject({ hostId: OTHER_ID, ownHostId: THIS_ID });
    expect(status.otherHome?.home).toBeUndefined();
    expect(statusGuardMessage(status).action).toContain("set OPENRIG_HOME to its folder");
  });

  it("a home whose chosen database is there but can't be read can't be told, so a copy of it that holds the id isn't named", async () => {
    // Home a's database is damaged (it isn't an SQLite file any more), so its id can't be read; a copy of home a, made
    // earlier, still holds that id.
    mkdirSync(OTHER_HOME, { recursive: true });
    writeFileSync(join(OTHER_HOME, "openrig.sqlite"), "not an SQLite database\n".repeat(400));
    seed(join(HOMES, ".openrig-copy", "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-a"], [".openrig-copy"]]) });
    expect(status.otherHome).toMatchObject({ hostId: OTHER_ID, ownHostId: THIS_ID });
    expect(status.otherHome?.home).toBeUndefined();
    expect(statusGuardMessage(status).action).toContain("set OPENRIG_HOME to its folder");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a home whose database's folder can't be looked into can't be told, so a copy that holds the id isn't named", async () => {
    // Home a's db.path is in a folder this user can't search, so whether the file is there can't be told (it isn't shown
    // to be missing); a copy of home a still holds that id.
    const locked = join(scratch, "locked");
    seed(join(locked, "a.sqlite"), OTHER_ID);
    seed(join(HOMES, ".openrig-copy", "openrig.sqlite"), OTHER_ID);
    const sideDeps = beside([[".openrig-a", { config: { db: { path: join(locked, "a.sqlite") } } }], [".openrig-copy"]]);
    chmodSync(locked, 0o000);
    try {
      const status = await getDaemonStatus({ ...deps(OTHER_ID), ...sideDeps });
      expect(status.otherHome).toMatchObject({ hostId: OTHER_ID, ownHostId: THIS_ID });
      expect(status.otherHome?.home).toBeUndefined();
    } finally { chmodSync(locked, 0o700); }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a home whose config.json links into a folder that can't be looked into can't be told, so its leftover default database holding the id names no home", async () => {
    // Home c's config.json is a link to a file in a folder this user can't search, so its db.path can't be read (it isn't
    // shown to be missing). It has no daemon.json, and its old default file holds the id of the daemon that answers, which
    // belongs to a home that isn't beside this one.
    const locked = join(scratch, "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "c-config.json"), JSON.stringify({ db: { path: join(scratch, "data", "c.sqlite") } }));
    seed(join(scratch, "data", "c.sqlite"), "host-c3c3c3c3");
    seed(join(HOMES, ".openrig-c", "openrig.sqlite"), OTHER_ID);
    symlinkSync(join(locked, "c-config.json"), join(HOMES, ".openrig-c", "config.json"));
    const sideDeps = beside([[".openrig-c"]]);
    chmodSync(locked, 0o000);
    try {
      const status = await getDaemonStatus({ ...deps(OTHER_ID), ...sideDeps });
      expect(status.otherHome).toMatchObject({ hostId: OTHER_ID, ownHostId: THIS_ID });
      expect(status.otherHome?.home).toBeUndefined();
      expect(statusGuardMessage(status).action).toContain("set OPENRIG_HOME to its folder");
    } finally { chmodSync(locked, 0o700); }
  });

  it.skipIf(process.platform === "win32").each([
    ["has no config.json", () => {}],
    ["has a config.json that links to a file that isn't there", () => symlinkSync(join(scratch, "nowhere", "config.json"), join(OTHER_HOME, "config.json"))],
  ])("a home that %s has no configured db.path, so it's read at its default database, which holds the id, and named", async (_why, arrange) => {
    seed(join(OTHER_HOME, "openrig.sqlite"), OTHER_ID);
    arrange();
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-a"]]) });
    expect(status.otherHome?.home).toBe(OTHER_HOME);
  });

  it.skipIf(process.platform === "win32")("a home whose database is a FIFO isn't opened (the open would block), so no home is named, and the status read returns", async () => {
    mkdirSync(join(HOMES, ".openrig-f"), { recursive: true });
    execFileSync("mkfifo", [join(HOMES, ".openrig-f", "openrig.sqlite")]);
    seed(join(OTHER_HOME, "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-f"], [".openrig-a"]]) });
    expect(status.otherHome).toMatchObject({ hostId: OTHER_ID, ownHostId: THIS_ID });
    expect(status.otherHome?.home).toBeUndefined();
  });

  it("a folder beside this one with no database at all holds no id, so the home whose database holds it is still named", async () => {
    mkdirSync(join(HOMES, ".openrig-backup"), { recursive: true });
    seed(join(OTHER_HOME, "openrig.sqlite"), OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-backup"], [".openrig-a"]]) });
    expect(status.otherHome?.home).toBe(OTHER_HOME);
  });

  it("a home whose config.json db.path and daemon.json --db differ can't be told, since either may be the file its daemon opened", async () => {
    // Home c's db.path names data/c.sqlite, which holds the answering daemon's id (copied from that daemon's home, which
    // isn't beside this one). Its daemon was started by hand with --db data/by-hand.sqlite, which holds c's own id.
    seed(join(scratch, "data", "c.sqlite"), OTHER_ID);
    seed(join(scratch, "data", "by-hand.sqlite"), "host-c3c3c3c3");
    const status = await getDaemonStatus({ ...deps(OTHER_ID), ...beside([[".openrig-c", {
      config: { db: { path: join(scratch, "data", "c.sqlite") } },
      record: { pid: 5151, port: 7433, db: join(scratch, "data", "by-hand.sqlite") },
    }]]) });
    expect(status.otherHome).toMatchObject({ hostId: OTHER_ID, ownHostId: THIS_ID });
    expect(status.otherHome?.home).toBeUndefined();
    expect(statusGuardMessage(status).action).toContain("set OPENRIG_HOME to its folder");
  });

  it("a home whose config.json db.path and daemon.json --db agree is read there and named", async () => {
    const chosen = join(scratch, "data", "a.sqlite");
    seed(chosen, OTHER_ID);
    const status = await getDaemonStatus({ ...deps(OTHER_ID),
      ...beside([[".openrig-a", { config: { db: { path: chosen } }, record: { pid: OTHER_PID, port: 7433, db: chosen } }]]) });
    expect(status.otherHome?.home).toBe(OTHER_HOME);
  });
});

describe("case 3: whose daemon it is can't be told, with no daemon.json and no OPENRIG_URL", () => {
  it("a daemon that reports no host id is used as before, with a warning, said once", async () => {
    const d = deps(undefined);
    const { urls, requests, factory } = clients();
    const ps = await rig([["ps", "--json"], ["ps", "--json"]], d, factory);
    expect(urls).toEqual(["http://127.0.0.1:7433", "http://127.0.0.1:7433"]);
    expect(requests.filter((p) => p === "/api/ps")).toHaveLength(2);
    expect(ps.warnings).toEqual(["Warning: This OpenRig home has no daemon record, and OpenRig couldn't tell whether the daemon at 127.0.0.1:7433 "
      + "is this home's: the daemon didn't report which OpenRig home it belongs to. Commands from this home use it as this home's. If it "
      + "belongs to another OpenRig home, set OPENRIG_HOME to that home's folder, or run this home's own daemon on another port: "
      + "rig config set daemon.port 7434, then rig daemon start."]);
    expect(ps.exitCode).toBe(0);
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
