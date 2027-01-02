// The slow-operation log's size and backup count through supported configuration
// (daemon.slow_operations_max_bytes / daemon.slow_operations_backups): the same defaults as before,
// refused bad values at set, a per-value fallback at start, and the values the running recorder uses.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SLOW_OPERATION_ROTATION_BYTES,
  SLOW_OPERATION_ROTATION_COUNT,
  SlowOpRecorder,
  resolveSlowOpRetention,
} from "../src/domain/slow-op-recorder.js";
import { readSlowOpRetention } from "../src/domain/slow-op-retention-settings.js";
import { SettingsStore, describeSettingKey } from "../src/domain/user-settings/settings-store.js";

const MAX = "daemon.slow_operations_max_bytes";
const BACKUPS = "daemon.slow_operations_backups";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-slow-op-retention-"));
  tempDirs.push(dir);
  return dir;
}

function storeWith(file?: Record<string, unknown>): SettingsStore {
  const configPath = path.join(tempDir(), "config.json");
  if (file) fs.writeFileSync(configPath, JSON.stringify(file));
  return new SettingsStore(configPath);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("slow-operation log retention settings", () => {
  it("defaults to the recorder's own 1 MiB and 3 backups", () => {
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_MAX_BYTES", "");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "");
    const store = storeWith();
    expect(store.resolveOne(MAX)).toMatchObject({ value: SLOW_OPERATION_ROTATION_BYTES, source: "default", defaultValue: 1048576 });
    expect(store.resolveOne(BACKUPS)).toMatchObject({ value: SLOW_OPERATION_ROTATION_COUNT, source: "default", defaultValue: 3 });
    expect(readSlowOpRetention(store)).toEqual({ maxBytes: 1048576, rotationCount: 3 });
    expect(describeSettingKey(MAX)).toMatchObject({ writeRoute: true, type: "integer", range: { min: 1 } });
    expect(describeSettingKey(BACKUPS)).toMatchObject({ writeRoute: true, type: "integer", range: { min: 1, max: 1000 } });
    expect(describeSettingKey(MAX).range).not.toHaveProperty("max");
  });

  it("saves whole numbers from 1 and refuses anything else with what to write", () => {
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_MAX_BYTES", "");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "");
    const store = storeWith();
    store.set(MAX, "8388608");
    store.set(BACKUPS, "6");
    expect(store.resolveOne(MAX)).toMatchObject({ value: 8388608, source: "file" });
    expect(store.resolveOne(BACKUPS)).toMatchObject({ value: 6, source: "file" });
    store.set(MAX, String(Number.MAX_SAFE_INTEGER));
    expect(store.resolveOne(MAX).value).toBe(Number.MAX_SAFE_INTEGER);
    store.set(MAX, "8388608");
    store.set(BACKUPS, "1000");
    expect(store.resolveOne(BACKUPS).value).toBe(1000);
    // Text that isn't a number is refused by the store's number check first ("expected a number").
    for (const bad of ["abc"]) {
      expect(() => store.set(MAX, bad), bad).toThrow(`Invalid value for ${MAX}: expected a number, got "${bad}"`);
      expect(() => store.set(BACKUPS, bad), bad).toThrow(`Invalid value for ${BACKUPS}: expected a number, got "${bad}"`);
    }
    for (const bad of ["0", "-1", "1.5", "1e6", "8MiB", String(Number.MAX_SAFE_INTEGER + 1), "99999999999999999999"]) {
      expect(() => store.set(MAX, bad), bad).toThrow(
        `Invalid value for ${MAX}: must be a whole number of bytes from 1 to 9007199254740991 (default 1048576)`);
      expect(() => store.set(BACKUPS, bad), bad).toThrow(
        `Invalid value for ${BACKUPS}: must be a whole number of rotated files from 1 to 1000 (default 3)`);
    }
    // The range: backups at most 1000; the size keeps the safe-integer bound.
    expect(() => store.set(BACKUPS, "1001")).toThrow(
      `Invalid value for ${BACKUPS}: must be a whole number of rotated files from 1 to 1000 (default 3), got "1001"`);
    // A refused set leaves the saved values alone.
    expect(readSlowOpRetention(store)).toEqual({ maxBytes: 8388608, rotationCount: 1000 });
  });

  it("falls back per value at start: a bad saved size takes its default and a good backup count is kept", () => {
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_MAX_BYTES", "");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    for (const bad of [0, -5, 1.5, "8MiB", 2 ** 60]) {
      const store = storeWith({ daemon: { slowOperationsMaxBytes: bad, slowOperationsBackups: 6 } });
      expect(readSlowOpRetention(store), String(bad)).toEqual({ maxBytes: 1048576, rotationCount: 6 });
    }
    for (const bad of [0, 1001, 1.5]) {
      const store = storeWith({ daemon: { slowOperationsMaxBytes: 8388608, slowOperationsBackups: bad } });
      // Not clamped: over 1000 falls back to the default 3, not to 1000.
      expect(readSlowOpRetention(store), String(bad)).toEqual({ maxBytes: 8388608, rotationCount: 3 });
    }
    const notices = stderr.mock.calls.map((call) => String(call[0])).join("");
    expect(notices).toContain(`file value for ${MAX} rejected`);
    expect(notices).toContain(`file value for ${BACKUPS} rejected`);
    expect(notices).toContain("falling back to default");
  });

  it("reads the environment first, and a bad environment value takes its default, not the saved value", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const store = storeWith({ daemon: { slowOperationsMaxBytes: 2097152, slowOperationsBackups: 5 } });
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_MAX_BYTES", "4194304");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "zero");
    expect(store.resolveOne(MAX)).toMatchObject({ value: 4194304, source: "env" });
    expect(store.resolveOne(BACKUPS)).toMatchObject({ value: 3, source: "default", defaultValue: 3 });
    expect(readSlowOpRetention(store)).toEqual({ maxBytes: 4194304, rotationCount: 3 });
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_MAX_BYTES", "0");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "6");
    expect(readSlowOpRetention(store)).toEqual({ maxBytes: 1048576, rotationCount: 6 });
    const notices = stderr.mock.calls.map((call) => String(call[0])).join("");
    expect(notices).toContain(`env override for ${BACKUPS} rejected`);
    expect(notices).toContain("; using the default 3");
    expect(notices).toContain(`env override for ${MAX} rejected`);
    expect(notices).toContain("; using the default 1048576");
  });

  it("OPENRIG_SLOW_OPERATIONS_BACKUPS=1001 over a saved 5 runs with 3 and keeps the saved size, through settings, startup's read, the recorder and /healthz", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const store = storeWith({ daemon: { slowOperationsMaxBytes: 2097152, slowOperationsBackups: 5 } });
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_MAX_BYTES", "");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "1001");
    expect(store.resolveOne(BACKUPS)).toMatchObject({ value: 3, source: "default" });
    expect(store.resolveOne(MAX)).toMatchObject({ value: 2097152, source: "file" });
    expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain(
      `[openrig-settings] env override for ${BACKUPS} rejected: Invalid value for ${BACKUPS}: must be a whole number of rotated files from 1 to 1000 (default 3), got "1001"; using the default 3`);
    // Startup's own read (startup.ts: ...readSlowOpRetention(new SettingsStore())) into the recorder it builds.
    const retention = readSlowOpRetention(store);
    expect(retention).toEqual({ maxBytes: 2097152, rotationCount: 3 });
    const recorder = new SlowOpRecorder({ logPath: path.join(tempDir(), "slow-operations.jsonl"), ...retention });
    const oldNoKernel = process.env.OPENRIG_NO_KERNEL;
    process.env.OPENRIG_NO_KERNEL = "1";
    const { createDaemon } = await import("../src/startup.js");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input) => { throw new Error(`unexpected startup fetch: ${String(input)}`); };
    const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: async () => "", cmuxExec: async () => "", slowOpRecorder: recorder } as never)
      .finally(() => { globalThis.fetch = originalFetch; });
    try {
      const health = await (await daemon.app.request("/healthz")).json() as { slowOperations?: unknown };
      expect(health.slowOperations).toEqual({ healthy: true, maxBytes: 2097152, backups: 3 });
    } finally {
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
      if (oldNoKernel === undefined) delete process.env.OPENRIG_NO_KERNEL;
      else process.env.OPENRIG_NO_KERNEL = oldNoKernel;
      await recorder.close();
    }
    // And the recorder's own check holds the same line if a value ever reaches it unchecked.
    expect(resolveSlowOpRetention({ maxBytes: 2097152, rotationCount: 1001 }, () => {})).toEqual({ maxBytes: 2097152, rotationCount: 3 });
  });

  it("a settings read that fails outright leaves that value to the recorder's default and keeps the other", () => {
    const notices: string[] = [];
    const store = {
      resolveOne: (key: string) => {
        if (key === MAX) throw new Error("config.json is not valid JSON");
        return { value: 6, source: "file" as const, defaultValue: 3 };
      },
    } as unknown as Pick<SettingsStore, "resolveOne">;
    const read = readSlowOpRetention(store, (message) => notices.push(message));
    expect(read).toEqual({ maxBytes: undefined, rotationCount: 6 });
    expect(notices).toEqual([`[slow-operation] could not read ${MAX} (config.json is not valid JSON); using its default`]);
    expect(resolveSlowOpRetention(read, (message) => notices.push(message))).toEqual({ maxBytes: 1048576, rotationCount: 6 });
    expect(notices).toHaveLength(1);
  });
});

