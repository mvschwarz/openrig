import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/config-store.js";
import { SettingsStore, describeSettingKey } from "../../daemon/src/domain/user-settings/settings-store.js";

let home: string, file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "terminal-sizing-")); file = join(home, "config.json");
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_TERMINAL_SIZING", undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
const save = (value: unknown) => writeFileSync(file, JSON.stringify({ terminal: { sizing: value } }));
const readers = [
  { name: "CLI", read: () => new ConfigStore(file).resolveWithSource("terminal.sizing") },
  { name: "daemon", read: () => new SettingsStore(file).resolveOne("terminal.sizing") },
];

describe.each(readers)("$name terminal sizing", ({ read }) => {
  it.each(["latest", "lease"])("keeps valid file string %s and its source", (value) => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    save(value); expect(read()).toMatchObject({ value, source: "file" });
    expect(stderr).not.toHaveBeenCalled();
  });
  it.each([
    { value: ["latest"] }, { value: ["lease"] }, { value: [["latest"]] }, { value: [["lease"]] },
    { value: [] }, { value: {} }, { value: true }, { value: false }, { value: 0 }, { value: 1 },
    { value: "bogus" }, { value: " latest " }, { value: ["latest", "lease"] },
  ])("warns and uses the default for malformed file value $value", ({ value }) => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    save(value); expect(read()).toMatchObject({ value: "lease", source: "default" });
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('file value for terminal.sizing rejected: Invalid value for terminal.sizing: must be "lease" or "latest"'));
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("falling back to default"));
  });
  it.each([{ value: null }, { value: "" }])("keeps the ordinary unset fallback for $value", ({ value }) => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    save(value); expect(read()).toMatchObject({ value: "lease", source: "default" });
    expect(stderr).not.toHaveBeenCalled();
  });
  it.each(["latest", "lease"])("keeps environment string %s ahead of a malformed file value", (value) => {
    save(["latest"]); vi.stubEnv("OPENRIG_TERMINAL_SIZING", value);
    expect(read()).toMatchObject({ value, source: "env" });
  });
});

it("keeps the CLI aggregate consumer and both write paths on strings", () => {
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  save(["latest"]); expect(new ConfigStore(file).resolve().terminal.sizing).toBe("lease");
  const cli = new ConfigStore(file), daemon = new SettingsStore(file);
  for (const value of ["latest", "lease"]) {
    cli.set("terminal.sizing", value); expect(cli.resolve().terminal.sizing).toBe(value);
    daemon.set("terminal.sizing", value); expect(daemon.resolveOne("terminal.sizing")).toMatchObject({ value, source: "file" });
  }
  expect(() => cli.set("terminal.sizing", "bogus")).toThrow('must be "lease" or "latest"');
  expect(() => daemon.set("terminal.sizing", "bogus")).toThrow('must be "lease" or "latest"');
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining("file value for terminal.sizing rejected"));
});

it("retains the browser enum choices metadata", () => {
  expect(describeSettingKey("terminal.sizing")).toMatchObject({ type: "enum", choices: ["lease", "latest"] });
});
