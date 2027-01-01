import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { HostHoldFile, hostHoldFromEnv } from "../src/domain/host-hold.js";
import { RigDeliveryDrainStore } from "../src/domain/rig-delivery-drain.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { EventLoopMonitor } from "../src/domain/event-loop-monitor.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-hold-"));
  file = path.join(dir, "hold.json");
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe("the machine's own hold file", () => {
  it("holds only while the file exists, and never when no file is named", () => {
    expect(hostHoldFromEnv({}).current()).toBeNull();
    expect(hostHoldFromEnv({ OPENRIG_HOST_HOLD_FILE: "  " }).current()).toBeNull();
    const hold = new HostHoldFile(file, () => 0, 0);
    expect(hold.current()).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "The disk is nearly full." }));
    expect(hold.current()).toMatchObject({ reason: "disk", message: "The disk is nearly full." });
    expect(hold.current()?.since).toMatch(/^\d{4}-/);
    fs.rmSync(file);
    expect(hold.current()).toBeNull();
  });

  it("an empty or partial file still holds, with the default words", () => {
    fs.writeFileSync(file, "{\"reas");
    const hold = new HostHoldFile(file, () => 0, 0).current();
    expect(hold).toMatchObject({ reason: "host" });
    expect(hold?.message).toMatch(/new agents and new work wait/);
  });

  it("is read at most once in its interval", () => {
    let now = 0;
    const hold = new HostHoldFile(file, () => now, 10_000);
    expect(hold.current()).toBeNull();
    fs.writeFileSync(file, "");
    now = 9_999;
    expect(hold.current()).toBeNull();
    now = 10_000;
    expect(hold.current()).not.toBeNull();
  });

  it("never holds the kernel's seats or a person's address", () => {
    fs.writeFileSync(file, "");
    const hold = new HostHoldFile(file, () => 0, 0);
    expect(hold.holdsSession("dev1-impl@r01")).toBe(true);
    expect(hold.holdsSession("advisor-lead@kernel")).toBe(false);
    expect(hold.holdsSession("operator-agent@kernel")).toBe(false);
    expect(hold.holdsSession("alex")).toBe(false);
  });
});

describe("delivery while the machine holds", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("holds automatic delivery, the hook bridge's too, and counts as a hold in force", () => {
    const drains = new RigDeliveryDrainStore(db);
    expect(drains.anyHeld()).toBe(false);
    const hold = new HostHoldFile(file, () => 0, 0);
    drains.attachHostHold(session => hold.holdsSession(session), () => hold.current() !== null);
    expect(drains.anyHeld()).toBe(false);
    expect(drains.holds("dev1-impl@r01")).toBe(false);
    fs.writeFileSync(file, "");
    expect(drains.anyHeld()).toBe(true);
    expect(drains.holds("dev1-impl@r01")).toBe(true);
    expect(drains.drainHolds("dev1-impl@r01")).toBe(true);
    expect(drains.holds("advisor-lead@kernel")).toBe(false);
    expect(drains.heldByTerminalServer("dev1-impl@r01")).toBe(false);
    fs.rmSync(file);
    expect(drains.holds("dev1-impl@r01")).toBe(false);
  });

  it("fails open when the hold can't be read", () => {
    const drains = new RigDeliveryDrainStore(db);
    vi.spyOn(console, "error").mockImplementation(() => {});
    drains.attachHostHold(() => { throw new Error("boom"); }, () => { throw new Error("boom"); });
    expect(drains.anyHeld()).toBe(false);
    expect(drains.holds("dev1-impl@r01")).toBe(false);
  });
});

describe("launching while the machine holds", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  beforeEach(() => { db = createFullTestDb(); rigRepo = new RigRepository(db); });
  afterEach(() => { db.close(); });

  function launcher(createSession: () => Promise<TmuxResult>) {
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "The disk is nearly full." }));
    const hold = new HostHoldFile(file, () => 0, 0);
    return new NodeLauncher({
      db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db),
      tmuxAdapter: {
        createSession, killSession: async () => ({ ok: true as const }), listSessions: async () => [],
        listWindows: async () => [], listPanes: async () => [], hasSession: async () => false,
        sendText: async () => ({ ok: true as const }), sendKeys: async () => ({ ok: true as const }),
      } as unknown as TmuxAdapter,
      hostHold: () => hold.current(),
    });
  }

  it("refuses a new agent before touching anything, with the file's words", async () => {
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, "dev1-impl", { role: "worker", runtime: "claude-code" });
    const createSession = vi.fn(async () => ({ ok: true as const }));
    const result = await launcher(createSession).launchNode(rig.id, "dev1-impl");
    expect(result).toEqual({ ok: false, code: "host_hold", message: "The disk is nearly full.", retryable: true });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("still starts the kernel, and still brings back an agent on restore", async () => {
    const kernel = rigRepo.createRig("kernel");
    rigRepo.addNode(kernel.id, "advisor-lead", { role: "worker", runtime: "claude-code" });
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, "dev1-impl", { role: "worker", runtime: "claude-code" });
    const createSession = vi.fn(async () => ({ ok: true as const }));
    const l = launcher(createSession);
    const k = await l.launchNode(kernel.id, "advisor-lead");
    expect(k.ok ? "ok" : k.code).not.toBe("host_hold");
    const restored = await l.launchNode(rig.id, "dev1-impl", { processLimitsMode: "recovery" });
    expect(restored.ok ? "ok" : restored.code).not.toBe("host_hold");
    expect(createSession).toHaveBeenCalledTimes(2);
  });
});

describe("the host hold on /healthz", () => {
  it.each([false, true])("says held or clear where it's configured, and nothing where it isn't (monitor: %s)", async (monitored) => {
    const db = createFullTestDb();
    const monitor = monitored ? new EventLoopMonitor() : undefined;
    const hold = new HostHoldFile(file, () => Date.now(), 0);
    const held = createTestApp(db, { eventLoopMonitor: monitor, appDeps: { hostHoldState: () => (hold.current() ? "held" : "clear") } }).app;
    const plain = createTestApp(db, { eventLoopMonitor: monitor }).app;
    try {
      expect(await (await held.request("/healthz")).json()).toMatchObject({ status: "ok", hostHold: "clear" });
      fs.writeFileSync(file, JSON.stringify({ reason: "disk" }));
      expect(await (await held.request("/healthz")).json()).toMatchObject({ status: "ok", hostHold: "held" });
      expect(await (await plain.request("/healthz")).json()).not.toHaveProperty("hostHold");
    } finally {
      monitor?.stop();
      db.close();
    }
  });
});
