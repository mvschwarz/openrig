// The daemon's boot steps write OpenRig's managed Codex config once in each Codex home its Codex seats use, and nowhere
// else: a person's own ~/.codex is written at boot only while a seat lives there. Model-free: the `codex` on PATH is a
// stand-in that only answers --version, and every home is a temporary folder.
import { closeComposedDaemon } from "./helpers/close-composed-daemon.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("a daemon start with Codex seats", () => {
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-managed-boot-")); roots.push(root);
    const home = path.join(root, "home"), personal = path.join(home, ".codex"), openrigHome = path.join(root, "openrig"), bin = path.join(root, "bin");
    for (const dir of [personal, openrigHome, bin]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(personal, "config.toml"), '# the person\'s own config\nmodel = "fixture"\n');
    fs.writeFileSync(path.join(personal, "auth.json"), "placeholder, never read", { mode: 0o600 });
    fs.writeFileSync(path.join(bin, "codex"), `#!${process.execPath}\nif(process.argv.includes('--version'))console.log('codex-cli 0.155.1');else if(process.argv.includes('--help'))console.log('Usage: codex [OPTIONS]');\n`, { mode: 0o700 });
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`);
    vi.stubEnv("OPENRIG_HOME", openrigHome);
    vi.stubEnv("CODEX_HOME", undefined);
    vi.stubEnv("OPENRIG_DB", path.join(root, "openrig.sqlite"));
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED", "true");
    vi.stubEnv("OPENRIG_URL", undefined); vi.stubEnv("OPENRIG_PORT", undefined);
    return { root, home, personal, openrigHome, managed: path.join(openrigHome, "codex-home") };
  }

  it.each([true, false])("writes OpenRig's managed config only in the homes its seats use (a seat in the person's home: %s)", async (personalSeat) => {
    const f = fixture();
    vi.resetModules();
    const { createDaemon } = await import("../src/startup.js");
    const start = () => createDaemon({ dbPath: process.env.OPENRIG_DB!, tmuxExec: async () => "", cmuxFactory: async () => { throw Error("fixture: no cmux"); } });
    const first = await start();
    try {
      const repo = new RigRepository(first.db);
      const rig = repo.createRig("boot");
      repo.addNode(rig.id, "dev.managed", { runtime: "codex", env: { CODEX_HOME: f.managed } });
      if (personalSeat) repo.addNode(rig.id, "dev.personal", { runtime: "codex" });
    } finally { await closeComposedDaemon(first); }
    const before = fs.readFileSync(path.join(f.personal, "config.toml"), "utf8");
    const second = await start();
    try {
      const managedConfig = fs.readFileSync(path.join(f.managed, "config.toml"), "utf8");
      expect(managedConfig).toContain("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");
      // The managed home was prepared before Codex config was written there: its sign-in is the person's, linked.
      expect(fs.readlinkSync(path.join(f.managed, "auth.json"))).toBe(path.join(f.personal, "auth.json"));
      const personalConfig = fs.readFileSync(path.join(f.personal, "config.toml"), "utf8");
      if (personalSeat) expect(personalConfig).toContain("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");
      else expect(personalConfig).toBe(before);
      expect(fs.readFileSync(path.join(f.personal, "auth.json"), "utf8")).toBe("placeholder, never read");
    } finally { await closeComposedDaemon(second); }
  }, 120000);
});
