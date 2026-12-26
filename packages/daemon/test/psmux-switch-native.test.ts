import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { PsmuxAdapter } from "../src/adapters/psmux.js";

const native = process.platform === "win32" && !!process.env.OPENRIG_TEST_PSMUX;
const canonical = "dev-test@sample", staging = "openrig-switch-" + "b".repeat(26);

/** psmux with its own data folder and server, nothing of a real install's. */
function sandbox(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const server = ["-S", join(root, "test")];
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
    PATH: dirname(process.execPath), HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, PSMUX_DATA_DIR: root, PSMUX_CONFIG_FILE: "NUL" };
  // The daemon's psmux commands run in its own environment, where the switch also finds their data folder.
  const saved = process.env.PSMUX_DATA_DIR;
  process.env.PSMUX_DATA_DIR = root;
  const raw = async (args: string[]) => (await promisify(execFile)(process.env.OPENRIG_TEST_PSMUX!, args,
    { cwd: root, env, windowsHide: true, timeout: 10000, encoding: "utf8" })).stdout;
  const p = new PsmuxAdapter(async () => { throw new Error("argv only"); }, undefined,
    argv => raw(argv.slice(1)), server);
  const command = (...args: string[]) => raw([...server, ...args]);
  const start = async (sessions: ReadonlyArray<readonly [string, string]>) => {
    for (const [name, generation] of sessions) {
      await command("new-session", "-d", "-s", name, "--", process.execPath, "-e", "setInterval(()=>{},1000)");
      await command("-t", "=" + name, "set-environment", "OPENRIG_NODE_ID", "test");
      await command("-t", "=" + name, "set-environment", "OPENRIG_OCCUPANT_GENERATION", generation);
    }
  };
  const close = async (names: string[]) => {
    if (saved === undefined) delete process.env.PSMUX_DATA_DIR; else process.env.PSMUX_DATA_DIR = saved;
    for (const name of names) await command("kill-session", "-t", "=" + name).catch(() => {});
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  return { root, p, command, start, close };
}

// A seat is bound to member@rig, a legacy r00- name or a kept one (session-name.ts).
it.runIf(native).each([canonical, "r00-demo-worker", "dev.impl@demo", "_dev@demo"])(
  "exchanges detached psmux sessions with the seat named %s and restores both processes after a refused commit", async seat => {
    const { p, command, start, close } = sandbox("openrig-native-switch-");
    const identity = (name: string) => command("-t", "=" + name, "display-message", "-p",
      "#{session_id}:#{pid}:#{pane_pid}");
    try {
      await start([[seat, "old"], [staging, "new"]]);
      const oldPane = (await p.listPanes(seat))[0]!.id;
      const nextPane = (await p.listPanes(staging))[0]!.id;
      const before = await identity(seat), next = await identity(staging);
      expect(before).not.toEqual(next);
      expect((await p.adoptRuntimeSwitchStaging({ nodeId: "test", stagingSession: staging, pane: nextPane,
        generations: ["new"] })).ok).toBe(true);
      const pair = { node: "test", canonical: seat, staging, oldGeneration: "old", nextGeneration: "new", oldPane, nextPane };
      expect(await p.arrangeSwitch(pair, "commit")).toEqual({ ok: true, pane: (await p.listPanes(seat))[0]!.id });
      expect(await identity(seat)).toBe(next);
      expect(await identity(staging)).toBe(before);
      expect(await p.getSessionEnv(seat, "OPENRIG_OCCUPANT_GENERATION")).toBe("new");
      expect(await p.arrangeSwitch(pair, "rollback")).toEqual({ ok: true, pane: oldPane });
      expect(await identity(seat)).toBe(before);
      expect(await identity(staging)).toBe(next);
    } finally {
      await close([seat, staging, staging + "-hold"]);
    }
  }, 30000);

// At the start of every command psmux reaps a server older than 10 s that its servers\ folder claims and no .port or
// .pid names, and its rename deletes the old .port before it writes the new one. While the exchange left the servers'
// claims in place, a server died in 9 of 10 runs with 16 commands polling on an idle machine, and in 2 of 10 with 4.
it.runIf(native)(
  "keeps both servers through repeated exchanges while other psmux commands run on the same data folder", async () => {
    const { root, p, command, start, close } = sandbox("openrig-native-hold-");
    let stop = false, polls = 0;
    const pollers: Array<Promise<void>> = [];
    const pid = async (name: string) => (await command("-t", "=" + name, "display-message", "-p", "#{pid}")).trim();
    const alive = (server: string) => { try { process.kill(Number(server), 0); return true; } catch { return false; } };
    try {
      await start([[canonical, "old"], [staging, "new"], ["bystander", "none"]]);
      const servers = [await pid(canonical), await pid(staging)];
      const oldPane = (await p.listPanes(canonical))[0]!.id;
      const nextPane = (await p.listPanes(staging))[0]!.id;
      expect((await p.adoptRuntimeSwitchStaging({ nodeId: "test", stagingSession: staging, pane: nextPane,
        generations: ["new"] })).ok).toBe(true);
      const pair = { node: "test", canonical, staging, oldGeneration: "old", nextGeneration: "new", oldPane, nextPane };
      // A separate fault: psmux answers a rename before it makes it, so a read can land in between and refuse the
      // exchange with both servers alive. The switch service then rolls back; so does this, a few times at most.
      const refusals: string[] = [];
      const move = async (direction: "commit" | "rollback", label: string): Promise<void> => {
        for (;;) {
          const result = await p.arrangeSwitch(pair, direction);
          expect(servers.map(alive), `${label}: ${result.ok ? "done" : result.message}`).toEqual([true, true]);
          if (result.ok) return;
          refusals.push(`${label}: ${result.message}`);
          expect(refusals.length, refusals.join("; ")).toBeLessThan(4);
          if (direction === "commit") await move("rollback", label + ", rolling back");
        }
      };
      // Old enough to be reaped (psmux ORPHAN_REAP_MIN_AGE is 10 s).
      await new Promise(resolve => setTimeout(resolve, 11_000));
      for (let i = 0; i < 16; ++i) pollers.push((async () => {
        while (!stop) { await command("-t", "=bystander", "display-message", "-p", "x").catch(() => {}); ++polls; }
      })());
      for (let round = 1; round <= 8; ++round) {
        await move("commit", `commit ${round}`);
        expect(await pid(canonical), `commit ${round}`).toBe(servers[1]);
        await move("rollback", `rollback ${round}`);
        expect(await pid(canonical), `rollback ${round}`).toBe(servers[0]);
      }
      stop = true;
      await Promise.all(pollers);
      expect(polls).toBeGreaterThan(40);
      expect(await pid(staging)).toBe(servers[1]);
      // Every hold is gone: no folder stands in for a server's claim.
      expect(readdirSync(join(root, "servers"), { withFileTypes: true }).filter(entry => !entry.isFile())).toEqual([]);
    } finally {
      stop = true;
      await Promise.all(pollers);
      await close([canonical, staging, staging + "-hold", "bystander"]);
    }
  }, 180000);
