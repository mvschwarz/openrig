import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { PsmuxAdapter } from "../src/adapters/psmux.js";

it.runIf(process.platform === "win32" && !!process.env.OPENRIG_TEST_PSMUX)(
  "exchanges detached psmux sessions and restores both processes after a refused commit", async () => {
    const root = mkdtempSync(join(tmpdir(), "openrig-native-switch-"));
    const server = ["-S", join(root, "test")];
    const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
      PATH: dirname(process.execPath), HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
      TEMP: root, TMP: root, PSMUX_DATA_DIR: root, PSMUX_CONFIG_FILE: "NUL" };
    const raw = async (args: string[]) => (await promisify(execFile)(process.env.OPENRIG_TEST_PSMUX!, args,
      { cwd: root, env, windowsHide: true, timeout: 10000, encoding: "utf8" })).stdout;
    const p = new PsmuxAdapter(async () => { throw new Error("argv only"); }, undefined,
      argv => raw(argv.slice(1)), server);
    const canonical = "dev-test@sample", staging = "openrig-switch-" + "b".repeat(26);
    const command = (...args: string[]) => raw([...server, ...args]);
    const identity = (name: string) => command("-t", "=" + name, "display-message", "-p",
      "#{session_id}:#{pid}:#{pane_pid}");
    try {
      for (const [name, generation] of [[canonical, "old"], [staging, "new"]] as const) {
        await command("new-session", "-d", "-s", name, "--", process.execPath, "-e", "setInterval(()=>{},1000)");
        await command("-t", "=" + name, "set-environment", "OPENRIG_NODE_ID", "test");
        await command("-t", "=" + name, "set-environment", "OPENRIG_OCCUPANT_GENERATION", generation);
      }
      const oldPane = (await p.listPanes(canonical))[0]!.id;
      const nextPane = (await p.listPanes(staging))[0]!.id;
      const before = await identity(canonical), next = await identity(staging);
      expect(before).not.toEqual(next);
      expect((await p.adoptRuntimeSwitchStaging({ nodeId: "test", stagingSession: staging, pane: nextPane,
        generations: ["new"] })).ok).toBe(true);
      const pair = { node: "test", canonical, staging, oldGeneration: "old", nextGeneration: "new", oldPane, nextPane };
      expect(await p.arrangeSwitch(pair, "commit")).toEqual({ ok: true, pane: (await p.listPanes(canonical))[0]!.id });
      expect(await identity(canonical)).toBe(next);
      expect(await identity(staging)).toBe(before);
      expect(await p.getSessionEnv(canonical, "OPENRIG_OCCUPANT_GENERATION")).toBe("new");
      expect(await p.arrangeSwitch(pair, "rollback")).toEqual({ ok: true, pane: oldPane });
      expect(await identity(canonical)).toBe(before);
      expect(await identity(staging)).toBe(next);
    } finally {
      for (const name of [canonical, staging, staging + "-hold"])
        await command("kill-session", "-t", "=" + name).catch(() => {});
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30000);
