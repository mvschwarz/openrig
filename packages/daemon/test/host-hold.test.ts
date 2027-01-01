import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { HostHoldFile, hostHoldFromEnv, MAX_CONTENT_BYTES } from "../src/domain/host-hold.js";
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
  const LIFT = () => `(Held by OPENRIG_HOST_HOLD_FILE at ${file}; removing that file lifts it.)`;

  it("holds only while the file exists, says where it comes from and how to lift it, and never when no file is named", async () => {
    expect(hostHoldFromEnv({}).current()).toBeNull();
    expect(await hostHoldFromEnv({ OPENRIG_HOST_HOLD_FILE: "  " }).refresh()).toBeNull();
    const hold = new HostHoldFile(file, () => 0, 0);
    expect(await hold.refresh()).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "The disk is nearly full." }));
    await hold.refresh();
    expect(hold.current()).toMatchObject({ reason: "disk", message: `The disk is nearly full. ${LIFT()}` });
    expect(hold.current()?.since).toMatch(/^\d{4}-/);
    fs.rmSync(file);
    expect(await hold.refresh()).toBeNull();
  });

  it("an empty, partial, large or non-regular file still holds, with the default words, never reading more than a small file", async () => {
    fs.writeFileSync(file, "{\"reas");
    const partial = await new HostHoldFile(file).refresh();
    expect(partial).toMatchObject({ reason: "host" });
    expect(partial?.message).toMatch(/new agents and new work wait/);
    expect(partial?.message).toContain(LIFT());
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "x".repeat(MAX_CONTENT_BYTES) }));
    expect(await new HostHoldFile(file).refresh()).toMatchObject({ reason: "host" });
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(await new HostHoldFile(file).refresh()).toMatchObject({ reason: "host" });
  });

  it("when it can't tell whether the file exists, it holds and says so, with how to lift it", async () => {
    const blocker = path.join(dir, "not-a-folder");
    fs.writeFileSync(blocker, "");
    const inner = path.join(blocker, "hold.json");
    const hold = await new HostHoldFile(inner).refresh();
    expect(hold).toMatchObject({ reason: "unknown" });
    expect(hold?.message).toContain(`can't tell whether the machine's hold is set (OPENRIG_HOST_HOLD_FILE at ${inner}: ENOTDIR)`);
    expect(hold?.message).toMatch(/remove the setting and restart the daemon, to lift it/);
  });

  it("answers from its last read without waiting, and reads again once its interval has passed", async () => {
    let now = 0;
    const hold = new HostHoldFile(file, () => now, 10_000);
    await hold.refresh();
    fs.writeFileSync(file, "");
    now = 9_999;
    expect(hold.current()).toBeNull();
    now = 10_000;
    expect(hold.current()).toBeNull();   // the due read starts here, off the loop
    await hold.refresh();
    expect(hold.current()).not.toBeNull();
  });

  it("once started, reads in the background every interval, so its answer is never more than one interval old", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const hold = new HostHoldFile(file, () => Date.now(), 10_000);
      await hold.refresh();
      hold.start();
      fs.writeFileSync(file, "");
      vi.advanceTimersByTime(10_000);
      await vi.waitFor(() => expect(hold.current()).not.toBeNull());
      hold.stop();
    } finally { vi.useRealTimers(); }
  });

  it("never holds the kernel's seats or a person's address", async () => {
    fs.writeFileSync(file, "");
    const hold = new HostHoldFile(file, () => 0, 60_000);
    await hold.refresh();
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

  it("holds automatic delivery, the hook bridge's too, and counts as a hold in force", async () => {
    const drains = new RigDeliveryDrainStore(db);
    expect(drains.anyHeld()).toBe(false);
    const hold = new HostHoldFile(file, () => 0, 60_000);
    await hold.refresh();
    drains.attachHostHold(session => hold.holdsSession(session), () => hold.current() !== null);
    expect(drains.anyHeld()).toBe(false);
    expect(drains.holds("dev1-impl@r01")).toBe(false);
    fs.writeFileSync(file, "");
    await hold.refresh();
    expect(drains.anyHeld()).toBe(true);
    expect(drains.holds("dev1-impl@r01")).toBe(true);
    expect(drains.drainHolds("dev1-impl@r01")).toBe(true);
    expect(drains.holds("advisor-lead@kernel")).toBe(false);
    expect(drains.heldByTerminalServer("dev1-impl@r01")).toBe(false);
    fs.rmSync(file);
    await hold.refresh();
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

  async function launcher(createSession: () => Promise<TmuxResult>) {
    fs.writeFileSync(file, JSON.stringify({ reason: "disk", message: "The disk is nearly full." }));
    const hold = new HostHoldFile(file, () => 0, 60_000);
    await hold.refresh();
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
    const result = await (await launcher(createSession)).launchNode(rig.id, "dev1-impl");
    expect(result).toEqual({ ok: false, code: "host_hold", retryable: true,
      message: `The disk is nearly full. (Held by OPENRIG_HOST_HOLD_FILE at ${file}; removing that file lifts it.)` });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("still starts the kernel, and still brings back an agent on restore", async () => {
    const kernel = rigRepo.createRig("kernel");
    rigRepo.addNode(kernel.id, "advisor-lead", { role: "worker", runtime: "claude-code" });
    const rig = rigRepo.createRig("r01");
    rigRepo.addNode(rig.id, "dev1-impl", { role: "worker", runtime: "claude-code" });
    const createSession = vi.fn(async () => ({ ok: true as const }));
    const l = await launcher(createSession);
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
    const hold = new HostHoldFile(file, () => 0, 60_000);
    await hold.refresh();
    const held = createTestApp(db, { eventLoopMonitor: monitor, appDeps: { hostHoldState: () => (hold.current() ? "held" : "clear") } }).app;
    const plain = createTestApp(db, { eventLoopMonitor: monitor }).app;
    try {
      expect(await (await held.request("/healthz")).json()).toMatchObject({ status: "ok", hostHold: "clear" });
      fs.writeFileSync(file, JSON.stringify({ reason: "disk" }));
      await hold.refresh();
      expect(await (await held.request("/healthz")).json()).toMatchObject({ status: "ok", hostHold: "held" });
      expect(await (await plain.request("/healthz")).json()).not.toHaveProperty("hostHold");
    } finally {
      monitor?.stop();
      db.close();
    }
  });
});
