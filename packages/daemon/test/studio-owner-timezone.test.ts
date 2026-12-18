// Studio's owner.timeZone comes from the person's ui.timezone setting when they configured it (the environment or config.json, through
// the settings resolver): Studio's day labels and Press windows, and the digests skill's reminders, follow it instead of the machine's
// clock. The setting's built-in default gives no zone, so an unset machine keeps its own clock. Settings that can't be read give no answer.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localStudioComposition, studioOwner, studioOwnerTimeZone, type LocalStudioCompositionOptions } from "../src/domain/studio-local-composition.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.restoreAllMocks(); });

/** A config.json of its own (written when `config` is given), and OPENRIG_UI_TIMEZONE set (a string) or unset (null). */
function settings(config: Record<string, unknown> | string | null, env: string | null = null): SettingsStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-owner-timezone-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  if (config !== null) fs.writeFileSync(file, typeof config === "string" ? config : JSON.stringify(config));
  const prior = process.env.OPENRIG_UI_TIMEZONE;
  if (env === null) delete process.env.OPENRIG_UI_TIMEZONE; else process.env.OPENRIG_UI_TIMEZONE = env;
  cleanups.push(() => { if (prior === undefined) delete process.env.OPENRIG_UI_TIMEZONE; else process.env.OPENRIG_UI_TIMEZONE = prior; });
  return new SettingsStore(file);
}

const options: LocalStudioCompositionOptions = {
  uiEntry: "/payload/ui/server/host.mjs", uiConfigFile: "/studio/ui.json", uiPort: 9440, sdkPort: 9450,
  sdkRoot: "/payload/sdk", appsRoot: "/studio/apps", studioDir: "/studio", daemonUrl: "http://127.0.0.1:7433",
  workspaceName: "machine", ownerName: "Ada", roots: { project: "/work" },
  bearerToken: "synthetic-operator", terminalBearerToken: "synthetic-terminal", environment: { PATH: "/usr/bin" },
  signIn: { home: "/studio/data/signin", box: "core-x", agentHome: "/home/ada", codexHome: "/home/ada/.codex",
    claudeConfigDir: "/home/ada/.claude", tmuxSocket: "openrig-signin-core-x", claude: "/bin/claude", codex: "/bin/codex",
    gh: "/bin/gh", vercel: "/bin/vercel", ghConfigDir: "/home/ada/.config/gh", vercelDir: "/home/ada/.local/share/com.vercel.cli",
    agentEnvTokens: [] },
  onError: () => {},
};

describe("the owner block Studio's UI reads", () => {
  it("carries the time zone beside the name when there is one, and only the name when there isn't", () => {
    expect(localStudioComposition({ ...options, ownerTimeZone: "America/Los_Angeles" }).uiConfig.owner)
      .toEqual({ name: "Ada", timeZone: "America/Los_Angeles" });
    expect(localStudioComposition(options).uiConfig.owner).toEqual({ name: "Ada" });
    expect(studioOwner("Ada", undefined)).toEqual({ name: "Ada" });
    expect(studioOwner("Ada", "Europe/London")).toEqual({ name: "Ada", timeZone: "Europe/London" });
  });
});

