// #5755: the selected-home check runs only for a command an ssh entry ran for its selected home (the executor sets
// OPENRIG_REQUIRE_HOME_DAEMON=1). It runs before dispatch for every such invocation, rig auth included, so it can warn
// there too; only a command that needs a daemon stops when the home names none. Ordinary local commands never see it.
// The end-to-end cases (missing, unreadable and daemon-less homes through the ssh line) are in
// ssh-remote-installation-selected-home.test.ts.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Command } from "commander";
import { DaemonClient } from "../src/client.js";
import { runProgram } from "../src/cli-error.js";
import { daemonFetch } from "../src/daemon-transport.js";
import { checkSelectedHome, markNeedsNoDaemon } from "../src/selected-home.js";
import { assertSelectedEndpoint, SelectedEndpointError, selectedEndpoint, selectedRecordUnusable, setSelectedEndpoint } from "../src/selected-endpoint.js";

describe("checkSelectedHome", () => {
  const missing = path.join(os.tmpdir(), "selected-home-test-no-such-home");

  it("is silent without the marker, even for a home that does not exist (ordinary local commands)", () => {
    expect(checkSelectedHome(["ps", "--json"], { OPENRIG_HOME: missing })).toEqual({});
    expect(checkSelectedHome(["ps", "--json"], { OPENRIG_HOME: missing, OPENRIG_REQUIRE_HOME_DAEMON: "0" })).toEqual({});
  });

  it.each([["--version"], ["-V"], ["--help"], ["-h"], ["help", "ps"], []])("lets %j through with the marker: it needs no daemon", (...args) => {
    expect(checkSelectedHome(args, { OPENRIG_HOME: missing, OPENRIG_REQUIRE_HOME_DAEMON: "1" })).toEqual({});
  });

  it("names the home and what is wrong with it for a command that may reach a daemon", () => {
    expect(checkSelectedHome(["ps", "--json"], { OPENRIG_HOME: missing, OPENRIG_REQUIRE_HOME_DAEMON: "1" }).problem)
      .toBe(`the selected OpenRig home ${missing} does not exist, so this command stopped before reaching any daemon (no other installation's is used). Start that home's daemon, or set the entry's home with rig host edit <id> --remote-home <path>.`);
  });
});

// Only a command that talks to a daemon stops when the selected home names none; one marked as needing no daemon runs.
// Each run of the same program decides from its own environment: no stop, endpoint or warning carries into the next.
describe("the selected-home stop at dispatch", () => {
  const names = ["OPENRIG_REQUIRE_HOME_DAEMON", "OPENRIG_HOME"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  let home: string;
  let ran: string[];
  let program: Command;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "selected-home-dispatch-"));
    ran = [];
    program = new Command("rig");
    program.command("ps").action(() => { ran.push("ps"); });
    const group = program.command("auth");
    group.command("list").action(() => { ran.push("auth list"); });
    markNeedsNoDaemon(group);
  });

  afterEach(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function run(args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runProgram(program, ["node", "rig", ...args], { out: (l) => out.push(l), err: (l) => err.push(l), exit: () => {} });
    return { code, out, err };
  }

  it("stops a daemon command before its action, runs a marked one, and keeps nothing for the next run", async () => {
    process.env.OPENRIG_REQUIRE_HOME_DAEMON = "1";
    process.env.OPENRIG_HOME = path.join(home, "no such home");
    const stopped = await run(["ps"]);
    expect(stopped.code).toBe(1);
    expect(stopped.err.join("\n")).toContain("does not exist, so this command stopped before reaching any daemon");
    expect(ran).toEqual([]);
    expect((await run(["auth", "list"])).code).toBe(0);
    expect(ran).toEqual(["auth list"]);
    // The next run of the same program has no marker: the earlier problem is gone, and one hook serves both.
    delete process.env.OPENRIG_REQUIRE_HOME_DAEMON;
    expect((await run(["ps"])).code).toBe(0);
    expect(ran).toEqual(["auth list", "ps"]);
    expect((program as unknown as { _lifeCycleHooks: { preAction: unknown[] } })._lifeCycleHooks.preAction).toHaveLength(1);
  });

  it("sets the endpoint and the unusable-record mark for one run only", async () => {
    process.env.OPENRIG_REQUIRE_HOME_DAEMON = "1";
    process.env.OPENRIG_HOME = home;
    fs.writeFileSync(path.join(home, "daemon.json"), "null");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { port: 17571 } }));
    const warned = await run(["ps"]);
    expect(warned.code).toBe(0);
    expect(warned.err.join("\n")).toContain(`warning: the selected OpenRig home ${home} has a daemon.json (${path.join(home, "daemon.json")}) that names no usable daemon endpoint`);
    expect(selectedEndpoint()).toBe("http://127.0.0.1:17571");
    expect(selectedRecordUnusable()).toBe(true);
    // A later run for a home that names no daemon keeps neither.
    process.env.OPENRIG_HOME = path.join(home, "no such home");
    expect((await run(["ps"])).code).toBe(1);
    expect(selectedEndpoint()).toBeUndefined();
    expect(selectedRecordUnusable()).toBe(false);
  });
});

