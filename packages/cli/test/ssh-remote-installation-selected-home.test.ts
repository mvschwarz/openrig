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
import { spawn as spawnChild } from "node:child_process";
import Database from "better-sqlite3";
import { runCrossHostCommand, shellQuote, type CrossHostResult, type SpawnFn } from "../src/cross-host-executor.js";
import { validateHostRegistry } from "../src/host-registry.js";

const CLI_ENTRY = path.resolve(import.meta.dirname, "../dist/index.js");
const BLOCK_NETWORK = pathToFileURL(path.resolve(import.meta.dirname, "fixtures/block-network.mjs")).href;

interface Daemon { url: string; port: number; requests: string[]; identity: string; close: () => Promise<void> }

async function daemon(): Promise<Daemon> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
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

  beforeEach(async () => {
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

  async function runAll(entry: Record<string, string>): Promise<CrossHostResult[]> {
    const loaded = validateHostRegistry({ hosts: [{ id: "b2", transport: "ssh", target: "b", ...entry }] }, "/fixture/hosts.yaml");
    if (!loaded.ok) throw new Error(loaded.error);
    const loginShell = ((_command: string, args: readonly string[]) =>
      spawnChild("sh", ["-c", String(args[args.length - 1])], { cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" } })) as unknown as SpawnFn;
    const results: CrossHostResult[] = [];
    for (const { argv, stdin } of COMMANDS) {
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

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)("a home whose daemon.json can't be read", async () => {
    const home = path.join(dir, "home with a locked record");
    fs.mkdirSync(home);
    const record = path.join(home, "daemon.json");
    fs.writeFileSync(record, JSON.stringify({ pid: process.pid, port: selected.port, host: "127.0.0.1" }));
    fs.chmodSync(record, 0o000);
    // The record is unreadable for this user; the home itself can be listed.
    expect(() => fs.readFileSync(record)).toThrow(/EACCES/);
    expect(fs.readdirSync(home)).toEqual(["daemon.json"]);
    loginProfile([]);
    try {
      expectStoppedAt(home, "has a daemon.json that can't be read", await runAll({ remote_home: home }));
    } finally {
      fs.chmodSync(record, 0o644);
    }
  }, 120_000);

  // A daemon.json that is there and readable but isn't JSON is its own reason: the home's record is broken, so the
  // command stops, whether or not the home's config names a port.
  it.each([
    { label: "and no daemon port in its config", config: "{}" },
    { label: "even when its config names a daemon port", config: "port" },
  ])("a home whose daemon.json can't be parsed, $label", async ({ config }) => {
    const home = path.join(dir, "home with a broken record");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "daemon.json"), "{ this is not JSON");
    fs.writeFileSync(path.join(home, "config.json"), config === "port" ? JSON.stringify({ daemon: { port: selected.port } }) : config);
    expect(() => JSON.parse(fs.readFileSync(path.join(home, "daemon.json"), "utf8"))).toThrow(SyntaxError);
    loginProfile([selected]);
    expectStoppedAt(home, "has a daemon.json that can't be parsed", await runAll({ remote_home: home }));
  }, 120_000);

  it("a home that records no daemon (no daemon.json, and its config names no daemon port)", async () => {
    const home = path.join(dir, "home without a daemon");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "config.json"), "{}");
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
});