describe("studioOwnerTimeZone: ui.timezone when the person configured it, as the settings resolver gives it", () => {
  it("no zone when nothing sets it: the setting's built-in default isn't the person's choice", () => {
    expect(studioOwnerTimeZone(settings(null))).toEqual({ ok: true });
    expect(studioOwnerTimeZone(settings({ ui: {} }))).toEqual({ ok: true });
  });

  it("a valid zone in config.json, and the environment's over it", () => {
    expect(studioOwnerTimeZone(settings({ ui: { timezone: "Europe/London" } }))).toEqual({ ok: true, zone: "Europe/London" });
    expect(studioOwnerTimeZone(settings({ ui: { timezone: "Europe/London" } }, "Asia/Tokyo"))).toEqual({ ok: true, zone: "Asia/Tokyo" });
  });

  it("a configured zone equal to the built-in default is still the person's choice", () => {
    expect(studioOwnerTimeZone(settings({ ui: { timezone: "America/Los_Angeles" } }))).toEqual({ ok: true, zone: "America/Los_Angeles" });
    expect(studioOwnerTimeZone(settings(null, "America/Los_Angeles"))).toEqual({ ok: true, zone: "America/Los_Angeles" });
  });

  it.each([
    ["an invalid environment value falls back to config.json's valid one", { ui: { timezone: "Europe/London" } }, "Mars/Olympus_Mons", "Europe/London"],
    ["an invalid environment value with nothing in config.json gives no zone", null, "Mars/Olympus_Mons", undefined],
    ["an offset in config.json gives no zone", { ui: { timezone: "+02:00" } }, null, undefined],
    ["an unknown name in config.json gives no zone", { ui: { timezone: "Not/AZone" } }, null, undefined],
  ])("%s, and the resolver reports the invalid value once across repeated reads", (_name, config, env, zone) => {
    const store = settings(config, env);
    const reports = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    for (let i = 0; i < 5; i++) expect(studioOwnerTimeZone(store)).toEqual(zone ? { ok: true, zone } : { ok: true });
    expect(reports.mock.calls.filter(([text]) => String(text).includes("ui.timezone"))).toHaveLength(1);
  });

  it("settings that can't be read give no answer, reported once, never a guess", () => {
    const store = settings("{ \"ui\": ");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) expect(studioOwnerTimeZone(store)).toMatchObject({ ok: false });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/time zone for Studio's owner couldn't be read .*keeps the zone it already has/);
  });

  it("a read that failed is tried again, with the file and environment unchanged, and the failure is reported once", () => {
    const store = settings({ ui: { timezone: "Europe/Berlin" } });
    const real = store.resolveOne.bind(store);
    let fail = 3;
    const flaky = { configPath: store.configPath,
      resolveOne: vi.fn((key: Parameters<typeof real>[0]) => { if (fail-- > 0) throw new Error("EACCES: permission denied"); return real(key); }) };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) expect(studioOwnerTimeZone(flaky)).toMatchObject({ ok: false });
    expect(studioOwnerTimeZone(flaky)).toEqual({ ok: true, zone: "Europe/Berlin" });
    expect(flaky.resolveOne).toHaveBeenCalledTimes(4);
    expect(warn).toHaveBeenCalledTimes(1);
    // A read that worked is kept: the resolver isn't asked again while nothing changed.
    expect(studioOwnerTimeZone(flaky)).toEqual({ ok: true, zone: "Europe/Berlin" });
    expect(flaky.resolveOne).toHaveBeenCalledTimes(4);
  });

  it("an edit of the same size, with its modification time put back, still reaches Studio", () => {
    const store = settings({ ui: { timezone: "Europe/London" } });
    // A whole-second time, as #4878's test sets it, so putting it back is exact (a Date keeps only milliseconds).
    const savedAt = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(store.configPath, savedAt, savedAt);
    expect(studioOwnerTimeZone(store)).toEqual({ ok: true, zone: "Europe/London" });
    const before = fs.statSync(store.configPath);
    fs.writeFileSync(store.configPath, JSON.stringify({ ui: { timezone: "Europe/Berlin" } }));
    fs.utimesSync(store.configPath, savedAt, savedAt);
    const after = fs.statSync(store.configPath);
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
    expect(studioOwnerTimeZone(store)).toEqual({ ok: true, zone: "Europe/Berlin" });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a config folder that can't be searched is unknown, not unset: no answer, then the zone again once it can", () => {
      const store = settings({ ui: { timezone: "Asia/Tokyo" } });
      const dir = path.dirname(store.configPath);
      expect(studioOwnerTimeZone(store)).toEqual({ ok: true, zone: "Asia/Tokyo" });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      fs.chmodSync(dir, 0o600);
      try {
        for (let i = 0; i < 3; i++) expect(studioOwnerTimeZone(store)).toMatchObject({ ok: false, reason: expect.stringMatching(/EACCES/) });
        expect(warn).toHaveBeenCalledTimes(1);
      } finally { fs.chmodSync(dir, 0o700); }
      expect(studioOwnerTimeZone(store)).toEqual({ ok: true, zone: "Asia/Tokyo" });
      // A file that's really gone is unset: no zone.
      fs.rmSync(store.configPath);
      expect(studioOwnerTimeZone(store)).toEqual({ ok: true });
    });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a config.json that can't be read is unknown too, and is read again once it can be, with its size and time unchanged", () => {
      const store = settings({ ui: { timezone: "Asia/Tokyo" } });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      fs.chmodSync(store.configPath, 0o000);
      try { expect(studioOwnerTimeZone(store)).toMatchObject({ ok: false }); }
      finally { fs.chmodSync(store.configPath, 0o600); }
      expect(studioOwnerTimeZone(store)).toEqual({ ok: true, zone: "Asia/Tokyo" });
    });

  it("reads again when config.json changes", () => {
    const store = settings({ ui: { timezone: "Europe/London" } });
    expect(studioOwnerTimeZone(store)).toEqual({ ok: true, zone: "Europe/London" });
    fs.writeFileSync(store.configPath, JSON.stringify({ ui: { timezone: "Australia/Sydney" } }));
    expect(studioOwnerTimeZone(store)).toEqual({ ok: true, zone: "Australia/Sydney" });
    fs.rmSync(store.configPath);
    expect(studioOwnerTimeZone(store)).toEqual({ ok: true });
  });
});
