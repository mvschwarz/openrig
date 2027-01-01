import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/config-store.js";
import { buildDaemonEnv, resolveBindIntent, verifyRequiredListeners } from "../src/daemon-lifecycle.js";

// OPR.0.5.5.20 — injected routing environment must never silently become daemon bind
// policy. Three seams pinned here: the env-construction passthrough (the incident's
// route B), the config-resolver intent seam (route A: ENV_MAP maps daemon.host ←
// OPENRIG_HOST, so injected env read as source="env"), and the restored listener gate.

describe("S20 — buildDaemonEnv: routing env never crosses into the daemon", () => {
  it("INCIDENT (route B): inherited OPENRIG_HOST/RIGGED_HOST from a managed environment are SCRUBBED when no intent is declared", () => {
    const env = buildDaemonEnv(
      { HOME: "/Users/op", PATH: "/bin", OPENRIG_HOST: "127.0.0.1", RIGGED_HOST: "127.0.0.1" },
      { port: 7433, db: "/tmp/t.db" }, // opts.host undefined = no operator opt-in
    );
    expect(env["OPENRIG_HOST"]).toBeUndefined();  // candidate at base: "127.0.0.1" — the outage
    expect(env["RIGGED_HOST"]).toBeUndefined();
    expect(env["OPENRIG_BIND_HOST"]).toBeUndefined();
    expect(env["HOME"]).toBe("/Users/op"); // ordinary passthrough untouched
  });

  it("declared intent exports the DEDICATED bind env plus a COHERENT routing env (seats route where the daemon binds)", () => {
    const env = buildDaemonEnv(
      { HOME: "/Users/op", OPENRIG_HOST: "10.0.0.9" }, // stale inherited routing is still ignored
      { port: 7433, host: "100.88.0.20", db: "/tmp/t.db" },
    );
    expect(env["OPENRIG_BIND_HOST"]).toBe("100.88.0.20");
    expect(env["OPENRIG_HOST"]).toBe("100.88.0.20"); // the routing half follows the DECLARED intent
  });

  it("an inherited OPENRIG_BIND_HOST passes through — the dedicated surface IS unambiguous operator opt-in", () => {
    const env = buildDaemonEnv(
      { HOME: "/Users/op", OPENRIG_BIND_HOST: "100.88.0.20" },
      { port: 7433, db: "/tmp/t.db" },
    );
    expect(env["OPENRIG_BIND_HOST"]).toBe("100.88.0.20");
  });
});

describe("S20 — resolveBindIntent (route A): the config resolver's env source never creates intent", () => {
  it("daemon.host resolved from ENV (the ENV_MAP ← OPENRIG_HOST overload) is NOT intent", () => {
    const r = resolveBindIntent({ flagHost: undefined, envBindHost: undefined, fileConfigHost: undefined });
    expect(r.explicit).toBe(false);
    expect(r.host).toBeUndefined();
  });

  it("the --host flag, a FILE-sourced daemon.host, and OPENRIG_BIND_HOST each create intent", () => {
    expect(resolveBindIntent({ flagHost: "100.1.1.1", envBindHost: undefined, fileConfigHost: undefined }))
      .toEqual({ explicit: true, host: "100.1.1.1" });
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: undefined, fileConfigHost: "127.0.0.1" }))
      .toEqual({ explicit: true, host: "127.0.0.1" });
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: "100.2.2.2", fileConfigHost: undefined }))
      .toEqual({ explicit: true, host: "100.2.2.2" });
  });

  it("no dedicated surface at all → no intent (the daemon's default multi-bind governs)", () => {
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: undefined, fileConfigHost: undefined }))
      .toEqual({ explicit: false, host: undefined });
  });

  it("the --host flag takes precedence over OPENRIG_BIND_HOST, which takes precedence over the file", () => {
    expect(resolveBindIntent({ flagHost: "100.1.1.1", envBindHost: "100.2.2.2", fileConfigHost: "127.0.0.1" }))
      .toEqual({ explicit: true, host: "100.1.1.1" });
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: "100.2.2.2", fileConfigHost: "127.0.0.1" }))
      .toEqual({ explicit: true, host: "100.2.2.2" });
  });

  it.each(["", " \t\n "])("an empty file host (%j) creates no intent", (fileConfigHost) => {
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: undefined, fileConfigHost }))
      .toEqual({ explicit: false, host: undefined });
  });

  it("a non-string file host creates no intent and does not throw", () => {
    const fileConfigHost = 123 as unknown as string;
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: undefined, fileConfigHost }))
      .toEqual({ explicit: false, host: undefined });
  });
});

