// Core rewrites the Studio UI's config when the local identity changes (a new rig brings a lead, a lead goes, the
// customer seat or the owner's name changes). A UI whose package.json declares `config-reload:lead` re-reads lead,
// customer, owner and humanPrincipals from that file itself, so Core leaves it running when its change is limited to
// those keys. Every other change, and every UI without the capability, restarts as before.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localStudioComposition, STUDIO_FILES_SETTING_NOTICE, type LocalStudioCompositionOptions, type TeamFolder } from "../src/domain/studio-local-composition.js";

const mocks = vi.hoisted(() => ({
  serve: vi.fn(), createDaemon: vi.fn(), identity: vi.fn(), packagedStudio: vi.fn(), startManagedStudio: vi.fn(), zone: vi.fn(), teamRoots: vi.fn(),
}));
// ui.timezone as the settings give it (studioOwnerTimeZone, tested on its own in studio-owner-timezone.test.ts); the rest is real.
vi.mock("../src/domain/studio-local-composition.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/domain/studio-local-composition.js")>(), studioOwnerTimeZone: mocks.zone,
}));
vi.mock("@hono/node-server", () => ({ serve: mocks.serve }));
vi.mock("../src/startup.js", () => ({ createDaemon: mocks.createDaemon }));
vi.mock("../src/server.js", () => ({ createGuestActivityApp: vi.fn() }));
vi.mock("../src/domain/studio-local-identity.js", () => ({ localStudioIdentity: mocks.identity, registerInstallingPerson: async () => ({}), teamFolderRoots: mocks.teamRoots }));
// The payload and the Studio start are fakes; reading the UI's capabilities and writing its config are Core's own.
vi.mock("../src/domain/studio-startup.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/domain/studio-startup.js")>(),
  packagedStudio: mocks.packagedStudio, startManagedStudio: mocks.startManagedStudio,
}));
// Run Core's own Studio cleanup before deleting a fixture: a pending retry must not start in the next fixture's environment.
vi.mock("../src/daemon-shutdown.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/daemon-shutdown.js")>();
  return { ...actual, createDaemonShutdown: (options: Parameters<typeof actual.createDaemonShutdown>[0]) => {
    const studio = options.phases.find(([name]) => name === "studio");
    if (studio) cleanups.push(async () => { await studio[1]({ remainingMs: () => actual.DAEMON_SHUTDOWN_TIMEOUT_MS }); });
    return actual.createDaemonShutdown(options);
  } };
});
import { studioUiCapabilities, writeStudioUiConfig } from "../src/domain/studio-startup.js";

const CAPABLE = JSON.stringify({ name: "@openrig/studio-ui", type: "module", openrig: { capabilities: ["config-reload:lead"] } }, null, 2);
const PLAIN = JSON.stringify({ name: "@openrig/studio-ui", type: "module" }, null, 2);
type Identity = { lead?: string; customer?: string; ownerName?: string; peopleError?: string };
const ADA: Identity = { lead: "operator@kernel", customer: "owner@external", ownerName: "Ada" };
type Zone = { ok: true; zone?: string } | { ok: false; reason: string };
/** A person who saved America/Los_Angeles (equal to the setting's built-in default, which on its own gives no zone). */
const PACIFIC: Zone = { ok: true, zone: "America/Los_Angeles" };
const UNSET: Zone = { ok: true };

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

