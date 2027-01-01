// #5755: where the commands of an ssh entry's selected installation really go. The ssh hop is replaced by a local `sh -c`
// of the very line ssh would carry; the remote login profile names another installation (its home, its daemon's address
// and a saved host selection), and the program it runs is this package's built CLI. Two local daemons stand in for the
// selected one and the other one and record every request, so each case shows the health probe's and the API requests'
// destination for rig ps and both calls rig queue pull runs there (staged and staged-ack).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn as spawnChild } from "node:child_process";
import Database from "better-sqlite3";
import { runCrossHostCommand, shellQuote, type SpawnFn } from "../src/cross-host-executor.js";
import { validateHostRegistry } from "../src/host-registry.js";

const CLI_ENTRY = path.resolve(import.meta.dirname, "../dist/index.js");

/** A daemon stand-in. `identity` is the host id its /healthz answers with: queue staged and staged-ack act only on a
 *  daemon that answers as the selected home's own (that home's self_host_identity). */
interface Daemon { url: string; port: number; requests: string[]; credentials: string[]; identity: string; close: () => Promise<void> }

async function daemon(): Promise<Daemon> {
  const requests: string[] = [];
  const credentials: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    credentials.push(`${req.method} ${req.url} ${req.headers.authorization ?? "(none)"}`);
    req.resume();
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(req.url?.startsWith("/api/ps") ? "[]" : req.url?.startsWith("/healthz") ? JSON.stringify({ selfHostId: d.identity }) : "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const d: Daemon = {
    url: `http://127.0.0.1:${port}`, port, requests, credentials, identity: "unset",
    close: () => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); },
  };
  return d;
}

