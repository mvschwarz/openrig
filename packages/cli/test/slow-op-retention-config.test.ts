// rig config for the slow-operation log's size and backup count: the CLI twin of the daemon keys, with the same
// defaults, the same refusals (which say what to write) and the restart note a boot-read key gets.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/config-store.js";
import { configCommand } from "../src/commands/config.js";

const MAX = "daemon.slow_operations_max_bytes";
const BACKUPS = "daemon.slow_operations_backups";
const dirs: string[] = [];

function configPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slow-op-retention-"));
  dirs.push(dir);
  return path.join(dir, "config.json");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("rig config: slow-operation log retention", () => {
  it("defaults to 1048576 bytes and 3 backups, and saves whole numbers from 1", () => {
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_MAX_BYTES", "");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "");
    const file = configPath();
    const store = new ConfigStore(file);
    expect(store.resolveWithSource(MAX)).toMatchObject({ value: 1048576, source: "default" });
    expect(store.resolveWithSource(BACKUPS)).toMatchObject({ value: 3, source: "default" });
    expect(store.resolve().daemon).toMatchObject({ slowOperationsMaxBytes: 1048576, slowOperationsBackups: 3 });
    store.set(MAX, "8388608");
    store.set(BACKUPS, "6");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).daemon).toMatchObject({ slowOperationsMaxBytes: 8388608, slowOperationsBackups: 6 });
    expect(store.resolveWithSource(MAX)).toMatchObject({ value: 8388608, source: "file" });
    expect(store.resolve().daemon).toMatchObject({ slowOperationsMaxBytes: 8388608, slowOperationsBackups: 6 });
  });

  it("refuses a value that isn't a whole number from 1 to the safe-integer limit, and says what to write", async () => {
    const file = configPath();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const bad of ["0", "1.5", "8MiB", String(Number.MAX_SAFE_INTEGER + 1)]) {
      process.exitCode = undefined;
      await configCommand(file, { probeDaemonRunning: async () => false }).parseAsync(["node", "rig", "set", MAX, bad]);
      expect(process.exitCode, bad).toBe(1);
    }
    process.exitCode = undefined;
    const out = errors.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(out).toContain(`Invalid value for ${MAX}: must be a whole number of bytes from 1 to 9007199254740991 (default 1048576), got "0"`);
    process.exitCode = undefined;
    await configCommand(file, { probeDaemonRunning: async () => false }).parseAsync(["node", "rig", "set", BACKUPS, "1001"]);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    expect(errors.mock.calls.map((call) => call.join(" ")).join("\n"))
      .toContain(`Invalid value for ${BACKUPS}: must be a whole number of rotated files from 1 to 1000 (default 3), got "1001"`);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("falls back per value when config.json holds a bad one", () => {
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_MAX_BYTES", "");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const file = configPath();
    fs.writeFileSync(file, JSON.stringify({ daemon: { slowOperationsMaxBytes: 0, slowOperationsBackups: 6 } }));
    const store = new ConfigStore(file);
    expect(store.resolveWithSource(MAX)).toMatchObject({ value: 1048576, source: "default" });
    expect(store.resolveWithSource(BACKUPS)).toMatchObject({ value: 6, source: "file" });
    fs.writeFileSync(file, JSON.stringify({ daemon: { slowOperationsMaxBytes: 8388608, slowOperationsBackups: 1001 } }));
    expect(new ConfigStore(file).resolveWithSource(BACKUPS)).toMatchObject({ value: 3, source: "default" });
    expect(new ConfigStore(file).resolveWithSource(MAX)).toMatchObject({ value: 8388608, source: "file" });
    // A bad environment value takes the default, not the saved one.
    fs.writeFileSync(file, JSON.stringify({ daemon: { slowOperationsMaxBytes: 2097152, slowOperationsBackups: 5 } }));
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "1001");
    expect(new ConfigStore(file).resolveWithSource(BACKUPS)).toMatchObject({ value: 3, source: "default" });
    expect(new ConfigStore(file).resolveWithSource(MAX)).toMatchObject({ value: 2097152, source: "file" });
  });

  it("says a bad environment value keeps masking a value set while the daemon runs, instead of promising a restart applies it", async () => {
    vi.stubEnv("OPENRIG_URL", "");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_MAX_BYTES", "");
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "1001");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const file = configPath();
    process.exitCode = undefined;
    await configCommand(file, { probeDaemonRunning: async () => true }).parseAsync(["node", "rig", "set", BACKUPS, "6"]);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(file, "utf8")).daemon).toMatchObject({ slowOperationsBackups: 6 });
    const out = logs.mock.calls.map((call) => call.join(" ")).join("\n");
    const note = errors.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(out).toContain(`${BACKUPS} file override saved; effective value 3 (source: default`);
    expect(out).toContain("OPENRIG_SLOW_OPERATIONS_BACKUPS=1001 isn't a valid value");
    expect(note).not.toContain("this takes effect on the next daemon restart");
    expect(note).toContain(`note: '${BACKUPS}' is read at daemon BOOT — the running daemon keeps its current value;`);
    expect(note).toContain("while OPENRIG_SLOW_OPERATIONS_BACKUPS=1001 is set, a restarted daemon uses the default 3, not the saved value");
    // With no environment value, the restart note stays as it was.
    vi.stubEnv("OPENRIG_SLOW_OPERATIONS_BACKUPS", "");
    errors.mockClear();
    await configCommand(file, { probeDaemonRunning: async () => true }).parseAsync(["node", "rig", "set", BACKUPS, "7"]);
    expect(errors.mock.calls.map((call) => call.join(" ")).join("\n")).toContain("this takes effect on the next daemon restart");
  });

  it("lists both keys in the help, with their defaults, the restart and the disk use", () => {
    const cmd = configCommand(configPath());
    let text = "";
    cmd.configureOutput({ writeOut: (chunk) => { text += chunk; } });
    cmd.outputHelp();
    expect(text).toContain("slow_operations_max_bytes, slow_operations_backups");
    expect(text).toContain("defaults 1048576 and 3");
    expect(text).toContain("(backups at most 1000)");
    expect(text).toContain("restart the daemon to apply");
    expect(text).toContain("(backups + 1) x max_bytes");
  });
});