describe("SlowOpRecorder retention at construction", () => {
  it("checks the values again: each bad one takes its default with a notice, the other is kept, absent is quiet", () => {
    const notices: string[] = [];
    const notice = (message: string) => notices.push(message);
    expect(resolveSlowOpRetention({}, notice)).toEqual({ maxBytes: 1048576, rotationCount: 3 });
    expect(notices).toEqual([]);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "6", null]) {
      expect(resolveSlowOpRetention({ maxBytes: bad, rotationCount: 6 }, notice), String(bad)).toEqual({ maxBytes: 1048576, rotationCount: 6 });
      expect(resolveSlowOpRetention({ maxBytes: 8388608, rotationCount: bad }, notice), String(bad)).toEqual({ maxBytes: 8388608, rotationCount: 3 });
    }
    expect(notices).toHaveLength(16);
    expect(notices[0]).toBe(`[slow-operation] ${MAX} 0 is not a whole number from 1 to 9007199254740991; using the default 1048576`);
    expect(notices[1]).toBe(`[slow-operation] ${BACKUPS} 0 is not a whole number from 1 to 1000; using the default 3`);
    // The backup count's range is 1..1000, not clamped; the size's upper bound is the safe-integer limit.
    notices.length = 0;
    expect(resolveSlowOpRetention({ maxBytes: 1001, rotationCount: 1001 }, notice)).toEqual({ maxBytes: 1001, rotationCount: 3 });
    expect(resolveSlowOpRetention({ maxBytes: Number.MAX_SAFE_INTEGER, rotationCount: 1000 }, notice))
      .toEqual({ maxBytes: Number.MAX_SAFE_INTEGER, rotationCount: 1000 });
    expect(notices).toEqual([`[slow-operation] ${BACKUPS} 1001 is not a whole number from 1 to 1000; using the default 3`]);
  });

  it("reports the size and backups it uses in its health snapshot, and rotates with them", async () => {
    const dir = tempDir();
    const logPath = path.join(dir, "slow-operations.jsonl");
    const notices: string[] = [];
    const fallback = new SlowOpRecorder({ logPath: path.join(dir, "other.jsonl"), maxBytes: 0, rotationCount: 2, notice: (m) => notices.push(m) });
    try {
      expect(fallback.snapshot()).toEqual({ healthy: true, maxBytes: 1048576, backups: 2 });
      expect(notices).toHaveLength(1);
    } finally {
      await fallback.close();
    }
    // A stale higher-numbered file from an earlier, larger backup count stays where it is.
    fs.writeFileSync(`${logPath}.3`, "old\n");
    const recorder = new SlowOpRecorder({ logPath, maxBytes: 512, rotationCount: 1 });
    try {
      expect(recorder.snapshot()).toEqual({ healthy: true, maxBytes: 512, backups: 1 });
      for (let i = 0; i < 30; i += 1) recorder.recordMeasurement(`test.measure.${i}`, 300);
      await recorder.flush();
      expect(fs.existsSync(logPath)).toBe(true);
      expect(fs.existsSync(`${logPath}.1`)).toBe(true);
      expect(fs.existsSync(`${logPath}.2`)).toBe(false);
      expect(fs.readFileSync(`${logPath}.3`, "utf8")).toBe("old\n");
      expect(fs.statSync(logPath).size).toBeLessThanOrEqual(512);
      expect(fs.statSync(`${logPath}.1`).size).toBeLessThanOrEqual(512);
    } finally {
      await recorder.close();
    }
  });

  it("writes a record larger than the size whole, in a file of its own", async () => {
    const dir = tempDir();
    const logPath = path.join(dir, "slow-operations.jsonl");
    const recorder = new SlowOpRecorder({ logPath, maxBytes: 1, rotationCount: 2 });
    try {
      recorder.recordMeasurement("test.first", 300);
      recorder.recordMeasurement("test.second", 300);
      await recorder.flush();
      const live = fs.readFileSync(logPath, "utf8");
      const rotated = fs.readFileSync(`${logPath}.1`, "utf8");
      expect(live.trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(live)).toMatchObject({ site: "test.second" });
      expect(JSON.parse(rotated)).toMatchObject({ site: "test.first" });
    } finally {
      await recorder.close();
    }
  });
});

describe("startup wiring", () => {
  it("builds the daemon's recorder from the two settings, read once at start", () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, "../src/startup.ts"), "utf8");
    const at = source.indexOf('logPath: nodePath.join(OPENRIG_HOME, "logs", "slow-operations.jsonl"),');
    expect(at).toBeGreaterThan(0);
    expect(source.slice(at, at + 300)).toContain("...readSlowOpRetention(new ContextPackSettingsStore()),");
  });
});
