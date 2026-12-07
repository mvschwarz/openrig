import { describe, it, expect, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import {
  getDaemonStatus,
  STATE_FILE,
  type LifecycleDeps,
  type DaemonState,
} from "../src/daemon-lifecycle.js";

import { daemonCommand } from "../src/commands/daemon.js";

// This machine's interfaces as rig daemon status reads them: none unless a test sets them.
const fakeOs = vi.hoisted(() => ({ interfaces: {} as Record<string, Array<{ address: string; family: string; internal: boolean }>> }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, networkInterfaces: () => fakeOs.interfaces };
});

// OPR.0.4.3.21 — getDaemonStatus reads event-loop wedge evidence from the
// enriched /healthz body and reports process-present/UNHEALTHY honestly.

function mockDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 12345, unref: vi.fn() }) as unknown as ChildProcess),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    sleep: async () => {},
    ...overrides,
  };
}

const RUNNING_STATE: DaemonState = {
  pid: 4242,
  port: 7433,
  host: "127.0.0.1",
  db: "x.db",
  startedAt: "2026-07-02T00:00:00Z",
};

function runningDeps(fetchImpl: (url: string) => Promise<{ ok: boolean; json?: () => Promise<unknown> }>): LifecycleDeps {
  return mockDeps({
    exists: vi.fn((p: string) => p === STATE_FILE),
    readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(RUNNING_STATE) : null)),
    isProcessAlive: vi.fn(() => true),
    fetch: vi.fn(fetchImpl),
  });
}

describe("rig daemon status — listener diagnostics", () => {
  const bind = { mode: "default", hosts: ["127.0.0.1", "192.0.2.12"], tailscaleDetected: true };
  const listeners = bind.hosts.map(address => ({ address, port: 7433 }));

  async function statusOutput(body: object, checks: DaemonState["bearerChecks"] = { operator: "absent", terminal: "absent" }) {
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ pid: RUNNING_STATE.pid, ...body }) }));
    const deps = runningDeps(fetch);
    deps.readFile = p => p === STATE_FILE ? JSON.stringify({ ...RUNNING_STATE, bearerChecks: checks }) : null;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await daemonCommand(deps).parseAsync(["status"], { from: "user" });
      expect(fetch.mock.calls).toHaveLength(1);
      expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:7433/healthz");
      return log.mock.calls.flat().join("\n");
    } finally { log.mockRestore(); }
  }

  it("shows bound addresses and warns about both missing checks without asserting peer reachability", async () => {
    const output = await statusOutput({ bind, listeners });
    expect(output).toContain("Daemon-reported listeners: 127.0.0.1:7433, 192.0.2.12:7433");
    expect(output).toContain("Warning: listener(s) outside loopback and the tailnet (192.0.2.12:7433) have no operator or terminal bearer checks configured");
    expect(output).toContain("Reachability from other hosts was not tested");
  });

  it("warns about missing checks for an explicit loopback URL with a matching record", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:7433");
    try {
      const output = await statusOutput({ bind, listeners });
      expect(output).toContain("Bearer checks it started with: operator not configured, terminal not configured");
      expect(output).toContain("Warning: listener(s) outside loopback and the tailnet (192.0.2.12:7433) have no operator or terminal bearer checks configured");
    } finally { vi.unstubAllEnvs(); }
  });

  it("labels a legacy bind plan as unconfirmed, and distinguishes missing evidence from missing checks", async () => {
    const planned = await statusOutput({ bind });
    expect(planned).toContain("Bind plan (default; Tailscale detected): 127.0.0.1, 192.0.2.12");
    expect(planned).toContain("Daemon-reported listeners: unknown");
    expect(planned).toContain("If any of the planned hosts (192.0.2.12) bind an address outside loopback and the tailnet");
    const unknown = await statusOutput({});
    expect(unknown).toContain("Daemon-reported listeners: unknown");
    expect(unknown).not.toContain("Warning:");
    const differentPid = await statusOutput({ pid: 9999, bind, listeners });
    expect(differentPid).toContain("Bearer checks it started with: unknown");
    expect(differentPid).toContain("Daemon-reported listeners: unknown");
    expect(differentPid).not.toContain("Warning:");
  });

  it("warns conditionally for a legacy planned hostname of unknown scope, but not for loopback", async () => {
    const legacyPlan = (host: string) => ({ bind: { mode: "explicit", hosts: [host], tailscaleDetected: true } });
    const output = await statusOutput(legacyPlan("rig.example"));
    expect(output).toContain("Daemon-reported listeners: unknown");
    expect(output).toContain("Warning: If any of the planned hosts (rig.example) bind an address outside loopback and the tailnet");
    expect(output).toContain("have no operator or terminal bearer checks configured");
    for (const host of ["localhost", "LOCALHOST.", "127.42.0.1", "[::1]", "::ffff:127.0.0.1"]) {
      expect(await statusOutput(legacyPlan(host))).not.toContain("Warning:");
    }
  });

  it("warns only about the missing check and uses bound IPs over planned hostnames", async () => {
    const output = await statusOutput({
      bind: { mode: "explicit", hosts: ["fixture.example"], tailscaleDetected: false },
      listeners: [{ address: "2001:db8::12", port: 7433 }],
    }, { operator: "configured", terminal: "absent" });
    expect(output).toContain("Daemon-reported listeners: [2001:db8::12]:7433");
    expect(output).toContain("have no terminal bearer check configured");
    expect(output).not.toContain("no operator");
    expect(await statusOutput({ bind, listeners: [{ address: "::ffff:127.0.0.1", port: 7433 }] })).not.toContain("Warning:");
    expect(await statusOutput({ bind, listeners }, { operator: "configured", terminal: "operator" })).not.toContain("bearer check");
  });

  // The tailnet is reached under Tailscale's access controls, so a default Tailscale install gets no bearer reminder.
  it("gives no bearer reminder for a tailnet listener or a planned tailnet address, and still does for a local network one", async () => {
    const tailnetBind = { mode: "default", hosts: ["127.0.0.1", "100.101.102.103"], tailscaleDetected: true };
    const tailnet = await statusOutput({ bind: tailnetBind, listeners: tailnetBind.hosts.map(address => ({ address, port: 7433 })) });
    expect(tailnet).toContain("Bearer checks it started with: operator not configured, terminal not configured");
    expect(tailnet).not.toContain("Warning:");
    expect(await statusOutput({ bind: tailnetBind })).not.toContain("Warning:");
    expect(await statusOutput({ bind: { mode: "default", hosts: ["fd7a:115c:a1e0::5"], tailscaleDetected: true },
      listeners: [{ address: "fd7a:115c:a1e0::5", port: 7433 }] })).not.toContain("Warning:");
    expect(await statusOutput({ bind, listeners: [{ address: "192.168.1.20", port: 7433 }] }))
      .toContain("Warning: listener(s) outside loopback and the tailnet (192.168.1.20:7433) have no operator or terminal bearer checks configured");
  });

  const checked = { operator: "configured", terminal: "operator" } as const;

  it("warns when a bound listener is public, with the fix, and says nothing for loopback and tailnet", async () => {
    const output = await statusOutput({ bind, listeners: [{ address: "203.0.113.7", port: 7433 }] }, checked);
    expect(output).toContain("Warning: The daemon is listening on 203.0.113.7:7433, a public address.");
    expect(output).toContain("Fix: Listen on loopback and your tailnet instead");
    const tailnet = await statusOutput({ bind, listeners: [{ address: "127.0.0.1", port: 7433 }, { address: "100.101.102.103", port: 7433 }] }, checked);
    expect(tailnet).not.toContain("Warning:");
    expect(await statusOutput({ bind }, checked)).not.toContain("Warning:");
  });

  it("lists what a wildcard opens on this machine when the daemon runs here", async () => {
    fakeOs.interfaces = { lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }], eth1: [{ address: "203.0.113.7", family: "IPv4", internal: false }] };
    try {
      expect(await statusOutput({ bind, listeners: [{ address: "0.0.0.0", port: 7433 }] }, checked))
        .toContain("Warning: The daemon is listening on 0.0.0.0:7433, every interface; on this machine that includes 203.0.113.7 (public)");
    } finally { fakeOs.interfaces = {}; }
  });

  it("doesn't read this machine's interfaces as a remote OPENRIG_URL daemon's", async () => {
    vi.stubEnv("OPENRIG_URL", "http://198.51.100.9:7433");
    fakeOs.interfaces = { eth1: [{ address: "203.0.113.7", family: "IPv4", internal: false }] };
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ pid: RUNNING_STATE.pid, bind, listeners: [{ address: "0.0.0.0", port: 7433 }] }) }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await daemonCommand(runningDeps(fetch)).parseAsync(["status"], { from: "user" });
      expect(fetch).toHaveBeenCalledWith("http://198.51.100.9:7433/healthz");
      const output = log.mock.calls.flat().join("\n");
      expect(output).toContain("every interface of the daemon's machine (which addresses that opens can't be read from here");
      expect(output).not.toContain("203.0.113.7");
    } finally { log.mockRestore(); vi.unstubAllEnvs(); fakeOs.interfaces = {}; }
  });
});