function tempRoot(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-identity-reload-")));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function restoreEnv(key: string, value: string): void {
  const prior = process.env[key];
  process.env[key] = value;
  cleanups.push(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
}

/** Starts Core with a fake Studio runtime over a payload whose UI has `packageJson` (null: none), and waits for ready. */
async function bootStudio(packageJson: string | null, identity: Identity, startConfig: (config: Record<string, unknown>) => void = () => {},
  { expectReady = true, zone = PACIFIC, ports = [9440], studioConfig, initialTeams = [], compositionRoots }: { expectReady?: boolean; zone?: Zone; ports?: number[]; studioConfig?: Record<string, unknown>; initialTeams?: TeamFolder[]; compositionRoots?: LocalStudioCompositionOptions["roots"] } = {}) {
  const root = tempRoot();
  const uiEntry = path.join(root, "payload/ui/server/host.mjs");
  fs.mkdirSync(path.dirname(uiEntry), { recursive: true });
  fs.writeFileSync(uiEntry, "");
  if (packageJson !== null) fs.writeFileSync(path.join(root, "payload/ui/package.json"), packageJson);
  const studioDir = path.join(root, "studio");
  if (studioConfig) {
    fs.mkdirSync(studioDir, { recursive: true });
    fs.writeFileSync(path.join(studioDir, "studio.json"), JSON.stringify(studioConfig));
  }
  let currentTeams: TeamFolder[] = initialTeams;
  mocks.teamRoots.mockImplementation(() => currentTeams);
  const file = path.join(studioDir, ".runtime/core/studio-ui.json");
  restoreEnv("OPENRIG_STUDIO_DIR", studioDir);
  restoreEnv("OPENRIG_BIND_HOST", "127.0.0.1");

  let current = identity;
  mocks.identity.mockImplementation(() => current);
  let currentZone = zone;
  mocks.zone.mockImplementation(() => currentZone);
  mocks.packagedStudio.mockResolvedValue({ sdkRoot: path.join(root, "payload/sdk"), uiEntry, releaseDescriptor: path.join(root, "payload/release.json") });
  const restartUi = vi.fn(async () => {});
  let starts = 0;
  mocks.startManagedStudio.mockImplementation(async (options: LocalStudioCompositionOptions & { payload: { uiEntry: string } }) => {
    // Each start's UI port: the first, or another one a later start came up on.
    const uiPort = ports[Math.min(starts++, ports.length - 1)]!;
    // The config file the real start writes, from the real composition.
    const { uiConfig } = localStudioComposition({ ...options, uiEntry: options.payload.uiEntry, uiConfigFile: file,
      uiPort, sdkPort: 9450, sdkRoot: path.join(root, "payload/sdk"), appsRoot: path.join(studioDir, "apps"),
      ...(compositionRoots === undefined ? {} : { roots: compositionRoots }),
      ...(typeof studioConfig?.autoTeamRoots === "boolean" ? { autoTeamRoots: studioConfig.autoTeamRoots } : {}) });
    startConfig(uiConfig);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(uiConfig, null, 2) + "\n");
    return { uiUrl: `http://127.0.0.1:${uiPort}`, sdkUrl: "http://127.0.0.1:9450", close: async () => {}, restartUi };
  });

  let onEvent: (event: { type: string }) => void = () => {};
  let entry: { state: string; url?: string; upstream?: string } | undefined;
  const states: string[] = [];
  const entries: Array<NonNullable<typeof entry>> = [];
  const deps: Record<string, unknown> = {
    webUiEnabled: true, rigRepo: {},
    eventBus: { subscribe: (listener: typeof onEvent) => { onEvent = listener; return () => {}; } },
    settingsStore: { resolveOne: () => ({ value: false }) },
    daemonLifecycleStore: { recordHeartbeat: () => {} },
  };
  Object.defineProperty(deps, "studioEntry", { enumerable: true, get: () => entry,
    set: (value: typeof entry) => { entry = value; if (value) { states.push(value.state); entries.push(value); } } });
  // A finished test's Core stays loaded; leaving its Studio not ready keeps its refresh timer from acting again.
  cleanups.push(() => { deps.studioEntry = { state: "stopping" }; });
  mocks.createDaemon.mockResolvedValue({
    app: { fetch: vi.fn() }, contextMonitor: { start: vi.fn(), stop: vi.fn() }, deps, eventLoopMonitor: { stop: vi.fn() },
    injectWebSocket: vi.fn(), wakeRecovery: { start: vi.fn(), stop: vi.fn() }, providerCredentialNames: [],
  });
  let listening: (info: { address: string; port: number }) => void = () => {};
  mocks.serve.mockImplementation((_options: unknown, callback: typeof listening) => {
    listening = callback;
    return Object.assign(new EventEmitter(), { prependListener: vi.fn() });
  });
  const signals = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  cleanups.push(() => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      for (const listener of process.listeners(signal)) if (!signals[signal].includes(listener)) process.removeListener(signal, listener);
    }
  });
  vi.spyOn(console, "log").mockImplementation(() => {});

  const { startServer } = await import("../src/index.js");
  await startServer(7441);
  listening({ address: "127.0.0.1", port: 7441 });
  /** The ready entry for a UI on `port`: the person's address and the upstream are both the UI's loopback page. */
  const ready = (port = ports[0]!) => ({ state: "ready", url: `http://127.0.0.1:${port}`, upstream: `http://127.0.0.1:${port}`,
    mode: "local", apps: { version: null } });
  if (expectReady) {
    await vi.waitFor(() => expect(entry).toEqual(ready()), { timeout: 10_000 });
    expect(restartUi).not.toHaveBeenCalled();
    states.length = 0; entries.length = 0;
  }

  // A refresh in flight ignores another trigger, so a trigger that reads the identity again means the last one finished.
  const settled = () => vi.waitFor(async () => {
    const before = mocks.identity.mock.calls.length;
    onEvent({ type: "rig.changed" });
    await new Promise(resolve => setImmediate(resolve));
    expect(mocks.identity.mock.calls.length).toBeGreaterThan(before);
  }, { timeout: 10_000 });
  return {
    file, studioDir, restartUi, states, entries, ready, entry: () => entry,
    changeTeams: async (next: TeamFolder[]) => { currentTeams = next; await settled(); await settled(); },
    /** The identity changes and Core's refresh is triggered once, without waiting for it. */
    trigger: (next: Identity) => { current = next; onEvent({ type: "rig.changed" }); },
    text: () => fs.readFileSync(file, "utf8"),
    config: () => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>,
    /** The identity changes and Core's refresh runs to its end. */
    change: async (next: Identity) => { current = next; await settled(); await settled(); },
    /** ui.timezone (or whether the settings can be read) changes, and Core's refresh runs to its end. */
    changeZone: async (next: Zone) => { currentZone = next; await settled(); await settled(); },
  };
}