/** A home's own host id, where the CLI reads it (openrig.sqlite, table self_host_identity), or a database file elsewhere. */
function writeHomeIdentity(home: string, hostId: string, file = path.join(home, "openrig.sqlite")): void {
  const db = new Database(file);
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

describe.skipIf(process.platform === "win32")("the selected installation's daemon is the one rig ps and queue pull reach", () => {
  let dir: string;
  let selected: Daemon;
  let other: Daemon;
  let selectedHome: string;
  let loginHome: string;
  let cli: string;

  beforeEach(async () => {
    // The remote program is the built CLI, as client.test.ts runs it: a missing build fails here, never skips.
    expect(fs.existsSync(CLI_ENTRY), `build the CLI first (npm run build -w packages/cli): ${CLI_ENTRY}`).toBe(true);
    // Every path the shell scripts carry holds an apostrophe and a space (the folder, the node and the CLI they run), so
    // the scripts must quote each one as data.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-install-destination-it's "));
    selected = await daemon();
    other = await daemon();
    selectedHome = path.join(dir, "selected-home");
    loginHome = path.join(dir, "login-home");
    // Both homes know the other machine and have it saved as the selected host, so a command that honours the selection
    // goes there first. The selected home records its daemon (a live pid: this test's own).
    for (const home of [selectedHome, loginHome]) {
      fs.mkdirSync(home);
      fs.writeFileSync(path.join(home, "hosts.yaml"), `hosts:\n  - id: other-http\n    transport: http\n    url: ${other.url}\n`);
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ host: { selected: "other-http" } }));
    }
    fs.writeFileSync(path.join(selectedHome, "daemon.json"), JSON.stringify({ pid: process.pid, port: selected.port, host: "127.0.0.1" }));
    writeHomeIdentity(selectedHome, "selected-home-host");
    writeHomeIdentity(loginHome, "login-home-host");
    const node = path.join(dir, "node's link");
    fs.symlinkSync(process.execPath, node);
    const entryLink = path.join(dir, "cli's entry.js");
    fs.symlinkSync(CLI_ENTRY, entryLink);
    cli = path.join(dir, "rig-2");
    fs.writeFileSync(cli, `#!/bin/sh\nexec ${shellQuote(node)} ${shellQuote(entryLink)} "$@"\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(dir, "login bin"));
    fs.copyFileSync(cli, path.join(dir, "login bin", "rig"));
  });

  afterEach(async () => {
    await selected.close();
    await other.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The login profile there: the other installation's home and daemon address, when asked its host selection too, and
   *  any further variables that installation's login shell exports. Each value is quoted as data. */
  function loginProfile(exportsSelection: boolean, more: Record<string, string> = {}): void {
    const exported: Record<string, string> = {
      OPENRIG_HOME: loginHome, OPENRIG_URL: other.url, ...(exportsSelection ? { OPENRIG_HOST_SELECTED: "other-http" } : {}), ...more,
    };
    fs.writeFileSync(path.join(dir, ".profile"), [
      `PATH=${shellQuote(path.join(dir, "login bin"))}:"$PATH"`,
      ...Object.entries(exported).map(([name, value]) => `${name}=${shellQuote(value)}`),
      `export PATH ${Object.keys(exported).join(" ")}`, "",
    ].join("\n"));
  }

  async function runAll(entry: Record<string, string>, commands = COMMANDS): Promise<string[]> {
    const loaded = validateHostRegistry({ hosts: [{ id: "b2", transport: "ssh", target: "b", ...entry }] }, "/fixture/hosts.yaml");
    if (!loaded.ok) throw new Error(loaded.error);
    const loginShell = ((_command: string, args: readonly string[]) =>
      spawnChild("sh", ["-c", String(args[args.length - 1])], { cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" } })) as unknown as SpawnFn;
    const outputs: string[] = [];
    for (const { argv, stdin } of commands) {
      const result = await runCrossHostCommand(loaded.registry.hosts[0]!, argv, { spawn: loginShell, ...(stdin ? { stdin } : {}), timeoutMs: 30_000 });
      outputs.push(`${argv.slice(1, 3).join(" ")}: ${JSON.stringify(result)}`);
    }
    return outputs;
  }

  /** Every request of the three commands went to `to`, none to the other daemon, each reached the API, and no path
   *  carries a doubled slash. */
  function expectAllAt(to: Daemon, away: Daemon, outputs: string[]): void {
    const why = outputs.join("\n");
    expect(away.requests, why).toEqual([]);
    expect(to.requests.some((r) => r.startsWith("GET /healthz")), why).toBe(true);
    expect(to.requests.some((r) => r.startsWith("GET /api/ps")), why).toBe(true);
    expect(to.requests.filter((r) => r.includes("/api/queue/")).length, why).toBeGreaterThanOrEqual(2);
    expect(to.requests.filter((r) => r.split(" ")[1]!.startsWith("//")), why).toEqual([]);
  }

  // `home` is the home the command runs with, whose own daemon the selected address must be for the queue calls: the
  // selected home, or with an address alone the login shell's home.
  it.each([
    { label: "a home alone, against the login shell's address and both host selections", exportsSelection: true, home: "selected", entry: () => ({ remote_home: selectedHome }) },
    { label: "a home alone, against the selected home's saved host selection only", exportsSelection: false, home: "selected", entry: () => ({ remote_home: selectedHome }) },
    { label: "an address alone, against the login shell's address and both host selections", exportsSelection: true, home: "login", entry: () => ({ remote_url: selected.url }) },
    { label: "an address alone, against the login home's saved host selection only", exportsSelection: false, home: "login", entry: () => ({ remote_url: selected.url }) },
    { label: "an address with its one root slash", exportsSelection: true, home: "login", entry: () => ({ remote_url: `${selected.url}/` }) },
    { label: "a home, an address and a CLI", exportsSelection: true, home: "selected", entry: () => ({ remote_home: selectedHome, remote_url: selected.url, remote_cli: cli }) },
  ])("$label: every probe and request reaches the selected daemon", async ({ exportsSelection, home, entry }) => {
    loginProfile(exportsSelection);
    selected.identity = home === "selected" ? "selected-home-host" : "login-home-host";
    expectAllAt(selected, other, await runAll(entry()));
  }, 120_000);

  // Unchanged defaults: without a home or an address the login shell's own installation answers, saved selection included.
  it.each([
    { label: "no settings", entry: () => ({}) },
    { label: "a CLI alone", entry: () => ({ remote_cli: cli }) },
  ])("$label: the login shell's installation answers, as before", async ({ entry }) => {
    loginProfile(true);
    other.identity = "login-home-host";
    const outputs = await runAll(entry());
    expect(selected.requests, outputs.join("\n")).toEqual([]);
    expect(other.requests.some((r) => r.startsWith("GET /api/ps")), outputs.join("\n")).toBe(true);
    expect(other.requests.filter((r) => r.includes("/api/queue/")).length, outputs.join("\n")).toBeGreaterThanOrEqual(2);
  }, 120_000);

  // The home's own terminal credential. Each home keeps its terminal token in its terminal-token file; the login shell
  // exports another installation's as OPENRIG_TERMINAL_BEARER_TOKEN, which outranks the file. A home (alone or with an
  // address) must send its own; an address alone, a CLI alone and no settings keep the login shell's, as before.
  it.each([
    { label: "a home alone sends that home's token", to: "selected", entry: () => ({ remote_home: selectedHome }), token: "token-of-selected-home" },
    { label: "a home and an address send that home's token", to: "selected", entry: () => ({ remote_home: selectedHome, remote_url: selected.url }), token: "token-of-selected-home" },
    { label: "an address alone keeps the login shell's token", to: "selected", entry: () => ({ remote_url: selected.url }), token: "token-of-login-shell" },
    { label: "a CLI alone keeps the login shell's token", to: "other", entry: () => ({ remote_cli: cli }), token: "token-of-login-shell" },
    { label: "no settings keep the login shell's token", to: "other", entry: () => ({}), token: "token-of-login-shell" },
  ])("terminal credential: $label", async ({ to, entry, token }) => {
    loginProfile(false, { OPENRIG_TERMINAL_BEARER_TOKEN: "token-of-login-shell" });
    // No saved host selection here: send honours one before any credential, and the rows that keep the login shell's
    // installation must reach its own daemon to show which token it sends.
    for (const home of [selectedHome, loginHome]) fs.writeFileSync(path.join(home, "config.json"), "{}");
    fs.writeFileSync(path.join(selectedHome, "terminal-token"), "token-of-selected-home\n");
    fs.writeFileSync(path.join(loginHome, "terminal-token"), "token-of-login-home-file\n");
    const [target, away] = to === "selected" ? [selected, other] : [other, selected];
    const outputs = await runAll(entry(), [{ argv: ["rig", "send", "worker@team", "hello", "--json"] }]);
    const why = [...outputs, ...target.credentials].join("\n");
    expect(away.requests, why).toEqual([]);
    expect(target.credentials.filter((c) => c.startsWith("POST /api/transport/send ")), why).toEqual([`POST /api/transport/send Bearer ${token}`]);
    // No request carries another credential than the one this row selects.
    expect(target.credentials.filter((c) => c.includes("Bearer ") && !c.endsWith(`Bearer ${token}`)), why).toEqual([]);
  }, 120_000);

  // The home's own database, which holds its host id for the queue calls' check. The login shell exports another
  // installation's database as OPENRIG_DB or its legacy RIGGED_DB, which outranks the home's config and launch record. A
  // home (alone or with an address) must read its own; an address alone, a CLI alone and no settings keep the login
  // shell's, as before. The login home's own database says another id, so only an inherited database lets those rows act.
  it.each([
    { label: "a home alone reads that home's database, against OPENRIG_DB", name: "OPENRIG_DB", to: "selected", entry: () => ({ remote_home: selectedHome }), identity: "selected-home-host" },
    { label: "a home alone reads that home's database, against RIGGED_DB", name: "RIGGED_DB", to: "selected", entry: () => ({ remote_home: selectedHome }), identity: "selected-home-host" },
    { label: "a home and an address read that home's database, against OPENRIG_DB", name: "OPENRIG_DB", to: "selected", entry: () => ({ remote_home: selectedHome, remote_url: selected.url }), identity: "selected-home-host" },
    { label: "an address alone keeps the login shell's OPENRIG_DB", name: "OPENRIG_DB", to: "selected", entry: () => ({ remote_url: selected.url }), identity: "login-database-host" },
    { label: "a CLI alone keeps the login shell's OPENRIG_DB", name: "OPENRIG_DB", to: "other", entry: () => ({ remote_cli: cli }), identity: "login-database-host" },
    { label: "no settings keep the login shell's RIGGED_DB", name: "RIGGED_DB", to: "other", entry: () => ({}), identity: "login-database-host" },
  ])("database identity: $label", async ({ name, to, entry, identity }) => {
    const loginDatabase = path.join(dir, "login's database.sqlite");
    writeHomeIdentity(dir, "login-database-host", loginDatabase);
    loginProfile(false, { [name]: loginDatabase });
    const [target, away] = to === "selected" ? [selected, other] : [other, selected];
    target.identity = identity;
    const outputs = await runAll(entry(), COMMANDS.slice(1));
    const why = [...outputs, ...target.requests].join("\n");
    expect(away.requests, why).toEqual([]);
    // Each call separately: the listing once, the acknowledgement once, and nothing else of the queue.
    expect(target.requests.filter((r) => r.startsWith("GET /api/queue/pull/staged?")).length, why).toBe(1);
    expect(target.requests.filter((r) => r === "POST /api/queue/pull/v2/ack").length, why).toBe(1);
    expect(target.requests.filter((r) => r.includes("/api/queue/")).length, why).toBe(2);
  }, 120_000);
});