describe("#5009 — file bind intent survives the injected routing environment", () => {
  let tmpDir: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "daemon-bind-provenance-"));
    configPath = join(tmpDir, "config.json");
    vi.stubEnv("OPENRIG_HOST", "127.0.0.1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    ["a file-declared loopback host", "127.0.0.1"],
    ["no file declaration", undefined],
    ["a file host different from the routing host", "100.88.0.20"],
  ])("honors %s with OPENRIG_HOST set", (_label, fileHost) => {
    writeFileSync(configPath, JSON.stringify(fileHost === undefined ? {} : { daemon: { host: fileHost } }));
    const store = new ConfigStore(configPath);
    // #5009: the winning layer cannot tell whether a masked file declaration exists.
    expect(store.resolveWithSource("daemon.host")).toMatchObject({ value: "127.0.0.1", source: "env" });
    const fileConfigHost = store.resolveFileValue("daemon.host") as string | undefined;
    expect(fileConfigHost).toBe(fileHost);
    expect(resolveBindIntent({ flagHost: undefined, envBindHost: undefined, fileConfigHost }))
      .toEqual({ explicit: fileHost !== undefined, host: fileHost });
  });

  it("rig daemon startup records the file's host, as rig daemon start binds it, with OPENRIG_HOST set", async () => {
    vi.stubEnv("OPENRIG_HOME", tmpDir);
    vi.stubEnv("OPENRIG_BIND_HOST", "");
    writeFileSync(configPath, JSON.stringify({ daemon: { host: "100.88.0.20" } }));
    const { configStartOptions } = await import("../src/daemon-auto-start.js");
    expect((await configStartOptions()).host).toBe("100.88.0.20");
    const { currentStartupInstall } = await import("../src/commands/daemon.js");
    expect((await currentStartupInstall()).env.find(([key]) => key === "OPENRIG_BIND_HOST")?.[1]).toBe("100.88.0.20");
  });

  it("reads typed file values without substituting environment values or defaults", () => {
    writeFileSync(configPath, JSON.stringify({ daemon: { port: 0 }, transcripts: { enabled: false } }));
    vi.stubEnv("OPENRIG_PORT", "7555");
    vi.stubEnv("OPENRIG_TRANSCRIPTS_ENABLED", "true");
    const store = new ConfigStore(configPath);
    expect(store.resolveFileValue("daemon.port")).toBe(0);
    expect(store.resolveFileValue("transcripts.enabled")).toBe(false);
    expect(store.resolveFileValue("daemon.host")).toBeUndefined();
    expect(() => store.resolveFileValue("no.such.key")).toThrow(/Unknown config key/);
  });

  it("rejects invalid file values even when a valid environment override masks them", () => {
    writeFileSync(configPath, JSON.stringify({ daemon: { port: -1 } }));
    vi.stubEnv("OPENRIG_PORT", "7555");
    const store = new ConfigStore(configPath);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(store.resolveWithSource("daemon.port")).toMatchObject({ value: 7555, source: "env" });
      expect(store.resolveFileValue("daemon.port")).toBeUndefined();
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("file value for daemon.port rejected"));
    } finally {
      stderr.mockRestore();
    }
  });

  it("treats persisted legacy workspace defaults as absent file overrides", () => {
    const workspaceRoot = join(tmpDir, "workspace");
    vi.stubEnv("OPENRIG_WORKSPACE_ROOT", workspaceRoot);
    writeFileSync(configPath, JSON.stringify({
      workspace: { root: workspaceRoot, slicesRoot: join(workspaceRoot, "slices"), steeringPath: join(workspaceRoot, "steering", "STEERING.md") },
    }));
    const store = new ConfigStore(configPath);
    expect(store.resolveFileValue("workspace.slices_root")).toBeUndefined();
    expect(store.resolveFileValue("workspace.steering_path")).toBeUndefined();
  });
});