describe("a capable UI keeps running through an identity change limited to the keys it re-reads", () => {
  it.each([
    ["a new lead", { ...ADA, lead: "builder@project" }, { lead: "builder@project" }],
    ["a lead removed", { customer: ADA.customer, ownerName: ADA.ownerName }, { lead: undefined }],
    ["a new customer", { ...ADA, customer: "ada@external" }, { customer: "ada@external" }],
    // The zone stays with the new name: the refresh rebuilds the owner block whole.
    ["a new owner name", { ...ADA, ownerName: "Ada Lovelace" }, { owner: { name: "Ada Lovelace", timeZone: "America/Los_Angeles" } }],
  ])("%s: no restart, Studio stays ready, and the file holds the change and nothing else", async (_name, next, expected) => {
    const studio = await bootStudio(CAPABLE, ADA);
    const before = studio.config();
    await studio.change(next);
    expect(studio.restartUi).not.toHaveBeenCalled();
    expect(studio.states).toEqual([]);
    expect(studio.entry()).toEqual(studio.ready());
    const after: Record<string, unknown> = { ...before, ...expected };
    for (const key of Object.keys(expected)) if (after[key] === undefined) delete after[key];
    expect(studio.config()).toEqual(after);
  });
});

describe("everything else restarts the UI as before", () => {
  it("a capable UI restarts when Core's change reaches another key", async () => {
    // Core's refresh also sets agentRigs to "all"; a file that says otherwise makes the change more than identity.
    const studio = await bootStudio(CAPABLE, ADA, config => { config.agentRigs = ["kernel"]; });
    await studio.change({ ...ADA, lead: "builder@project" });
    expect(studio.restartUi).toHaveBeenCalledTimes(1);
    expect(studio.states).toEqual(["starting", "ready"]);
    expect(studio.config()).toMatchObject({ lead: "builder@project", agentRigs: "all" });
  });

  it.each([
    ["without the capability", PLAIN],
    ["whose package.json is malformed", "{ \"openrig\": { \"capabilities\": [\"config-reload:lead\"] "],
    ["whose capabilities field is not a list", JSON.stringify({ openrig: { capabilities: "config-reload:lead" } })],
    ["with no package.json", null],
  ])("a UI %s restarts on a new lead, and Core doesn't throw", async (_name, packageJson) => {
    const studio = await bootStudio(packageJson, ADA);
    await studio.change({ ...ADA, lead: "builder@project" });
    expect(studio.restartUi).toHaveBeenCalledTimes(1);
    expect(studio.states).toEqual(["starting", "ready"]);
    expect(studio.entry()).toEqual(studio.ready());
    expect(studio.config().lead).toBe("builder@project");
  });
});

