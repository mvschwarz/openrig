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
import { runCrossHostCommand, type SpawnFn } from "../src/cross-host-executor.js";
import { validateHostRegistry } from "../src/host-registry.js";

const CLI_ENTRY = path.resolve(import.meta.dirname, "../dist/index.js");

/** A daemon stand-in. `identity` is the host id its /healthz answers with: queue staged and staged-ack act only on a
 *  daemon that answers as the selected home's own (that home's self_host_identity). */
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

/** A home's own host id, where the CLI reads it (openrig.sqlite, table self_host_identity). */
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
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-install-destination-"));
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
    cli = path.join(dir, "rig-2");
    fs.writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${CLI_ENTRY}' "$@"\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(dir, "login bin"));
    fs.copyFileSync(cli, path.join(dir, "login bin", "rig"));
  });

  afterEach(async () => {
    await selected.close();
    await other.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** The login profile there: the other installation's home and daemon address, and, when asked, its host selection too. */
  function loginProfile(exportsSelection: boolean): void {
    fs.writeFileSync(path.join(dir, ".profile"), [
      `PATH="${path.join(dir, "login bin")}:$PATH"`,
      `OPENRIG_HOME='${loginHome}'`, `OPENRIG_URL='${other.url}'`, ...(exportsSelection ? ["OPENRIG_HOST_SELECTED=other-http"] : []),
      `export PATH OPENRIG_HOME OPENRIG_URL${exportsSelection ? " OPENRIG_HOST_SELECTED" : ""}`, "",
    ].join("\n"));
  }

  async function runAll(entry: Record<string, string>): Promise<string[]> {
    const loaded = validateHostRegistry({ hosts: [{ id: "b2", transport: "ssh", target: "b", ...entry }] }, "/fixture/hosts.yaml");
    if (!loaded.ok) throw new Error(loaded.error);
    const loginShell = ((_command: string, args: readonly string[]) =>
      spawnChild("sh", ["-c", String(args[args.length - 1])], { cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" } })) as unknown as SpawnFn;
    const outputs: string[] = [];
    for (const { argv, stdin } of COMMANDS) {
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
});
