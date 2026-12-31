import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { findFreePort } from "./helpers/scenario-daemon.js";
import { resolveDaemonDbPath } from "../src/daemon-db-path.js";
import { entryListenEndpoints, listenerPortHeld, listenerTally, publishDaemonState, removeOwnDaemonState } from "../src/daemon-state-record.js";

// #4101: a supervisor (systemd, launchd) runs the daemon entry in the foreground. Such a daemon publishes its own
// daemon.json, so rig status, rig daemon stop, crash-cart and the database-conflict check can see it, and it stops on a
// held port before it opens its database, with the exit status a supervisor is told not to restart.
const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = resolve(HERE, "../dist/index.js");

interface Entry { child: ChildProcess; output: () => string; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }

describe("the daemon run as the entry (#4101)", () => {
  let scaffold: HermeticScaffold | undefined;
  const children: ChildProcess[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    children.length = 0;
    await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
    scaffold?.cleanup();
    scaffold = undefined;
  });

  const runEntry = (port: number, extra: Record<string, string> = {}): Entry => {
    scaffold ??= prepareHermeticEnv();
    // Loopback only, so the test never binds another interface of the host.
    const env = { ...scaffold.env, OPENRIG_PORT: String(port), OPENRIG_BIND_HOST: "127.0.0.1", OPENRIG_NO_KERNEL: "1", ...extra };
    const child = spawn(process.execPath, [ENTRY], { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let out = "";
    child.stdout!.on("data", (chunk) => { out += chunk; });
    child.stderr!.on("data", (chunk) => { out += chunk; });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.once("exit", (code, signal) => done({ code, signal })));
    return { child, output: () => out, exited };
  };

  const ready = async (entry: Entry, port: number): Promise<void> => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (entry.child.exitCode !== null) throw new Error(`the daemon exited ${entry.child.exitCode} before it answered:\n${entry.output()}`);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2_000) });
        if (res.ok) return;
      } catch { /* not listening yet */ }
      if (Date.now() > deadline) throw new Error(`no /healthz answer in 90 s:\n${entry.output()}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  const dbPathOf = (): string => resolveDaemonDbPath(scaffold!.env.OPENRIG_DB, scaffold!.openrigHome);

  it("with no launcher, it publishes daemon.json for itself once it listens, in the record rig daemon start writes", async () => {
    const port = await findFreePort();
    const entry = runEntry(port);
    await ready(entry, port);
    const record = JSON.parse(readFileSync(join(scaffold!.openrigHome, "daemon.json"), "utf8"));
    expect(record).toMatchObject({ pid: entry.child.pid, port, host: "127.0.0.1", db: dbPathOf() });
    expect(Number.isFinite(Date.parse(record.startedAt))).toBe(true);
    if (process.platform === "linux") expect(record.pidNamespace).toBe(readlinkSync("/proc/self/ns/pid"));
    entry.child.kill("SIGTERM");
    expect((await entry.exited).code).toBe(0);
    expect(existsSync(join(scaffold!.openrigHome, "daemon.json")), "a cleanly stopped foreground daemon left its record").toBe(false);
  }, 120_000);

  // An app that finds `rig` on no PATH (Claude Desktop's Code tab, with OpenRig in a folder only a terminal's profile adds)
  // runs the `rig` this records: the node the daemon runs on and its paired CLI. It's written however the daemon starts,
  // and kept when it stops, as the endpoint it sits beside is.
  it.each([["with no launcher", {}], ["started by rig daemon start", { OPENRIG_DAEMON_STATE_BY_LAUNCHER: "1" }]] as const)(
    "%s, it records the command that runs its own rig in OpenRig's home, and keeps it when it stops", async (_case, extra) => {
      const port = await findFreePort();
      const entry = runEntry(port, extra);
      await ready(entry, port);
      const file = join(scaffold!.openrigHome, "activity-endpoint.json");
      const command = [process.execPath, resolve(HERE, "../../cli/dist/bin-wrapper.js")];
      expect(JSON.parse(readFileSync(file, "utf8")).rigCommand).toEqual(command);
      entry.child.kill("SIGTERM");
      // A signal exit has code=null: preserve the signal and daemon output if CI sees it again.
      expect(await entry.exited, entry.output()).toEqual({ code: 0, signal: null });
      expect(JSON.parse(readFileSync(file, "utf8")).rigCommand).toEqual(command);
    }, 120_000);

  // #4181: a supervised daemon records the bearer checks it started with, from its own environment, as the launcher
  // records them for a daemon it starts. The tokens are disposable, distinct, and never reach the record or the output.
  // The guarded pair route shows the check that label names; /healthz and /api/views check no bearer either way.
  it.each([
    ["both tokens", true, { operator: "configured", terminal: "configured" }, 401],
    ["no token", false, { operator: "absent", terminal: "absent" }, 404],
  ] as const)("with %s, its record names the bearer checks it started with, and never a token", async (_case, withTokens, checks, unauthenticatedPair) => {
    const operator = `op-${Math.random().toString(36).slice(2)}-4181`;
    const terminal = `term-${Math.random().toString(36).slice(2)}-4181`;
    const port = await findFreePort();
    const entry = runEntry(port, withTokens ? { OPENRIG_AUTH_BEARER_TOKEN: operator, OPENRIG_TERMINAL_BEARER_TOKEN: terminal } : {});
    await ready(entry, port);
    const raw = readFileSync(join(scaffold!.openrigHome, "daemon.json"), "utf8");
    expect(JSON.parse(raw).bearerChecks).toEqual(checks);
    const base = `http://127.0.0.1:${port}`;
    expect((await fetch(`${base}/api/hosts/pair/no-such-pair`)).status).toBe(unauthenticatedPair);
    if (withTokens) {
      const authorized = await fetch(`${base}/api/hosts/pair/no-such-pair`, { headers: { Authorization: `Bearer ${operator}` } });
      expect(authorized.status).not.toBe(401);
    }
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/api/views/list`)).status).not.toBe(401);
    entry.child.kill("SIGTERM");
    expect((await entry.exited).code).toBe(0);
    for (const token of [operator, terminal]) {
      expect(raw, "a token reached daemon.json").not.toContain(token);
      expect(entry.output(), "a token reached the daemon's output").not.toContain(token);
    }
  }, 120_000);

  it("on shutdown, preserves a record replaced after its publication", async () => {
    const port = await findFreePort();
    const entry = runEntry(port);
    await ready(entry, port);
    const file = join(scaffold!.openrigHome, "daemon.json");
    const replacement = JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), startedAt: "2000-01-01T00:00:00.000Z" });
    writeFileSync(file, replacement);
    entry.child.kill("SIGTERM");
    expect((await entry.exited).code).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(replacement);
  }, 120_000);

  it("started by rig daemon start (its launcher's marker), it leaves daemon.json to that launcher", async () => {
    const port = await findFreePort();
    const entry = runEntry(port, { OPENRIG_DAEMON_STATE_BY_LAUNCHER: "1" });
    await ready(entry, port);
    expect(existsSync(join(scaffold!.openrigHome, "daemon.json"))).toBe(false);
    entry.child.kill("SIGTERM");
    expect((await entry.exited).code).toBe(0);
  }, 120_000);

  it("on a port another process holds, it exits 69 with the listen-failure line before it opens its database", async () => {
    const port = await findFreePort();
    const holder = createServer();
    servers.push(holder);
    await new Promise<void>((done) => holder.listen({ host: "127.0.0.1", port }, () => done()));
    const entry = runEntry(port);
    const { code } = await entry.exited;
    expect(code, entry.output()).toBe(69);
    expect(entry.output()).toMatch(new RegExp(`^OPENRIG_LISTEN_FAILED EADDRINUSE 127\\.0\\.0\\.1:${port} Address already in use`, "m"));
    expect(existsSync(dbPathOf()), "the database was opened before the port check").toBe(false);
    expect(existsSync(join(scaffold!.openrigHome, "daemon.json"))).toBe(false);
  }, 120_000);

  // launchd has no way to leave one exit status unrestarted: KeepAlive's SuccessfulExit false restarts every exit but 0. So
  // the agent `rig daemon startup --print` writes names launchd as its supervisor, and its daemon ends a failed bind with 0.
  it("under launchd (the agent's supervisor marker), a held port exits 0 with the same listen-failure line, before it opens its database", async () => {
    const port = await findFreePort();
    const holder = createServer();
    servers.push(holder);
    await new Promise<void>((done) => holder.listen({ host: "127.0.0.1", port }, () => done()));
    const entry = runEntry(port, { OPENRIG_DAEMON_SUPERVISOR: "launchd" });
    const { code } = await entry.exited;
    expect(code, entry.output()).toBe(0);
    expect(entry.output()).toMatch(new RegExp(`^OPENRIG_LISTEN_FAILED EADDRINUSE 127\\.0\\.0\\.1:${port} Address already in use`, "m"));
    expect(entry.output()).toContain("launchd");
    expect(existsSync(dbPathOf()), "the database was opened before the port check").toBe(false);
    expect(existsSync(join(scaffold!.openrigHome, "daemon.json"))).toBe(false);
  }, 120_000);

  it("names only launchd: another supervisor value keeps exit 69 on a held port", async () => {
    const port = await findFreePort();
    const holder = createServer();
    servers.push(holder);
    await new Promise<void>((done) => holder.listen({ host: "127.0.0.1", port }, () => done()));
    const entry = runEntry(port, { OPENRIG_DAEMON_SUPERVISOR: "systemd" });
    const { code } = await entry.exited;
    expect(code, entry.output()).toBe(69);
  }, 120_000);

  it("on a guest activity port another process holds, it exits 69 the same way, before it opens its database", async () => {
    // The holder takes an OS-assigned port and keeps it, so the daemon port found after it can't be the same one (#4629).
    const holder = createServer();
    servers.push(holder);
    await new Promise<void>((done) => holder.listen({ host: "127.0.0.1", port: 0 }, () => done()));
    const guestPort = (holder.address() as AddressInfo).port;
    const port = await findFreePort();
    const entry = runEntry(port, { OPENRIG_GUEST_ACTIVITY_PORT: String(guestPort) });
    const { code } = await entry.exited;
    expect(code, entry.output()).toBe(69);
    expect(entry.output()).toMatch(new RegExp(`^OPENRIG_LISTEN_FAILED EADDRINUSE 127\\.0\\.0\\.1:${guestPort} Address already in use \\(EADDRINUSE\\) on OPENRIG_GUEST_ACTIVITY_PORT ${guestPort}`, "m"));
    expect(existsSync(dbPathOf()), "the database was opened before the guest port check").toBe(false);
    expect(existsSync(join(scaffold!.openrigHome, "daemon.json"))).toBe(false);
  }, 120_000);
});

describe("the daemon entry's listeners (#4101)", () => {
  it("checks every bind host at the daemon port, the Tailscale listener too, and the guest listener", () => {
    expect(entryListenEndpoints(["127.0.0.1", "100.64.0.7"], 7433, { host: "127.0.0.1", port: 7434 })).toEqual([
      { host: "127.0.0.1", port: 7433, guest: false },
      { host: "100.64.0.7", port: 7433, guest: false },
      { host: "127.0.0.1", port: 7434, guest: true },
    ]);
  });

  it("has no daemon-port endpoint for port 0, which gives each listener an ephemeral port of its own", () => {
    expect(entryListenEndpoints(["127.0.0.1", "100.64.0.7"], 0)).toEqual([]);
    expect(entryListenEndpoints(["127.0.0.1"], 0, { host: "127.0.0.1", port: 7434 })).toEqual([{ host: "127.0.0.1", port: 7434, guest: true }]);
  });

  it("publishes the primary listener's port once every listener is up, whichever comes up last", () => {
    const secondaryLast: number[] = [];
    const up = listenerTally(["127.0.0.1", "100.64.0.7"], (port) => secondaryLast.push(port));
    up("127.0.0.1", 41001);
    expect(secondaryLast, "published before every listener was up").toEqual([]);
    up("100.64.0.7", 41002);
    expect(secondaryLast).toEqual([41001]);

    const primaryLast: number[] = [];
    const upAgain = listenerTally(["127.0.0.1", "100.64.0.7"], (port) => primaryLast.push(port));
    upAgain("100.64.0.7", 41002);
    upAgain("127.0.0.1", 41001);
    expect(primaryLast).toEqual([41001]);
  });
});

describe("publishDaemonState (#4101)", () => {
  let scaffold: HermeticScaffold | undefined;
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children) child.kill("SIGKILL");
    children.length = 0;
    scaffold?.cleanup();
    scaffold = undefined;
  });
  const home = (): string => (scaffold ??= prepareHermeticEnv()).openrigHome;
  const record = (pid: number, port: number) => ({ pid, port, host: "127.0.0.1", db: "/state/openrig.sqlite", startedAt: new Date().toISOString() });
  const goneProcess = (): number => spawnSync(process.execPath, ["-e", ""]).pid!;
  const runningProcess = (): number => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    children.push(child);
    return child.pid!;
  };

  it("replaces a record left by a process that is gone, and leaves no temporary file", () => {
    const left = goneProcess();
    writeFileSync(join(home(), "daemon.json"), JSON.stringify(record(left, 7433)));
    expect(publishDaemonState(home(), record(process.pid, 7500))).toEqual({ published: true, replacedPid: left });
    expect(JSON.parse(readFileSync(join(home(), "daemon.json"), "utf8"))).toMatchObject({ pid: process.pid, port: 7500 });
    expect(readdirSync(home()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps a record naming another running process on another port, and says why", () => {
    const other = runningProcess();
    const before = JSON.stringify(record(other, 7433));
    writeFileSync(join(home(), "daemon.json"), before);
    const outcome = publishDaemonState(home(), record(process.pid, 7500));
    expect(outcome).toEqual({ published: false, reason: `it names pid ${other} on port 7433, another process still running` });
    expect(readFileSync(join(home(), "daemon.json"), "utf8")).toBe(before);
  });

  it("keeps a live record on the same port at a different bind host", () => {
    const other = runningProcess();
    const before = JSON.stringify({ ...record(other, 7500), host: "127.0.0.2" });
    writeFileSync(join(home(), "daemon.json"), before);
    expect(publishDaemonState(home(), record(process.pid, 7500)).published).toBe(false);
    expect(readFileSync(join(home(), "daemon.json"), "utf8")).toBe(before);
  });

  it("keeps the same numeric pid and endpoint recorded in another pid namespace", () => {
    const before = JSON.stringify({ ...record(process.pid, 7500), pidNamespace: "pid:[other]" });
    writeFileSync(join(home(), "daemon.json"), before);
    expect(publishDaemonState(home(), { ...record(process.pid, 7500), pidNamespace: "pid:[ours]" }).published).toBe(false);
    expect(readFileSync(join(home(), "daemon.json"), "utf8")).toBe(before);
  });

  it("replaces a running process's record that names this daemon's own port, which this daemon holds", () => {
    const other = runningProcess();
    writeFileSync(join(home(), "daemon.json"), JSON.stringify(record(other, 7500)));
    expect(publishDaemonState(home(), record(process.pid, 7500))).toEqual({ published: true, replacedPid: other });
  });

  it("reads a record with no host as 127.0.0.1, as the CLI does, so a reused pid there doesn't block publication", () => {
    const other = runningProcess();
    const { host: _host, ...hostless } = record(other, 7500);
    writeFileSync(join(home(), "daemon.json"), JSON.stringify(hostless));
    expect(publishDaemonState(home(), record(process.pid, 7500))).toEqual({ published: true, replacedPid: other });
  });

  it("at exit, removes its own record only after a clean exit, and only while the bytes are still its own", () => {
    const file = join(home(), "daemon.json");
    const published = JSON.stringify(record(process.pid, 7500), null, 2);
    writeFileSync(file, published);
    // A failed or timed-out shutdown keeps the record, as rig daemon stop keeps a target's state until a clean receipt.
    expect(removeOwnDaemonState(home(), published, 1)).toBe("kept");
    expect(readFileSync(file, "utf8")).toBe(published);
    const replacement = JSON.stringify({ ...JSON.parse(published), startedAt: "2000-01-01T00:00:00.000Z" }, null, 2);
    writeFileSync(file, replacement);
    expect(removeOwnDaemonState(home(), published, 0)).toBe("kept");
    expect(readFileSync(file, "utf8")).toBe(replacement);
    writeFileSync(file, published);
    expect(removeOwnDaemonState(home(), published, 0)).toBe("removed");
    expect(existsSync(file)).toBe(false);
    expect(removeOwnDaemonState(home(), published, 0)).toBe("absent");
  });

  it("listenerPortHeld reads a held port as held and a free one as free", async () => {
    const port = await findFreePort();
    expect(await listenerPortHeld("127.0.0.1", port)).toBe(false);
    const holder = createServer();
    await new Promise<void>((done) => holder.listen({ host: "127.0.0.1", port }, () => done()));
    try { expect(await listenerPortHeld("127.0.0.1", port)).toBe(true); }
    finally { await new Promise((done) => holder.close(done)); }
  });
});