// Core's health entry names the running UI's loopback page as the person's address (url) and as the upstream, on every ready entry
// and on no other.
describe("the ready entry names the running UI's own loopback page as its upstream", () => {
  it("url and upstream are the same loopback page, as a loopback-only reader expects", async () => {
    const studio = await bootStudio(CAPABLE, ADA);
    expect(studio.entry()).toEqual({ state: "ready", url: "http://127.0.0.1:9440", upstream: "http://127.0.0.1:9440", mode: "local", apps: { version: null } });
  });

  it("through a UI restart: the starting entry names no address, and the ready one names both again", async () => {
    const studio = await bootStudio(CAPABLE, ADA, config => { config.agentRigs = ["kernel"]; });
    await studio.change({ ...ADA, lead: "builder@project" });
    expect(studio.restartUi).toHaveBeenCalledTimes(1);
    expect(studio.entries).toEqual([{ state: "starting" }, { state: "ready", url: "http://127.0.0.1:9440", upstream: "http://127.0.0.1:9440", mode: "local", apps: { version: null } }]);
  });

  it("a UI that fails its restart is failed with no address, and the next start's new port is the upstream", async () => {
    const studio = await bootStudio(CAPABLE, ADA, config => { config.agentRigs = ["kernel"]; }, { ports: [9440, 9441] });
    studio.restartUi.mockRejectedValueOnce(new Error("the UI didn't come back"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    studio.trigger({ ...ADA, lead: "builder@project" });
    await vi.waitFor(() => expect(studio.entry()).toEqual(studio.ready(9441)), { timeout: 10_000 });
    const failed = studio.entries.filter(e => e.state === "failed");
    expect(failed.length).toBeGreaterThan(0);
    for (const e of studio.entries.filter(e => e.state !== "ready")) expect(e).not.toHaveProperty("upstream");
    expect(studio.entries.filter(e => e.state === "ready").map(e => e.upstream)).toEqual(["http://127.0.0.1:9441"]);
  });
});

describe("the person's time zone (ui.timezone) as Studio's owner.timeZone", () => {
  it("the first config carries a configured zone beside the owner's name", async () => {
    const studio = await bootStudio(CAPABLE, ADA);
    expect(studio.config().owner).toEqual({ name: "Ada", timeZone: "America/Los_Angeles" });
  });

  it("with no configured zone, the first config has only the name, as before", async () => {
    const studio = await bootStudio(CAPABLE, ADA, () => {}, { zone: UNSET });
    expect(studio.config().owner).toEqual({ name: "Ada" });
  });

  it("saving and then clearing a zone equal to the default both reach the file, though the effective zone stays Pacific", async () => {
    const studio = await bootStudio(CAPABLE, ADA, () => {}, { zone: UNSET });
    await studio.changeZone(PACIFIC);
    expect(studio.config().owner).toEqual({ name: "Ada", timeZone: "America/Los_Angeles" });
    await studio.changeZone(UNSET);
    expect(studio.config().owner).toEqual({ name: "Ada" });
    expect(studio.restartUi).not.toHaveBeenCalled();
    expect(studio.states).toEqual([]);
  });

  it("settings that can't be read at the start write no zone, and Studio still starts", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const studio = await bootStudio(CAPABLE, ADA, () => {}, { zone: { ok: false, reason: "config.json isn't valid JSON" } });
    expect(studio.config().owner).toEqual({ name: "Ada" });
    expect(studio.entry()?.state).toBe("ready");
  });

  it("a zone-only change reaches a capable UI by its reload: no restart, and the file changes only there", async () => {
    const studio = await bootStudio(CAPABLE, ADA);
    const before = studio.config();
    await studio.changeZone({ ok: true, zone: "Europe/London" });
    expect(studio.restartUi).not.toHaveBeenCalled();
    expect(studio.states).toEqual([]);
    expect(studio.config()).toEqual({ ...before, owner: { name: "Ada", timeZone: "Europe/London" } });
  });

  it("a zone-only change restarts a UI without the reload, which then reads the new zone at its start", async () => {
    const studio = await bootStudio(PLAIN, ADA);
    await studio.changeZone({ ok: true, zone: "Europe/London" });
    expect(studio.restartUi).toHaveBeenCalledTimes(1);
    expect(studio.states).toEqual(["starting", "ready"]);
    expect(studio.config().owner).toEqual({ name: "Ada", timeZone: "Europe/London" });
  });

  it("a new lead keeps the zone", async () => {
    const studio = await bootStudio(CAPABLE, ADA);
    await studio.change({ ...ADA, lead: "builder@project" });
    expect(studio.config()).toMatchObject({ lead: "builder@project", owner: { name: "Ada", timeZone: "America/Los_Angeles" } });
  });

  it("settings that can't be read keep the zone, and the next read that works brings the new one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const studio = await bootStudio(CAPABLE, ADA);
    await studio.changeZone({ ok: false, reason: "EACCES: permission denied" });
    expect(studio.config().owner).toEqual({ name: "Ada", timeZone: "America/Los_Angeles" });
    await studio.changeZone({ ok: true, zone: "Europe/Berlin" });
    expect(studio.config().owner).toEqual({ name: "Ada", timeZone: "Europe/Berlin" });
    expect(studio.restartUi).not.toHaveBeenCalled();
  });

  it("settings that can't be read on a refresh keep the zone Studio has, through an identity change too", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const studio = await bootStudio(CAPABLE, ADA);
    const before = fs.statSync(studio.file, { bigint: true });
    await studio.changeZone({ ok: false, reason: "config.json isn't valid JSON" });
    const after = fs.statSync(studio.file, { bigint: true });
    expect({ ino: after.ino, mtime: after.mtimeNs }).toEqual({ ino: before.ino, mtime: before.mtimeNs });
    await studio.change({ ...ADA, ownerName: "Ada Lovelace" });
    expect(studio.config().owner).toEqual({ name: "Ada Lovelace", timeZone: "America/Los_Angeles" });
    expect(studio.restartUi).not.toHaveBeenCalled();
  });
});