// The endpoint a selected home's command resolved at its start is the only one it may use: a later lookup that would give
// another address (the config or the default, once the home's record is gone) stops before any request. Nothing here
// connects; the end-to-end lifecycle cases are in ssh-remote-installation-selected-home.test.ts.
describe("the selected endpoint", () => {
  const names = ["OPENRIG_REQUIRE_HOME_DAEMON", "OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOME", "OPENRIG_PORT", "RIGGED_PORT", "OPENRIG_HOST", "RIGGED_HOST"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  let home: string;

  beforeEach(() => {
    for (const name of names) delete process.env[name];
    setSelectedEndpoint("http://127.0.0.1:17555");
    home = fs.mkdtempSync(path.join(os.tmpdir(), "selected-endpoint-"));
  });

  afterEach(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    fs.rmSync(home, { recursive: true, force: true });
  });

  // The check reads each file once and the endpoint comes from those bytes; changing or removing the file afterwards
  // leaves the command on that endpoint, never another one or the default.
  it.each([
    { label: "its daemon.json is rewritten to another port", file: "daemon.json", first: { pid: process.pid, port: 17561, host: "127.0.0.1" }, then: { pid: process.pid, port: 17562, host: "127.0.0.1" } },
    { label: "its daemon.json is removed", file: "daemon.json", first: { pid: process.pid, port: 17563, host: "127.0.0.1" }, then: undefined },
    { label: "its config.json is rewritten to another port", file: "config.json", first: { daemon: { port: 17564 } }, then: { daemon: { port: 17565 } } },
    { label: "its config.json is removed", file: "config.json", first: { daemon: { port: 17566 } }, then: undefined },
  ])("keeps the endpoint the check resolved when, after it, $label", ({ file, first, then }) => {
    process.env.OPENRIG_HOME = home;
    process.env.OPENRIG_REQUIRE_HOME_DAEMON = "1";
    const target = path.join(home, file);
    fs.writeFileSync(target, JSON.stringify(first));
    const port = "port" in first ? first.port : first.daemon.port;
    expect(checkSelectedHome(["ps", "--json"])).toEqual({});
    if (then) fs.writeFileSync(target, JSON.stringify(then));
    else fs.rmSync(target);
    expect(selectedEndpoint()).toBe(`http://127.0.0.1:${port}`);
    expect(new DaemonClient().baseUrl).toBe(`http://127.0.0.1:${port}`);
    expect(() => new DaemonClient("http://127.0.0.1:7433")).toThrow(SelectedEndpointError);
  });

  it("is what a selected home's argumentless client uses, and no client or transport is built for another daemon", () => {
    process.env.OPENRIG_REQUIRE_HOME_DAEMON = "1";
    expect(selectedEndpoint()).toBe("http://127.0.0.1:17555");
    expect(new DaemonClient().baseUrl).toBe("http://127.0.0.1:17555");
    expect(() => assertSelectedEndpoint("http://127.0.0.1:17555/healthz")).not.toThrow();
    expect(() => new DaemonClient("http://127.0.0.1:7433")).toThrow(SelectedEndpointError);
    expect(() => daemonFetch("http://127.0.0.1:7433")).toThrow("so this command stopped before reaching http://127.0.0.1:7433");
    expect(() => assertSelectedEndpoint("http://127.0.0.1:17556/healthz")).toThrow(SelectedEndpointError);
  });

  it("changes nothing for any other command", () => {
    expect(selectedEndpoint()).toBeUndefined();
    expect(() => assertSelectedEndpoint("http://127.0.0.1:7433/healthz")).not.toThrow();
    expect(new DaemonClient("http://127.0.0.1:7433").baseUrl).toBe("http://127.0.0.1:7433");
  });
});
