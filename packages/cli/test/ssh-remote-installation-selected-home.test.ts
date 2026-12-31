// #5755: an ssh entry's selected home must answer for itself. With remote_home and no remote_url, a home that is missing,
// can't be read or records no daemon must stop the remote command with an error that names it, instead of the CLI falling
// back to the default daemon address (127.0.0.1:7433), which on such a machine is another installation's.
//
// The ssh hop is a local `sh -c` of the very line ssh would carry, the remote program is this package's built CLI, and a
// preload (fixtures/block-network.mjs) records every TCP connection it opens and lets through only the local recording
// daemons a case allows, so no case can reach a real daemon.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn as spawnChild, spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { REQUIRE_HOME_DAEMON_ENV, runCrossHostCommand, shellQuote, type CrossHostResult, type SpawnFn } from "../src/cross-host-executor.js";
import { validateHostRegistry } from "../src/host-registry.js";

const CLI_ENTRY = path.resolve(import.meta.dirname, "../dist/index.js");
const BLOCK_NETWORK = pathToFileURL(path.resolve(import.meta.dirname, "fixtures/block-network.mjs")).href;

interface Daemon { url: string; port: number; requests: string[]; identity: string; onRequest?: () => void; close: () => Promise<void> }

async function daemon(): Promise<Daemon> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    d.onRequest?.();
    req.resume();
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(req.url?.startsWith("/api/ps") ? "[]" : req.url?.startsWith("/healthz") ? JSON.stringify({ selfHostId: d.identity }) : "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const d: Daemon = {
    url: `http://127.0.0.1:${port}`, port, requests, identity: "unset",
    close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); },
  };
  return d;
}

function writeHomeIdentity(home: string, hostId: string): void {
  const db = new Database(path.join(home, "openrig.sqlite"));
  db.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT NOT NULL)");
  db.prepare("INSERT INTO self_host_identity (singleton, host_id) VALUES (1, ?)").run(hostId);
  db.close();
}

const COMMANDS: Array<{ argv: string[]; stdin?: string }> = [
  { argv: ["rig", "ps", "--json"] },
  { argv: ["rig", "queue", "staged", "--for", "laptop-host", "--limit", "200", "--json"] },
  { argv: ["rig", "queue", "staged-ack", "--for", "laptop-host", "--sender", "host-a", "--json"],
    stdin: JSON.stringify({ acks: [{ qitemId: "qitem-a1", digest: "sha256:a1", localQitemId: "qitem-local-1" }] }) },
];

