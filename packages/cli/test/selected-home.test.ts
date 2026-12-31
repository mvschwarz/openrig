// #5755: the selected-home check runs only for a command an ssh entry ran for its selected home (the executor sets
// OPENRIG_REQUIRE_HOME_DAEMON=1), and only for a command that may reach a daemon. Ordinary local commands never see it.
// The end-to-end cases (missing, unreadable and daemon-less homes through the ssh line) are in
// ssh-remote-installation-selected-home.test.ts.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { DaemonClient } from "../src/client.js";
import { daemonFetch } from "../src/daemon-transport.js";
import { selectedHomeProblem } from "../src/selected-home.js";
import { assertSelectedEndpoint, SelectedEndpointError, selectedEndpoint, setSelectedEndpoint } from "../src/selected-endpoint.js";

describe("selectedHomeProblem", () => {
  const missing = path.join(os.tmpdir(), "selected-home-test-no-such-home");

  it("is silent without the marker, even for a home that does not exist (ordinary local commands)", () => {
    expect(selectedHomeProblem(["ps", "--json"], { OPENRIG_HOME: missing })).toBeUndefined();
    expect(selectedHomeProblem(["ps", "--json"], { OPENRIG_HOME: missing, OPENRIG_REQUIRE_HOME_DAEMON: "0" })).toBeUndefined();
  });

  it.each([["--version"], ["-V"], ["--help"], ["-h"], ["help", "ps"], []])("lets %j through with the marker: it needs no daemon", (...args) => {
    expect(selectedHomeProblem(args, { OPENRIG_HOME: missing, OPENRIG_REQUIRE_HOME_DAEMON: "1" })).toBeUndefined();
  });

  it("names the home and what is wrong with it for a command that may reach a daemon", () => {
    expect(selectedHomeProblem(["ps", "--json"], { OPENRIG_HOME: missing, OPENRIG_REQUIRE_HOME_DAEMON: "1" }))
      .toBe(`the selected OpenRig home ${missing} does not exist, so this command stopped before reaching any daemon (no other installation's is used). Start that home's daemon, or set the entry's home with rig host edit <id> --remote-home <path>.`);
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
    expect(selectedHomeProblem(["ps", "--json"])).toBeUndefined();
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