describe("Core's write of the UI config", () => {
  it("replaces the file whole: a reader that opened it before still reads the whole old file, and no temp file is left", async () => {
    const studio = await bootStudio(PLAIN, ADA);
    const old = studio.text();
    const fd = fs.openSync(studio.file, "r");
    try {
      await studio.change({ ...ADA, lead: "builder@project" });
      const buffer = Buffer.alloc(old.length + 1024);
      expect(buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8")).toBe(old);
    } finally { fs.closeSync(fd); }
    expect(studio.config().lead).toBe("builder@project");
    expect(fs.readdirSync(path.dirname(studio.file))).toEqual(["studio-ui.json"]);
  });

  it.each([["a capable UI", CAPABLE], ["a UI without the capability", PLAIN]])(
    "an unchanged identity writes nothing and restarts nothing, for %s", async (_name, packageJson) => {
      const studio = await bootStudio(packageJson, ADA);
      const before = fs.statSync(studio.file, { bigint: true });
      await studio.change({ ...ADA });
      const after = fs.statSync(studio.file, { bigint: true });
      expect({ ino: after.ino, mtime: after.mtimeNs }).toEqual({ ino: before.ino, mtime: before.mtimeNs });
      expect(studio.restartUi).not.toHaveBeenCalled();
      expect(studio.states).toEqual([]);
    });

  it("an identity change that leaves the file as it is writes nothing and restarts nothing", async () => {
    // Only the registry's error text differs; nothing the UI reads changes.
    const studio = await bootStudio(PLAIN, { lead: "operator@kernel", peopleError: "registry unreadable (first read)" });
    const before = fs.statSync(studio.file, { bigint: true });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await studio.change({ lead: "operator@kernel", peopleError: "registry unreadable (second read)" });
    const after = fs.statSync(studio.file, { bigint: true });
    expect({ ino: after.ino, mtime: after.mtimeNs }).toEqual({ ino: before.ino, mtime: before.mtimeNs });
    expect(studio.restartUi).not.toHaveBeenCalled();
    expect(studio.states).toEqual([]);
  });
});

describe("writeStudioUiConfig", () => {
  it("swaps the whole file in: an earlier reader keeps the whole old file, a new one gets the whole new file, nothing else is left", async () => {
    const dir = tempRoot(), file = path.join(dir, "studio-ui.json");
    await writeStudioUiConfig(file, { lead: "operator@kernel" });
    const old = fs.readFileSync(file, "utf8");
    const fd = fs.openSync(file, "r");
    try {
      await writeStudioUiConfig(file, { lead: "builder@project", padding: "x".repeat(64 * 1024) });
      const buffer = Buffer.alloc(old.length + 1024);
      expect(buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8")).toBe(old);
    } finally { fs.closeSync(fd); }
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ lead: "builder@project" });
    expect(fs.readFileSync(file, "utf8").endsWith("}\n")).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(["studio-ui.json"]);
  });

  it("never shows a reader a partial file while it rewrites a large one", async () => {
    const dir = tempRoot(), file = path.join(dir, "studio-ui.json");
    const version = (n: number) => ({ lead: `lead-${n}`, padding: String(n).repeat(1024 * 1024) });
    await writeStudioUiConfig(file, version(0));
    let writing = true, reads = 0;
    const reader = (async () => {
      while (writing) {
        const parsed = JSON.parse(await fs.promises.readFile(file, "utf8")) as { lead: string; padding: string };
        expect(parsed.padding).toBe(parsed.lead.slice(5).repeat(1024 * 1024));
        reads++;
      }
    })();
    try { for (let n = 1; n <= 8; n++) await writeStudioUiConfig(file, version(n)); }
    finally { writing = false; }
    await reader;
    expect(reads).toBeGreaterThan(0);
    expect(fs.readdirSync(dir)).toEqual(["studio-ui.json"]);
  });

  it("leaves no temp file and the old file in place when the swap fails", async () => {
    const dir = tempRoot(), file = path.join(dir, "studio-ui.json");
    fs.mkdirSync(file); // A folder where the file should be: the rename fails.
    await expect(writeStudioUiConfig(file, { lead: "builder@project" })).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual(["studio-ui.json"]);
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });
});