describe.skipIf(process.platform === "win32")("a selected home with no daemon of its own stops the command", () => {
  let dir: string;
  let selected: Daemon;
  let other: Daemon;
  let legacy: Daemon;
  let loginHome: string;
  let connectLog: string;
  let cli: string;
  /** The line each command's ssh hop carried, in order. */
  let sshLines: string[];

  beforeEach(async () => {
    sshLines = [];
    expect(fs.existsSync(CLI_ENTRY), `build the CLI first (npm run build -w packages/cli): ${CLI_ENTRY}`).toBe(true);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-install-selected-home-it's "));
    selected = await daemon();
    other = await daemon();
    legacy = await daemon();
    loginHome = path.join(dir, "login-home");
    fs.mkdirSync(loginHome);
    writeHomeIdentity(loginHome, "login-home-host");
    connectLog = path.join(dir, "connections.log");
    cli = path.join(dir, "rig-2");
    fs.writeFileSync(cli, `#!/bin/sh\nexec ${shellQuote(process.execPath)} --import ${shellQuote(BLOCK_NETWORK)} ${shellQuote(CLI_ENTRY)} "$@"\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(dir, "login bin"));
    fs.copyFileSync(cli, path.join(dir, "login bin", "rig"));
  });

  afterEach(async () => {
    await selected.close();
    await other.close();
    await legacy.close();
    for (const entry of fs.readdirSync(dir)) {
      try { fs.chmodSync(path.join(dir, entry), 0o755); } catch { /* a file the test didn't lock */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The login profile: the other installation's home and, unless told not to, its daemon address, and the connection rules
   *  for this case. */
  function loginProfile(allow: Daemon[], exportsUrl = true): void {
    const exported: Record<string, string> = {
      OPENRIG_HOME: loginHome, ...(exportsUrl ? { OPENRIG_URL: other.url } : {}),
      OPENRIG_TEST_CONNECT_LOG: connectLog, OPENRIG_TEST_CONNECT_ALLOW: allow.map((d) => `127.0.0.1:${d.port}`).join(","),
    };
    fs.writeFileSync(path.join(dir, ".profile"), [
      `PATH=${shellQuote(path.join(dir, "login bin"))}:"$PATH"`,
      ...Object.entries(exported).map(([name, value]) => `${name}=${shellQuote(value)}`),
      `export PATH ${Object.keys(exported).join(" ")}`, "",
    ].join("\n"));
  }

  /** Runs each command over the entry's ssh line, calling before() ahead of each one. */
  async function runAll(entry: Record<string, string>, commands = COMMANDS, before?: () => void): Promise<CrossHostResult[]> {
    const loaded = validateHostRegistry({ hosts: [{ id: "b2", transport: "ssh", target: "b", ...entry }] }, "/fixture/hosts.yaml");
    if (!loaded.ok) throw new Error(loaded.error);
    const loginShell = ((_command: string, args: readonly string[]) => {
      sshLines.push(String(args[args.length - 1]));
      return spawnChild("sh", ["-c", String(args[args.length - 1])], { cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" } });
    }) as unknown as SpawnFn;
    const results: CrossHostResult[] = [];
    for (const { argv, stdin } of commands) {
      before?.();
      results.push(await runCrossHostCommand(loaded.registry.hosts[0]!, argv, { spawn: loginShell, ...(stdin ? { stdin } : {}), timeoutMs: 30_000 }));
    }
    return results;
  }

  const connections = () => (fs.existsSync(connectLog) ? fs.readFileSync(connectLog, "utf8").split("\n").filter(Boolean) : []);

  /** Every command failed with the error that names the home, and nothing was contacted: no connection, no request. */
  function expectStoppedAt(home: string, reason: string, results: CrossHostResult[]): void {
    const why = JSON.stringify({ results, connections: connections() }, null, 1);
    for (const result of results) {
      expect(result.ok, why).toBe(false);
      const text = result.ok || !("stderr" in result) ? "" : `${result.stdout}${result.stderr}`;
      expect(text, why).toContain(`the selected OpenRig home ${home} ${reason}`);
    }
    expect(connections(), why).toEqual([]);
    expect(selected.requests, why).toEqual([]);
    expect(other.requests, why).toEqual([]);
  }

  it("a home that does not exist", async () => {
    const home = path.join(dir, "no such home");
    expect(fs.existsSync(home)).toBe(false);
    loginProfile([]);
    expectStoppedAt(home, "does not exist", await runAll({ remote_home: home }));
  }, 120_000);

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)("a home that can't be read", async () => {
    const home = path.join(dir, "locked home");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port: selected.port, host: "127.0.0.1" }));
    fs.chmodSync(home, 0o000);
    // The home is unreadable for this user: listing it is refused.
    expect(() => fs.readdirSync(home)).toThrow(/EACCES/);
    loginProfile([]);
    expectStoppedAt(home, "can't be read", await runAll({ remote_home: home }));
  }, 120_000);

  // PR 5934, maintainer comment 8261572126: a daemon.json that is there but unusable is a warning, not a stop. The command
  // warns on stderr, naming the record and why it is unusable, and uses the selected home's own validated config endpoint.
  // With no valid endpoint there, it stops before any contact, as a home without a record does. It never takes the default
  // address, the login user's legacy record or another installation's address, and each case offers all three: the login
  // profile exports the other daemon's OPENRIG_URL, the login HOME holds a live legacy record, and the connection recorder
  // logs any attempt, the default 127.0.0.1:7433 included.
  type BadRecord = "JSON null" | "an empty object" | "an out-of-range port" | "text that isn't JSON"
    | "a file this user can't read" | "a directory" | "a FIFO" | "a real symlink loop" | "a dangling link";
  const BAD_RECORDS: Array<{ record: BadRecord; reason: string }> = [
    { record: "JSON null", reason: "names no usable daemon endpoint" },
    { record: "an empty object", reason: "names no usable daemon endpoint" },
    { record: "an out-of-range port", reason: "names no usable daemon endpoint" },
    { record: "text that isn't JSON", reason: "can't be parsed" },
    { record: "a file this user can't read", reason: "can't be read" },
    { record: "a directory", reason: "is not a regular file" },
    { record: "a FIFO", reason: "is not a regular file" },
    { record: "a real symlink loop", reason: "is a link that can't be followed" },
    { record: "a dangling link", reason: "is a link that can't be followed" },
  ];
  const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
  const output = (result: CrossHostResult) => ("stdout" in result ? `${result.stdout}${result.stderr}` : result.sshStderr);
  const stderrOf = (result: CrossHostResult) => ("stderr" in result ? result.stderr : result.sshStderr);
  const exitOf = (result: CrossHostResult) => ("remoteExitCode" in result ? result.remoteExitCode : result.failedStep);

  /** Makes the selected home's daemon.json the given bad record, checked for what it is. A record with an endpoint names
   *  the other daemon, which no case allows, so a read of it shows as a blocked attempt. */
  function writeBadRecord(record: string, kind: BadRecord): void {
    const withEndpoint = (port: number) => JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" });
    if (kind === "JSON null") fs.writeFileSync(record, "null");
    else if (kind === "an empty object") fs.writeFileSync(record, "{}");
    else if (kind === "an out-of-range port") fs.writeFileSync(record, withEndpoint(65536));
    else if (kind === "text that isn't JSON") {
      fs.writeFileSync(record, "{ this is not JSON");
      expect(() => JSON.parse(fs.readFileSync(record, "utf8"))).toThrow(SyntaxError);
    } else if (kind === "a file this user can't read") {
      fs.writeFileSync(record, withEndpoint(other.port));
      fs.chmodSync(record, 0o000);
      expect(() => fs.readFileSync(record)).toThrow(/EACCES/);
    } else if (kind === "a directory") fs.mkdirSync(record);
    else if (kind === "a FIFO") {
      expect(spawnSync("mkfifo", [record]).status).toBe(0);
      expect(fs.lstatSync(record).isFIFO()).toBe(true);
    } else if (kind === "a real symlink loop") {
      fs.symlinkSync("daemon.json", record);
      expect(() => fs.statSync(record)).toThrow(/ELOOP/);
    } else {
      fs.symlinkSync(path.join(path.dirname(record), "no such record.json"), record);
      expect(() => fs.statSync(record)).toThrow(/ENOENT/);
    }
    // The entry is there, so the home has a daemon.json.
    expect(fs.readdirSync(path.dirname(record))).toContain("daemon.json");
  }

  /** Runs `run` while, for a FIFO record, the test opens the FIFO for writing every 200 ms. A command that opens the FIFO
   *  waits there for a writer; each open lets one waiting reader go on (to an empty read) and is counted. */
  async function countingFifoReaders<T>(record: string, isFifo: boolean, run: () => Promise<T>): Promise<{ value: T; fifoReadersReleased: number }> {
    let fifoReadersReleased = 0;
    const releaser = isFifo ? setInterval(() => {
      try {
        fs.closeSync(fs.openSync(record, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
        fifoReadersReleased += 1;
      } catch { /* ENXIO: no reader is waiting */ }
    }, 200) : undefined;
    try {
      return { value: await run(), fifoReadersReleased };
    } finally {
      if (releaser) clearInterval(releaser);
    }
  }

  // Port 0 passes the config's own check (it is a bind setting there) but is no daemon a client can reach.
  const CONFIGS = ["a valid daemon port", "no daemon port", "an invalid daemon port", "daemon port 0"] as const;
  const configText = (config: (typeof CONFIGS)[number]) => config === "a valid daemon port"
    ? JSON.stringify({ daemon: { port: selected.port } }) : config === "an invalid daemon port" ? JSON.stringify({ daemon: { port: 70000 } })
      : config === "daemon port 0" ? JSON.stringify({ daemon: { port: 0 } }) : "{}";

  it.for(BAD_RECORDS.flatMap((bad) => CONFIGS.map((config) => ({ ...bad, config }))))(
    "a daemon.json that is $record, with $config in the home's config", async ({ record: kind, reason, config }, { skip }) => {
      if (kind === "a file this user can't read" && IS_ROOT) skip();
      const home = path.join(dir, "home with a bad record");
      fs.mkdirSync(home);
      writeHomeIdentity(home, "selected-home-host");
      const record = path.join(home, "daemon.json");
      writeBadRecord(record, kind);
      fs.writeFileSync(path.join(home, "config.json"), configText(config));
      writeLegacyRecord();
      selected.identity = "selected-home-host";
      legacy.identity = "legacy-home-host";
      loginProfile([selected]);
      const { value: results, fifoReadersReleased } = await countingFifoReaders(record, kind === "a FIFO", () => runAll({ remote_home: home }));
      const why = JSON.stringify({ results, connections: connections(), selected: selected.requests, legacy: legacy.requests, fifoReadersReleased }, null, 1);
      console.log(`bad record, ${kind}, ${config}: exits ${results.map(exitOf).join(", ")}; `
        + `warning in ${results.filter((r) => stderrOf(r).includes(record) && stderrOf(r).includes(reason)).length} of ${results.length}; `
        + `${connections().length} attempts (${[...new Set(connections())].join(", ") || "none"}); `
        + `${selected.requests.length} selected, ${other.requests.length} other, ${legacy.requests.length} legacy requests; ${fifoReadersReleased} FIFO readers released`);
      // The entry selects a home alone, so each command carried the marker.
      expect(sshLines.length, why).toBe(results.length);
      expect(sshLines.every((line) => line.includes(`${REQUIRE_HOME_DAEMON_ENV}=1`)), why).toBe(true);
      // The warning reaches the caller on stderr, naming the record and why.
      for (const result of results) {
        expect.soft(stderrOf(result), why).toMatch(/warning/i);
        expect.soft(stderrOf(result), why).toContain(record);
        expect.soft(stderrOf(result), why).toContain(reason);
      }
      if (config === "a valid daemon port") {
        // Reason and exit: each command succeeded, with valid JSON on stdout.
        for (const result of results) {
          expect.soft(exitOf(result), why).toBe(0);
          expect.soft(() => JSON.parse("stdout" in result ? result.stdout : ""), why).not.toThrow();
        }
        // Attempts: only the config endpoint's.
        expect.soft(connections().length, why).toBeGreaterThan(0);
        expect.soft(connections().filter((c) => c !== `allowed 127.0.0.1:${selected.port}`), why).toEqual([]);
        // Recorder requests: ps, staged and staged-ack at the same home's daemon, none elsewhere.
        expect.soft(selected.requests.some((r) => r.startsWith("GET /api/ps")), why).toBe(true);
        expect.soft(selected.requests.filter((r) => r.startsWith("GET /api/queue/pull/staged?")).length, why).toBe(1);
        expect.soft(selected.requests.filter((r) => r === "POST /api/queue/pull/v2/ack").length, why).toBe(1);
      } else {
        // Reason and exit: no valid endpoint, so each command stopped and named the home.
        for (const result of results) {
          expect.soft(exitOf(result), why).toBe(1);
          expect.soft(output(result), why).toContain(`the selected OpenRig home ${home} records no daemon`);
        }
        // Attempts: none, the default address and port 0 included.
        expect.soft(connections().filter((c) => c.endsWith(":7433") || c.endsWith(":0")), why).toEqual([]);
        expect.soft(connections(), why).toEqual([]);
        // Recorder requests: none.
        expect.soft(selected.requests, why).toEqual([]);
      }
      expect.soft(other.requests, why).toEqual([]);
      expect.soft(legacy.requests, why).toEqual([]);
      // No command opened a FIFO record.
      expect.soft(fifoReadersReleased, why).toBe(0);
    }, 120_000);

  // Controls for the entry check. With no daemon.json entry the config port is reached; a link to a readable record and a
  // regular record are each used before the config port; an explicit address and a command with no settings keep their
  // daemon though a home's daemon.json is a symlink loop.
  it.each([
    { label: "no daemon.json entry: the config port's daemon is reached", entry: "none", settings: "home" },
    { label: "a link to a readable record: the record's daemon is reached, not the config port's", entry: "link", settings: "home" },
    { label: "a regular record: its daemon is reached, not the config port's", entry: "file", settings: "home" },
    { label: "an explicit address, and a symlink loop in the home: the address is reached", entry: "loop", settings: "home and address" },
    { label: "no settings, and a symlink loop in the login home: the login shell's daemon is reached", entry: "loop", settings: "none" },
  ] as const)("entry control, $label", async ({ entry, settings }) => {
    const home = settings === "none" ? loginHome : path.join(dir, "selected-home");
    if (settings !== "none") {
      fs.mkdirSync(home);
      writeHomeIdentity(home, "selected-home-host");
    }
    const record = path.join(home, "daemon.json");
    const recordText = JSON.stringify({ pid: process.pid, port: selected.port, host: "127.0.0.1" });
    if (entry === "link") {
      fs.writeFileSync(path.join(dir, "linked record.json"), recordText);
      fs.symlinkSync(path.join(dir, "linked record.json"), record);
      expect(fs.lstatSync(record).isSymbolicLink() && fs.statSync(record).isFile()).toBe(true);
    } else if (entry === "file") {
      fs.writeFileSync(record, recordText);
    } else if (entry === "loop") {
      writeBadRecord(record, "a real symlink loop");
    }
    // With no entry the config names the selected daemon; otherwise it names the other one, which isn't allowed, so a
    // fallback to the config would show as a blocked attempt and the row fails.
    if (settings !== "none") {
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { port: (entry === "none" ? selected : other).port } }));
    }
    const [target, away] = settings === "none" ? [other, selected] : [selected, other];
    target.identity = settings === "none" ? "login-home-host" : "selected-home-host";
    loginProfile([target]);
    const results = await runAll(settings === "none" ? {} : settings === "home" ? { remote_home: home } : { remote_home: home, remote_url: selected.url });
    const why = JSON.stringify({ results, connections: connections(), requests: target.requests, sshLines }, null, 1);
    console.log(`entry control, ${entry} with ${settings}: exits ${results.map(exitOf).join(", ")}; ${connections().length} attempts; `
      + `${target.requests.length} target, ${away.requests.length} away, ${legacy.requests.length} legacy requests`);
    expect(sshLines.every((line) => line.includes(`${REQUIRE_HOME_DAEMON_ENV}=1`)), why).toBe(settings === "home");
    expect(connections().length, why).toBeGreaterThan(0);
    expect(connections().every((c) => c === `allowed 127.0.0.1:${target.port}`), why).toBe(true);
    expect(away.requests, why).toEqual([]);
    expect(legacy.requests, why).toEqual([]);
    expect(target.requests.some((r) => r.startsWith("GET /api/ps")), why).toBe(true);
    expect(target.requests.filter((r) => r.startsWith("GET /api/queue/pull/staged?")).length, why).toBe(1);
    expect(target.requests.filter((r) => r === "POST /api/queue/pull/v2/ack").length, why).toBe(1);
  }, 120_000);

  it.each([
    { label: "its config names no daemon port", config: "{}" },
    { label: "its config names daemon port 0, which no client can reach", config: JSON.stringify({ daemon: { port: 0 } }) },
  ])("a home that records no daemon (no daemon.json, and $label)", async ({ config }) => {
    const home = path.join(dir, "home without a daemon");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "config.json"), config);
    loginProfile([]);
    expectStoppedAt(home, "records no daemon", await runAll({ remote_home: home }));
  }, 120_000);

  // Controls: a home that records its daemon, an address alone, a CLI alone and no settings all reach their daemon, and
  // only that one.
  it.each([
    { label: "a home that records its daemon reaches it", to: "selected", identity: "selected-home-host", entry: (home: string) => ({ remote_home: home }) },
    { label: "a home whose config names its daemon port reaches it", to: "selected", identity: "selected-home-host", config: true, entry: (home: string) => ({ remote_home: home }) },
    { label: "an address alone reaches that daemon", to: "selected", identity: "login-home-host", entry: () => ({ remote_url: selected.url }) },
    { label: "a CLI alone keeps the login shell's daemon", to: "other", identity: "login-home-host", entry: () => ({ remote_cli: cli }) },
    { label: "no settings keep the login shell's daemon", to: "other", identity: "login-home-host", entry: () => ({}) },
  ])("$label", async ({ to, identity, config, entry }) => {
    const home = path.join(dir, "selected-home");
    fs.mkdirSync(home);
    writeHomeIdentity(home, "selected-home-host");
    if (config) fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { port: selected.port } }));
    else fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port: selected.port, host: "127.0.0.1" }));
    const [target, away] = to === "selected" ? [selected, other] : [other, selected];
    target.identity = identity;
    loginProfile([target]);
    const results = await runAll(entry(home));
    const why = JSON.stringify({ results, connections: connections(), requests: target.requests }, null, 1);
    expect(away.requests, why).toEqual([]);
    expect(connections().every((c) => c === `allowed 127.0.0.1:${target.port}`), why).toBe(true);
    expect(target.requests.some((r) => r.startsWith("GET /api/ps")), why).toBe(true);
    expect(target.requests.filter((r) => r.startsWith("GET /api/queue/pull/staged?")).length, why).toBe(1);
    expect(target.requests.filter((r) => r === "POST /api/queue/pull/v2/ack").length, why).toBe(1);
  }, 120_000);

  // The login user's legacy record (~/.rigged/daemon.json, which the CLI reads when a home has no daemon.json of its own)
  // belongs to another installation. A command for a selected home never reads it: it uses that home's daemon.json, else
  // its config.json daemon.port, else it stops. An ordinary command keeps reading the legacy record as before.
  function writeLegacyRecord(): void {
    fs.mkdirSync(path.join(dir, ".rigged"));
    fs.writeFileSync(path.join(dir, ".rigged", "daemon.json"), JSON.stringify({ pid: process.pid, port: legacy.port, host: "127.0.0.1" }));
  }

  it.each([
    { label: "G1: a config daemon.port, no legacy record", config: true, record: false, legacyRecord: false },
    { label: "G2: a config daemon.port and a live legacy record", config: true, record: false, legacyRecord: true },
    { label: "G3: its own daemon.json and a live legacy record", config: false, record: true, legacyRecord: true },
  ])("legacy record, $label: from the first health request on, only the selected home's daemon is reached", async ({ config, record, legacyRecord }) => {
    const home = path.join(dir, "selected-home");
    fs.mkdirSync(home);
    writeHomeIdentity(home, "selected-home-host");
    if (config) fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { port: selected.port } }));
    if (record) fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port: selected.port, host: "127.0.0.1" }));
    if (legacyRecord) writeLegacyRecord();
    selected.identity = "selected-home-host";
    legacy.identity = "legacy-home-host";
    loginProfile([selected]);
    const results = await runAll({ remote_home: home });
    const why = JSON.stringify({ results, connections: connections(), selected: selected.requests, legacy: legacy.requests }, null, 1);
    expect(legacy.requests, why).toEqual([]);
    expect(other.requests, why).toEqual([]);
    expect(connections().every((c) => c === `allowed 127.0.0.1:${selected.port}`), why).toBe(true);
    expect(selected.requests[0], why).toBe("GET /healthz");
    expect(selected.requests.some((r) => r.startsWith("GET /api/ps")), why).toBe(true);
    expect(selected.requests.filter((r) => r.startsWith("GET /api/queue/pull/staged?")).length, why).toBe(1);
    expect(selected.requests.filter((r) => r === "POST /api/queue/pull/v2/ack").length, why).toBe(1);
  }, 120_000);

  it("legacy record, G4: a home with no daemon of its own and only a live legacy record stops before any contact", async () => {
    const home = path.join(dir, "home without a daemon");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "config.json"), "{}");
    writeLegacyRecord();
    loginProfile([]);
    const results = await runAll({ remote_home: home });
    expectStoppedAt(home, "records no daemon", results);
    expect(legacy.requests, JSON.stringify(results)).toEqual([]);
  }, 120_000);

  it("an ordinary command (no settings, no daemon address) still reads the login user's legacy record", async () => {
    writeLegacyRecord();
    legacy.identity = "login-home-host";
    loginProfile([legacy], false);
    const results = await runAll({});
    const why = JSON.stringify({ results, connections: connections(), legacy: legacy.requests }, null, 1);
    expect(selected.requests, why).toEqual([]);
    expect(other.requests, why).toEqual([]);
    expect(legacy.requests.some((r) => r.startsWith("GET /api/ps")), why).toBe(true);
    expect(legacy.requests.filter((r) => r.startsWith("GET /api/queue/pull/staged?")).length, why).toBe(1);
    expect(legacy.requests.filter((r) => r === "POST /api/queue/pull/v2/ack").length, why).toBe(1);
  }, 120_000);

  it("positive control: the connection recorder logs and refuses an attempt that is not allowed", async () => {
    loginProfile([]);
    const results = await runAll({}, [{ argv: ["rig", "ps", "--json"] }]);
    const why = JSON.stringify({ results, connections: connections() }, null, 1);
    expect(connections(), why).toContain(`blocked 127.0.0.1:${other.port}`);
    expect(other.requests, why).toEqual([]);
  }, 120_000);

  // A selected home's daemon.json can pass the startup check and then be removed by the command's own status check (a dead
  // pid with a matching clean-shutdown receipt), or go away while the command runs. The command keeps the endpoint it
  // started with: no later probe or client falls back to the config or the default address.
  const SEND = { argv: ["rig", "send", "--", "dev@team", "hello"] };
  const LIFECYCLE_COMMANDS = [...COMMANDS, SEND, { argv: ["rig", "daemon", "status"] }, { argv: ["rig", "whoami", "--session", "dev@team", "--json"] }, { argv: ["rig", "capture", "dev@team"] }];
  /** The stops a command may make without any request: the status check found the selected home's daemon down (whoami
   *  then answers from this home alone), or a later lookup would have given another address. */
  const PERMITTED_STOPS = ["\"code\":\"daemon_not_running\"", "Error: Daemon not running.", "Daemon PID is absent (stale state)",
    "\"daemonReachable\": false", "so this command stopped before reaching"];
  const OWN_PID_NAMESPACE = (() => { try { return fs.readlinkSync("/proc/self/ns/pid"); } catch { return undefined; } })();
  type RecordState = "running" | "stale" | "dead pid in another pid namespace" | "clean shutdown" | "removed during the command";

  function deadPid(): number {
    const pid = spawnSync(process.execPath, ["-e", ""]).pid;
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    return pid;
  }

  /** The selected home's daemon.json, naming the selected daemon, in the given lifecycle state. */
  function writeRecord(home: string, state: RecordState): string {
    const record = path.join(home, "daemon.json");
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    const pid = state === "running" || state === "removed during the command" ? process.pid : deadPid();
    const pidNamespace = state === "dead pid in another pid namespace" ? "pid:[1]" : OWN_PID_NAMESPACE;
    fs.writeFileSync(record, JSON.stringify({ pid, port: selected.port, host: "127.0.0.1", db: path.join(home, "openrig.sqlite"), startedAt, ...(pidNamespace ? { pidNamespace } : {}) }));
    const receipt = path.join(home, "daemon-shutdown.json");
    fs.rmSync(receipt, { force: true });
    if (state === "clean shutdown") {
      fs.writeFileSync(receipt, JSON.stringify({ schema: "openrig.daemon-shutdown/v1", pid, startedAt, completedAt: new Date(Date.now() - 1_000).toISOString(), phase: "complete", failures: [], outcome: "clean" }));
    }
    selected.onRequest = state === "removed during the command" ? () => fs.rmSync(record, { force: true }) : undefined;
    return record;
  }

  function selectedHomeWithoutConfigPort(): string {
    const home = path.join(dir, "selected-home");
    fs.mkdirSync(home);
    writeHomeIdentity(home, "selected-home-host");
    fs.writeFileSync(path.join(home, "config.json"), "{}");
    selected.identity = "selected-home-host";
    loginProfile([selected]);
    return home;
  }

  it.each([
    { label: "with a matching clean-shutdown receipt, so the status check removes the record", state: "clean shutdown" as const },
    { label: "without a receipt, so the record stays", state: "stale" as const },
  ])("send for a home whose recorded daemon has exited, $label: no attempt goes to any daemon but the selected one", async ({ state }) => {
    const home = selectedHomeWithoutConfigPort();
    const record = writeRecord(home, state);
    const results = await runAll({ remote_home: home }, [SEND]);
    const why = JSON.stringify({ results, connections: connections(), selected: selected.requests }, null, 1);
    expect(fs.existsSync(record), why).toBe(state !== "clean shutdown");
    expect(connections().filter((c) => c !== `allowed 127.0.0.1:${selected.port}`), why).toEqual([]);
    expect(selected.requests.length, why).toBeGreaterThan(0);
    expect(other.requests, why).toEqual([]);
    expect(legacy.requests, why).toEqual([]);
  }, 120_000);

  // Each command is judged on its own evidence: its connections, the selected daemon's requests while it ran, and its
  // output. It must have reached the selected daemon or made one of the permitted stops; a usage error, a setup fault or
  // any other failure without a request fails the row.
  it.each(["running", "stale", "dead pid in another pid namespace", "clean shutdown", "removed during the command"] as const)(
    "lifecycle, %s: each command's probes and requests go to the selected daemon only", async (state) => {
      const home = selectedHomeWithoutConfigPort();
      const runs: Array<{ argv: string[]; result: CrossHostResult; connections: string[]; requests: string[]; recordLeft: boolean }> = [];
      for (const command of LIFECYCLE_COMMANDS) {
        const record = writeRecord(home, state);
        fs.writeFileSync(connectLog, "");
        selected.requests.length = 0;
        const [result] = await runAll({ remote_home: home }, [command]);
        runs.push({ argv: command.argv, result: result!, connections: connections(), requests: [...selected.requests], recordLeft: fs.existsSync(record) });
      }
      const outcome = (run: (typeof runs)[number]) => {
        const text = run.result.ok || !("stderr" in run.result) ? ("stdout" in run.result ? String(run.result.stdout) : "") : `${run.result.stdout}${run.result.stderr}`;
        if (run.requests.length > 0) return `reached the selected daemon (${run.requests.length} requests)`;
        return PERMITTED_STOPS.find((stop) => text.includes(stop)) ?? `neither: ${text.slice(0, 300)}`;
      };
      console.log(`lifecycle ${state}:\n${runs.map((run) => `  ${run.argv.slice(1).join(" ")}: ${outcome(run)}; record ${run.recordLeft ? "kept" : "gone"}; ${run.connections.length} connections`).join("\n")}`);
      for (const run of runs) {
        const why = JSON.stringify(run, null, 1);
        expect(run.connections.filter((c) => c !== `allowed 127.0.0.1:${selected.port}`), why).toEqual([]);
        expect(outcome(run).startsWith("neither"), why).toBe(false);
        if (state === "running") expect(run.requests.length, why).toBeGreaterThan(0);
        // send's later lookup (an argumentless client after status removed the record) uses the selected endpoint.
        if (state === "clean shutdown" && run.argv[1] === "send") expect(run.requests.length, why).toBeGreaterThan(0);
        if (state === "removed during the command") {
          expect(run.recordLeft, why).toBe(false);
          // The record went away at the first request: a later request of ps, the queue calls and send shows the command
          // kept using the selected endpoint after it. (The later implicit lookup itself is send's clean-shutdown path,
          // where status removes the record and send builds an argumentless client: the clean shutdown row.)
          if (["ps", "queue", "send"].includes(run.argv[1]!)) expect(run.requests.slice(1).some((r) => !r.startsWith("GET /healthz")), why).toBe(true);
        }
      }
      expect(other.requests).toEqual([]);
      expect(legacy.requests).toEqual([]);
    }, 300_000);

  // Maintainer comment 8261572126, point 1: only a command that talks to a daemon needs the selected home's endpoint.
  // `rig auth list --host <entry>` here goes through this CLI's own host dispatch (run-on-host.ts and the executor's ssh
  // line) to a stand-in ssh that runs that line in a local login shell, and lists the profile saved in that machine's
  // Codex home (the login HOME's .codex, a dummy file), with no connection on either side.
  function localCaller(entry: Record<string, string>): { env: NodeJS.ProcessEnv; connectLog: string; sshLog: string } {
    const caller = path.join(dir, "caller");
    const callerHome = path.join(caller, "openrig-home");
    const bin = path.join(caller, "bin");
    fs.mkdirSync(callerHome, { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(callerHome, "hosts.yaml"), JSON.stringify({ hosts: [{ id: "b2", transport: "ssh", target: "b", ...entry }] }));
    const sshLog = path.join(caller, "ssh-lines.log");
    const ssh = path.join(bin, "ssh");
    // The caller's PATH is this folder alone, so `ssh` can only be the stand-in, never a real ssh: the TCP preload can't
    // see a separate ssh program. The stand-in sets the login shell's PATH itself, with absolute programs before that.
    fs.writeFileSync(ssh, [
      "#!/bin/sh",
      "for line; do :; done",
      `printf '%s\\n' "$line" >> ${shellQuote(sshLog)}`,
      `cd ${shellQuote(dir)} && exec /usr/bin/env -i HOME=${shellQuote(dir)} PATH=/usr/bin:/bin /bin/sh -c "$line"`, "",
    ].join("\n"), { mode: 0o755 });
    const callerConnectLog = path.join(caller, "connections.log");
    const env = { HOME: caller, PATH: bin, OPENRIG_HOME: callerHome, OPENRIG_PORT: "9",
      OPENRIG_TEST_CONNECT_LOG: callerConnectLog, OPENRIG_TEST_CONNECT_ALLOW: "" };
    // The stand-in resolves on that PATH and runs here: `command -v ssh` in a shell with the caller's PATH names it, and a
    // line through it prints in this folder's login shell.
    expect(spawnSync("/bin/sh", ["-c", "command -v ssh"], { env, encoding: "utf8" }).stdout.trim()).toBe(ssh);
    const probe = spawnSync(ssh, ["-o", "BatchMode=yes", "--", "b", "printf stand-in-ran:; pwd"], { env, encoding: "utf8" });
    expect(probe.stdout).toBe(`stand-in-ran:${fs.realpathSync(dir)}\n`);
    return { env, connectLog: callerConnectLog, sshLog };
  }

  function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawnChild(process.execPath, ["--import", BLOCK_NETWORK, CLI_ENTRY, ...args], { cwd: dir, env });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    });
  }

  it.each([
    { label: "a home that records no daemon", setup: "no daemon" },
    { label: "a home that does not exist", setup: "missing" },
    { label: "a home whose daemon.json is a real symlink loop and whose config names no daemon port", setup: "loop" },
    { label: "a home whose daemon.json is JSON null and whose config names a daemon port (the warning reaches the caller)", setup: "null" },
  ] as const)("auth list --host for $label lists that machine's saved profiles", async ({ setup }) => {
    const home = path.join(dir, setup === "missing" ? "no such home" : "home without a daemon");
    const record = path.join(home, "daemon.json");
    if (setup !== "missing") {
      fs.mkdirSync(home);
      if (setup === "loop") writeBadRecord(record, "a real symlink loop");
      if (setup === "null") writeBadRecord(record, "JSON null");
      fs.writeFileSync(path.join(home, "config.json"), setup === "null" ? JSON.stringify({ daemon: { port: selected.port } }) : "{}");
    }
    writeLegacyRecord();
    loginProfile([]);
    fs.mkdirSync(path.join(dir, ".codex", "auth-profiles"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, ".codex", "auth-profiles", "dummy-remote-profile.json"), "{}", { mode: 0o600 });
    const caller = localCaller({ remote_home: home });
    const run = await runCli(["auth", "list", "--runtime", "codex", "--host", "b2"], caller.env);
    const callerConnections = fs.existsSync(caller.connectLog) ? fs.readFileSync(caller.connectLog, "utf8").split("\n").filter(Boolean) : [];
    const lines = fs.existsSync(caller.sshLog) ? fs.readFileSync(caller.sshLog, "utf8") : "";
    const why = JSON.stringify({ run, callerConnections, connections: connections(), lines }, null, 1);
    console.log(`auth list --host, ${setup}: exit ${run.status}; profile listed ${run.stdout.split("\n").includes("dummy-remote-profile")}; `
      + `${callerConnections.length} caller and ${connections().length} remote attempts; `
      + `${selected.requests.length} selected, ${other.requests.length} other, ${legacy.requests.length} legacy requests`);
    // The dispatch carried the entry's home alone, with the marker.
    expect(lines, why).toContain(`${REQUIRE_HOME_DAEMON_ENV}=1`);
    // Reason and exit: the command ran there and its answer came back.
    expect.soft(run.status, why).toBe(0);
    expect.soft(run.stdout.split("\n"), why).toContain("dummy-remote-profile");
    expect.soft(run.stderr, why).toContain("[via host=b2");
    if (setup === "null") {
      expect.soft(run.stderr, why).toMatch(/warning/i);
      expect.soft(run.stderr, why).toContain(record);
      expect.soft(run.stderr, why).toContain("names no usable daemon endpoint");
    }
    // Attempts: none here or there.
    expect.soft(callerConnections, why).toEqual([]);
    expect.soft(connections(), why).toEqual([]);
    // Recorder requests: none.
    expect.soft(selected.requests, why).toEqual([]);
    expect.soft(other.requests, why).toEqual([]);
    expect.soft(legacy.requests, why).toEqual([]);
  }, 120_000);

  // Point 1 keeps the no-fallback rule for every command that talks to a daemon. With no endpoint, each command below (more
  // than ps and the queue calls, and crash-cart, which probes on its own) stops before any connection and names the home,
  // though a live legacy record and the login shell's address are there. A local command (config get) runs.
  it("no endpoint: each daemon command stops before any contact and names the home; a local command runs", async () => {
    const home = path.join(dir, "home without a daemon");
    fs.mkdirSync(home);
    writeHomeIdentity(home, "selected-home-host");
    fs.writeFileSync(path.join(home, "config.json"), "{}");
    writeLegacyRecord();
    loginProfile([]);
    const runs: Array<{ argv: string[]; result: CrossHostResult; connections: string[] }> = [];
    for (const command of [...LIFECYCLE_COMMANDS, { argv: ["rig", "crash-cart", "--json"] }, { argv: ["rig", "config", "get", "daemon.host"] }]) {
      fs.writeFileSync(connectLog, "");
      const [result] = await runAll({ remote_home: home }, [command]);
      runs.push({ argv: command.argv, result: result!, connections: connections() });
    }
    const reason = `the selected OpenRig home ${home} records no daemon`;
    console.log(`no endpoint:\n${runs.map((run) => `  ${run.argv.slice(1).join(" ")}: exit ${exitOf(run.result)}; reason ${output(run.result).includes(reason)}; ${run.connections.length} attempts`).join("\n")}`);
    for (const run of runs) {
      const why = JSON.stringify(run, null, 1);
      if (run.argv[1] === "config") {
        expect.soft(exitOf(run.result), why).toBe(0);
        expect.soft("stdout" in run.result ? run.result.stdout.trim() : "", why).toBe("127.0.0.1");
      } else {
        expect.soft(exitOf(run.result), why).toBe(1);
        expect.soft(output(run.result), why).toContain(reason);
      }
      expect.soft(run.connections.filter((c) => c.endsWith(":7433") || c.endsWith(":0")), why).toEqual([]);
      expect.soft(run.connections, why).toEqual([]);
    }
    expect.soft(selected.requests).toEqual([]);
    expect.soft(other.requests).toEqual([]);
    expect.soft(legacy.requests).toEqual([]);
  }, 300_000);

  // The later daemon handling of a command with a bad record (its status check, record cleanup, send's later client) must
  // neither crash on the record nor try its port: each command's probes and requests go to the config endpoint only.
  it.for(["JSON null", "an empty object", "an out-of-range port", "a real symlink loop", "a FIFO"] as const)(
    "later handling, a daemon.json that is %s and a config port: no crash, no invalid port, no other destination", async (kind) => {
      const home = path.join(dir, "home with a bad record");
      fs.mkdirSync(home);
      writeHomeIdentity(home, "selected-home-host");
      const record = path.join(home, "daemon.json");
      writeBadRecord(record, kind);
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { port: selected.port } }));
      writeLegacyRecord();
      selected.identity = "selected-home-host";
      loginProfile([selected]);
      const runs: Array<{ argv: string[]; result: CrossHostResult; connections: string[]; requests: string[]; fifoReadersReleased: number }> = [];
      for (const command of LIFECYCLE_COMMANDS.slice(COMMANDS.length)) {
        fs.writeFileSync(connectLog, "");
        selected.requests.length = 0;
        const { value: [result], fifoReadersReleased } = await countingFifoReaders(record, kind === "a FIFO", () => runAll({ remote_home: home }, [command]));
        runs.push({ argv: command.argv, result: result!, connections: connections(), requests: [...selected.requests], fifoReadersReleased });
      }
      console.log(`later handling ${kind}:\n${runs.map((run) => `  ${run.argv.slice(1).join(" ")}: exit ${exitOf(run.result)}; ${run.requests.length} requests; `
        + `${run.connections.length} attempts; ${run.fifoReadersReleased} FIFO readers released`).join("\n")}`);
      for (const run of runs) {
        const why = JSON.stringify(run, null, 1);
        // No crash and no refused address.
        expect.soft(output(run.result), why).not.toMatch(/TypeError|Cannot read properties/);
        expect.soft(output(run.result), why).not.toContain("so this command stopped before reaching");
        // Attempts: only the config endpoint's, never port 65536 or another daemon.
        expect.soft(run.connections.filter((c) => c !== `allowed 127.0.0.1:${selected.port}`), why).toEqual([]);
        // Recorder requests: send and daemon status reach the same home's daemon.
        if (["send", "daemon"].includes(run.argv[1]!)) expect.soft(run.requests.length, why).toBeGreaterThan(0);
        expect.soft(run.fifoReadersReleased, why).toBe(0);
      }
      expect.soft(other.requests).toEqual([]);
      expect.soft(legacy.requests).toEqual([]);
    }, 300_000);
});