describe("S20 — the restored listener gate: adoption fails loudly on a dropped listener", () => {
  // r2 re-review repair: the probe is TRI-STATE — "healthy" | "unhealthy" |
  // "indeterminate". Positive bad-bind evidence (refused connection / explicit
  // unhealthy answer) may kill; a transient probe exception (timeout etc.) is
  // INDETERMINATE and must never be promoted to missing-listener evidence.
  const probeUp = (up: Set<string>) => async (url: string) =>
    [...up].some((h) => url.includes(h)) ? ("healthy" as const) : ("unhealthy" as const);

  it("0.5.3 REGRESSION SHAPE: default mode with tailscale detected but only loopback bound → LOUD failure naming the missing listener", async () => {
    const r = await verifyRequiredListeners({
      bind: { mode: "default", hosts: ["127.0.0.1"], tailscaleDetected: true },
      port: 7433,
      probe: probeUp(new Set(["127.0.0.1"])),
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toMatch(/listener/i);
    expect(r.reason).toMatch(/tailscale/i);
  });

  it("default mode, both listeners bound and probed → pass with each verified by its own healthz", async () => {
    const r = await verifyRequiredListeners({
      bind: { mode: "default", hosts: ["127.0.0.1", "100.95.124.60"], tailscaleDetected: true },
      port: 7433,
      probe: probeUp(new Set(["127.0.0.1", "100.95.124.60"])),
    });
    expect(r).toEqual({ ok: true, verified: ["127.0.0.1", "100.95.124.60"] });
  });

  it("a REPORTED host whose probe fails is a missing listener — binding evidence beats config echo", async () => {
    const r = await verifyRequiredListeners({
      bind: { mode: "default", hosts: ["127.0.0.1", "100.95.124.60"], tailscaleDetected: true },
      port: 7433,
      probe: probeUp(new Set(["127.0.0.1"])), // reported but unreachable
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.missing).toContain("100.95.124.60");
  });

  it("r2 REPAIR: a one-shot probe EXCEPTION is INDETERMINATE — never promoted to missing-listener evidence", async () => {
    let tailAttempts = 0;
    const r = await verifyRequiredListeners({
      bind: { mode: "default", hosts: ["127.0.0.1", "100.64.0.9"], tailscaleDetected: true },
      port: 7433,
      probe: async (url) => {
        if (url.includes("100.64.0.9")) {
          tailAttempts++;
          return "indeterminate"; // the wiring maps a thrown timeout here — provenance preserved
        }
        return "healthy";
      },
    });
    expect(tailAttempts).toBe(1);
    expect(r.ok).toBe("indeterminate"); // NOT false — no SIGTERM evidence exists
    if (r.ok === "indeterminate") {
      expect(r.reason).toMatch(/indeterminate|could not be checked/i);
      expect(r.hosts).toEqual(["100.64.0.9"]);
    }
  });

  it("a MISSING listener fails the gate even while another listener is indeterminate", async () => {
    const r = await verifyRequiredListeners({
      bind: { mode: "default", hosts: ["127.0.0.1", "100.64.0.9", "100.64.0.10"], tailscaleDetected: true },
      port: 7433,
      probe: async (url) => url.includes("100.64.0.9") ? "indeterminate" : url.includes("100.64.0.10") ? "unhealthy" : "healthy",
    });
    expect(r.ok).toBe(false);
    if (r.ok === false) expect(r.missing).toEqual(["100.64.0.10"]);
  });

  it("explicit mode requires exactly the declared host", async () => {
    const ok = await verifyRequiredListeners({
      bind: { mode: "explicit", hosts: ["100.88.0.20"], tailscaleDetected: true },
      port: 7433,
      probe: probeUp(new Set(["100.88.0.20"])),
    });
    expect(ok.ok).toBe(true);
    const bad = await verifyRequiredListeners({
      bind: { mode: "explicit", hosts: ["100.88.0.20"], tailscaleDetected: false },
      port: 7433,
      probe: probeUp(new Set()),
    });
    expect(bad.ok).toBe(false);
  });
});

// ── r2 re-review repair: the gate at the START level — probe error PROVENANCE ──
// A transient probe exception on a newly started daemon must never SIGTERM it;
// only positive bad-bind evidence (refused connection / explicit unhealthy) kills.
import { startDaemon, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { EventEmitter } from "node:events";

function gateDeps(tailBehavior: (attempt: number) => "ok" | "throw-timeout" | "throw-refused") {
  let tailAttempts = 0;
  let spawned = false;
  const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
  const kill = vi.fn(() => { child.exitCode = 0; child.emit("exit", 0, "SIGTERM"); return true; });
  const bindBody = { pid: 4242, bind: { mode: "default", hosts: ["127.0.0.1", "100.64.0.9"], tailscaleDetected: true } };
  const deps: LifecycleDeps = {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => { spawned = true; return child as never; }),
    fetch: vi.fn(async (url: string) => {
      if (!spawned) throw new Error("connect ECONNREFUSED (nothing on the port yet)");
      if (url.includes("100.64.0.9")) {
        tailAttempts++;
        const behavior = tailBehavior(tailAttempts);
        if (behavior === "throw-timeout") throw new Error("fetch timeout while probing");
        if (behavior === "throw-refused") {
          const err = new Error("fetch failed") as Error & { cause?: { code: string } };
          err.cause = { code: "ECONNREFUSED" };
          throw err;
        }
      }
      return { ok: true, json: async () => bindBody } as never;
    }) as never,
    kill,
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => child.exitCode === null),
  };
  return { deps, kill, tailAttempts: () => tailAttempts };
}

describe("S20 r2 repair — startDaemon gate: transient probe failure never kills a healthy daemon", () => {
  it("CONTROL: a one-shot probe TIMEOUT resolves the start WITHOUT SIGTERM (indeterminate, not evidence)", async () => {
    const { deps, kill } = gateDeps((attempt) => (attempt === 1 ? "throw-timeout" : "ok"));
    const state = await startDaemon({ port: 7433, db: "/tmp/t.db" }, deps);
    expect(state.pid).toBe(4242);
    expect(kill).not.toHaveBeenCalled(); // the reviewer's reproduction: candidate killed here
  });

  it("positive evidence still kills: a REFUSED tailscale listener SIGTERMs and fails loudly", async () => {
    const { deps, kill } = gateDeps(() => "throw-refused");
    await expect(startDaemon({ port: 7433, db: "/tmp/t.db" }, deps)).rejects.toThrow(/listener adoption gate/);
    expect(kill).toHaveBeenCalled();
  });
});