describe("studioUiCapabilities", () => {
  const ui = (packageJson: string | null) => {
    const root = tempRoot(), entry = path.join(root, "ui/server/host.mjs");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    if (packageJson !== null) fs.writeFileSync(path.join(root, "ui/package.json"), packageJson);
    return entry;
  };

  it("reads openrig.capabilities from the package.json nearest the UI's entry", async () => {
    expect(await studioUiCapabilities(ui(CAPABLE))).toEqual(["config-reload:lead"]);
    expect(await studioUiCapabilities(ui(JSON.stringify({ openrig: { capabilities: ["a", 3, null, "config-reload:lead"] } }))))
      .toEqual(["a", "config-reload:lead"]);
  });

  it.each([
    ["no openrig field", PLAIN],
    ["no capabilities field", JSON.stringify({ openrig: {} })],
    ["a capabilities field that isn't a list", JSON.stringify({ openrig: { capabilities: "config-reload:lead" } })],
    ["malformed JSON", "{ \"openrig\": "],
    ["JSON null", "null"],
    ["no package.json at all", null],
  ])("finds none, without throwing, for %s", async (_name, packageJson) => {
    expect(await studioUiCapabilities(ui(packageJson))).toEqual([]);
  });

  it("finds none when the package.json can't be read", async () => {
    const entry = ui(null);
    fs.mkdirSync(path.join(path.dirname(path.dirname(entry)), "package.json")); // EISDIR on read
    expect(await studioUiCapabilities(entry)).toEqual([]);
  });
});