describe("getDaemonStatus — event-loop evidence", () => {
  it("healthy enriched body -> healthy:true, evidence attached, no reason", async () => {
    const evidence = { lagMeanMs: 3, lagP99Ms: 9, utilization: 0.2, lastTickAgeMs: 40, healthy: true };
    const status = await getDaemonStatus(
      runningDeps(async () => ({ ok: true, json: async () => ({ status: "ok", eventLoop: evidence }) })),
    );
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(true);
    expect(status.reason).toBeUndefined();
    expect(status.eventLoop).toEqual(evidence);
  });

  it("starved loop that still answers healthz -> process-present/unhealthy with reason event-loop-starved + evidence", async () => {
    const evidence = { lagMeanMs: 900, lagP99Ms: 1200, utilization: 0.99, lastTickAgeMs: 1500, healthy: false };
    const status = await getDaemonStatus(
      runningDeps(async () => ({ ok: true, json: async () => ({ status: "ok", eventLoop: evidence }) })),
    );
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(false);
    expect(status.reason).toBe("event-loop-starved");
    expect(status.eventLoop).toEqual(evidence);
    expect(status.pid).toBe(4242);
    expect(status.port).toBe(7433);
  });

  it("wedge: pid alive but healthz times out -> running (NOT stopped), unhealthy, reason unresponsive, pid+port present", async () => {
    const status = await getDaemonStatus(
      runningDeps(async () => { throw new Error("healthz probe timed out"); }),
    );
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(false);
    expect(status.reason).toBe("unresponsive");
    expect(status.pid).toBe(4242);
    expect(status.port).toBe(7433);
  });

  it("monitor-less daemon (plain {status:ok}) -> healthy, no reason, no evidence", async () => {
    const status = await getDaemonStatus(
      runningDeps(async () => ({ ok: true, json: async () => ({ status: "ok" }) })),
    );
    expect(status.healthy).toBe(true);
    expect(status.reason).toBeUndefined();
    expect(status.eventLoop).toBeUndefined();
  });
});