// A studio.environment_file is read and checked at every Studio start (studio-environment.ts). One that can't be read or fails a check
// keeps Studio off with the reason and the fix: never the local owner's Studio in place of the door the person set up. A good one
// starts Studio with its door in the UI's config.
describe("a configured studio.environment_file", () => {
  it.each([
    ["a file with no door", JSON.stringify({ SIGNIN_MODE: "example" }), /names no door/],
    ["a malformed file", "{ not json", /isn't valid JSON/],
    ["a missing file", null, /can't be read/],
  ])("%s: the Studio fails with the reason and the fix, and no Studio starts", async (_name, content, says) => {
    const dir = tempRoot(), file = path.join(dir, "studio-door.json");
    if (content !== null) fs.writeFileSync(file, content, { mode: 0o600 });
    restoreEnv("OPENRIG_STUDIO_ENVIRONMENT_FILE", file);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.startManagedStudio.mockClear();
    const studio = await bootStudio(CAPABLE, ADA, () => {}, { expectReady: false });
    await vi.waitFor(() => expect(studio.entry()?.state).toBe("failed"), { timeout: 10_000 });
    const failed = studio.entry() as { state: string; reason?: string; command?: string };
    expect(failed.reason).toContain(file);
    expect(failed.reason).toMatch(says);
    expect(failed.reason).toMatch(/so Studio stays off/);
    expect(failed.command).toBe('rig config set studio.environment_file ""');
    expect(mocks.startManagedStudio).not.toHaveBeenCalled();
    // Logged once for this reason, not on every retry.
    expect(errors.mock.calls.filter(([, what]) => typeof what === "string" && what.includes("Studio stays off")).length).toBeLessThanOrEqual(1);
  });

  it("a good file: Studio starts with its door in the UI's config, and the SDK gets the same module", async () => {
    const dir = tempRoot(), door = path.join(dir, "door.mjs"), file = path.join(dir, "studio-door.json");
    fs.writeFileSync(door, "export default () => ({ admission: { http() {}, upgrade() {} } });\n", { mode: 0o644 });
    fs.writeFileSync(file, JSON.stringify({ door, origins: ["https://studio.example.test"] }), { mode: 0o600 });
    restoreEnv("OPENRIG_STUDIO_ENVIRONMENT_FILE", file);
    mocks.startManagedStudio.mockClear();
    const configs: Array<Record<string, unknown>> = [];
    await bootStudio(CAPABLE, ADA, (config) => configs.push(config));
    const started = mocks.startManagedStudio.mock.calls.at(-1)![0] as { environmentFile?: { door: string } };
    expect(started.environmentFile?.door).toBe(fs.realpathSync(door));
    expect(configs.at(-1)).toMatchObject({ door: fs.realpathSync(door), noShell: true });
    expect(configs.at(-1)!.origins).toContain("https://studio.example.test");
  });
});


it.each([undefined, true, false])("a later team respects studio.json autoTeamRoots=%s during the real Core refresh", async autoTeamRoots => {
  const configured = { project: "/fixture/project" };
  const capabilities = JSON.stringify({ name: "@openrig/studio-ui", type: "module", openrig: { capabilities: ["config-reload:lead", "config-reload:roots"] } });
  const config = { roots: configured, ...(autoTeamRoots === undefined ? {} : { autoTeamRoots }) };
  // Startup has its own read/compose tests; the fake runtime begins with that compiled configured map here.
  const studio = await bootStudio(capabilities, ADA, c => { c.roots = configured; }, { studioConfig: config, compositionRoots: configured });
  await studio.changeTeams([{ folder: "/fixture/later", team: "new-team" }]);
  expect(studio.config().roots).toEqual({ ...configured, later: "/fixture/later" });
  if (autoTeamRoots === false) expect(studio.config().filesRoots).toEqual(configured);
  else expect(studio.config()).not.toHaveProperty("filesRoots");
  expect(studio.restartUi).not.toHaveBeenCalled();
});

it("a later team cannot add a seed root when automatic roots are off and no roots map was configured", async () => {
  const capable = JSON.stringify({ name: "@openrig/studio-ui", type: "module", openrig: { capabilities: ["config-reload:lead", "config-reload:roots"] } });
  const studio = await bootStudio(capable, ADA, c => { c.filesRoots = {}; }, { studioConfig: { autoTeamRoots: false } });
  await studio.changeTeams([{ folder: "/fixture/later", team: "new-team" }]);
  expect(studio.config().filesRoots).toEqual({});
  expect(studio.config().roots).toHaveProperty("later", "/fixture/later");
  expect(studio.restartUi).not.toHaveBeenCalled();
});

it.each(["false", null])("a malformed Files setting keeps both root lists when a name points to a new folder: %j", async autoTeamRoots => {
  const selected = { project: "/fixture/selected", earlierTeam: "/fixture/earlier-team" };
  const studio = await bootStudio(CAPABLE, ADA, c => { c.roots = selected; }, { studioConfig: { roots: { project: "/fixture/other" } } });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  fs.writeFileSync(path.join(studio.studioDir, "studio.json"), JSON.stringify({ roots: { project: "/fixture/other" }, autoTeamRoots }));
  await studio.changeTeams([{ folder: "/fixture/later", team: "new-team" }]);
  // The Files map intentionally doesn't change; wait for the observable refresh result, not only its identity read.
  await vi.waitFor(() => expect(studio.entry()).toMatchObject({ state: "ready", notice: expect.stringMatching(/autoTeamRoots.*true or false/) }));
  expect(studio.config()).not.toHaveProperty("filesRoots");
  expect(studio.config().roots).toEqual(selected);
  expect(warning).toHaveBeenCalledWith("[studio]", studio.entry()?.notice);
  expect(studio.restartUi).not.toHaveBeenCalled();
});


it("clears only the Files warning on a valid refresh with unchanged identity and selection", async () => {
  const configured = { project: "/fixture/project" };
  const studio = await bootStudio(CAPABLE, ADA, c => { c.roots = configured; }, { studioConfig: { roots: configured, autoTeamRoots: false }, compositionRoots: configured });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  fs.writeFileSync(path.join(studio.studioDir, "studio.json"), JSON.stringify({ roots: configured, autoTeamRoots: "false" }));
  await studio.change({ ...ADA, ownerName: "Ada Lovelace" });
  await vi.waitFor(() => expect(studio.entry()).toHaveProperty("notice"));
  const old = studio.entry();
  if (!old || !("notice" in old)) throw new Error("Expected the Files warning");
  // Another producer's notice is retained; a valid switch clears only this warning.
  Object.assign(old, { notice: `An unrelated notice. ${old.notice}` });
  fs.writeFileSync(path.join(studio.studioDir, "studio.json"), JSON.stringify({ roots: configured, autoTeamRoots: false }));
  await studio.change({ ...ADA, ownerName: "Ada Lovelace" });
  expect(studio.entry()).toMatchObject({ state: "ready", notice: "An unrelated notice." });
  expect(studio.config().roots).toEqual(configured);
  expect(studio.restartUi).not.toHaveBeenCalled();
  warning.mockRestore();
});

it("broken Studio JSON warns without changing either map; repaired JSON applies and clears the warning", async () => {
  const selected = { project: "/fixture/selected" }, next = { project: "/fixture/next" };
  const studio = await bootStudio(CAPABLE, ADA, c => { c.roots = selected; c.filesRoots = selected; }, { studioConfig: { roots: selected, autoTeamRoots: false } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const file = path.join(studio.studioDir, "studio.json");
  fs.writeFileSync(file, '{"autoTeamRoots": false,');
  await studio.change(ADA);
  await vi.waitFor(() => expect(studio.entry()).toMatchObject({ state: "ready", notice: expect.stringMatching(/autoTeamRoots.*true or false/) }));
  expect(studio.config().roots).toEqual(selected);
  expect(studio.config().filesRoots).toEqual(selected);
  fs.writeFileSync(file, JSON.stringify({ roots: next, autoTeamRoots: false }));
  await studio.change(ADA);
  await vi.waitFor(() => expect(studio.config()).toMatchObject({ roots: next, filesRoots: next }));
  expect(studio.entry()).not.toHaveProperty("notice");
});

it("a missing Studio JSON file stays quiet and clears only the earlier Files warning", async () => {
  const selected = { project: "/fixture/selected" };
  const studio = await bootStudio(CAPABLE, ADA, c => { c.roots = selected; c.filesRoots = selected; }, { studioConfig: { roots: selected, autoTeamRoots: false } });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  await studio.change(ADA);
  expect(studio.entry()).not.toHaveProperty("notice");
  const entry = studio.entry();
  if (!entry) throw new Error("Expected a ready Studio");
  Object.assign(entry, { notice: `An unrelated notice. ${STUDIO_FILES_SETTING_NOTICE}` });
  fs.unlinkSync(path.join(studio.studioDir, "studio.json"));
  await studio.change(ADA);
  expect(studio.entry()).toMatchObject({ state: "ready", notice: "An unrelated notice." });
  expect(studio.config()).toMatchObject({ roots: selected, filesRoots: selected });
  expect(warning).not.toHaveBeenCalled();
});

it("one Studio JSON read error warns, then the unchanged file applies on the next refresh", async () => {
  const selected = { project: "/fixture/selected" }, next = { project: "/fixture/next" };
  const studio = await bootStudio(CAPABLE, ADA, c => { c.roots = selected; c.filesRoots = selected; }, { studioConfig: { roots: selected, autoTeamRoots: false } });
  await studio.change(ADA);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const file = path.join(studio.studioDir, "studio.json");
  fs.writeFileSync(file, JSON.stringify({ roots: next, autoTeamRoots: false }));
  const unchanged = fs.statSync(file);
  // The refresh first reads its generated UI file, then studio.json. Only the latter read fails once.
  const readFile = fs.promises.readFile;
  const reads = vi.spyOn(fs.promises, "readFile").mockImplementationOnce(readFile)
    .mockRejectedValueOnce(Object.assign(new Error("fixture read failure"), { code: "EIO" }));
  studio.trigger(ADA);
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  expect(studio.config()).toMatchObject({ roots: selected, filesRoots: selected });
  await studio.change(ADA);
  await vi.waitFor(() => expect(studio.config()).toMatchObject({ roots: next, filesRoots: next }));
  expect(studio.entry()).not.toHaveProperty("notice");
  expect(warning).toHaveBeenCalledWith("[studio]", STUDIO_FILES_SETTING_NOTICE);
  expect(fs.statSync(file).mtimeMs).toBe(unchanged.mtimeMs);
  expect(fs.statSync(file).size).toBe(unchanged.size);
});
