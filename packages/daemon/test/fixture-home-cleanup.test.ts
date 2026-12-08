import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// The shared vitest setup makes a fixture home, a sibling user home and a TMPDIR of its own per worker. It
// removes them when the worker exits; before, a full run left them behind and filled the (RAM-backed) /tmp.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

/** Run the real setup in a child and return its paths after exit-time cleanup. */
function runSetup(env: Record<string, string | undefined> = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-home-run-"));
  roots.push(tmp);
  const child = spawnSync(process.execPath, [
    "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
    path.join(import.meta.dirname, "fixtures/fixture-home-child.ts"),
  ], {
    encoding: "utf-8", timeout: 60_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: env.TMPDIR ?? tmp,
      ...(process.platform === "win32" ? { TEMP: env.TMPDIR ?? tmp, TMP: env.TMPDIR ?? tmp } : {}), ...env },
  });
  expect(child.status, child.stderr).toBe(0);
  const homes = JSON.parse(child.stdout.trim().split("\n").pop()!) as {
    openrigHome: string; home: string; tmpdir: string; scratch: string;
    osHome: string; codexHome?: string; claudeConfigDir?: string; xdgConfig: string; codexVersion: string;
  };
  return { tmp, ...homes };
}
const fixtureEntries = (tmp: string) => fs.readdirSync(tmp).filter((name) => name.startsWith(".openrig-test-fixture-home-"));
/** Anything the worker left in the TMPDIR it was given: its homes, its own TMPDIR and what tests put in it.
 *  Not tsx's loader cache, which the child's launcher makes before the setup runs. */
const leftovers = (tmp: string) => fs.readdirSync(tmp).filter((name) => !name.startsWith("tsx-"));

describe("fixture homes are removed when the worker exits", () => {
  it.each([undefined, "1"])("isolates provider homes and runtime lookup with native opt-in=%s", optIn => {
    const { tmp, openrigHome, home, osHome, codexHome, claudeConfigDir, xdgConfig, codexVersion } = runSetup({
      HOME: "/synthetic-host-home", CODEX_HOME: "/synthetic-host-codex",
      CLAUDE_CONFIG_DIR: "/synthetic-host-claude", XDG_CONFIG_HOME: "/synthetic-host-xdg",
      OPENRIG_E2E_REAL_CODEX: optIn,
    });
    expect(home).toBe(`${openrigHome}-user-home`);
    expect(osHome).toBe(home);
    expect(codexHome).toBeUndefined();
    expect(claudeConfigDir).toBeUndefined();
    expect(xdgConfig).toBe(path.join(home, ".config"));
    expect(codexVersion).toBe("codex-cli 0.139.0");
    expect(leftovers(tmp)).toEqual([]);
  });

  it.skipIf(process.platform !== "darwin").each([false, true])("handles an explicit macOS per-user TMPDIR (keep=%s)", keep => {
    const systemTmp = spawnSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" });
    expect(systemTmp.status, systemTmp.stderr).toBe(0);
    const supplied = fs.mkdtempSync(path.join(fs.realpathSync(systemTmp.stdout.trim()), "fixture-override-"));
    roots.push(supplied);
    const { openrigHome, tmpdir, scratch } = runSetup({ TMPDIR: supplied, OPENRIG_TEST_KEEP_TMPDIR: keep ? "1" : undefined });
    expect(path.dirname(openrigHome)).toBe(keep ? supplied : fs.realpathSync("/tmp"));
    expect(keep ? tmpdir : path.dirname(tmpdir)).toBe(keep ? supplied : fs.realpathSync("/tmp"));
    expect(fs.existsSync(openrigHome)).toBe(false);
    expect(leftovers(supplied)).toEqual(keep ? [path.basename(scratch)] : []);
  }, 65_000);

  it("removes the fixture home and the user home", () => {
    const { tmp, openrigHome, home } = runSetup();
    expect(path.dirname(openrigHome)).toBe(tmp);
    expect(home).toBe(`${openrigHome}-user-home`);
    expect(fs.existsSync(openrigHome)).toBe(false);
    expect(fs.existsSync(home)).toBe(false);
    expect(fixtureEntries(tmp)).toEqual([]);
  });

  it("gives the worker its own short TMPDIR, so a test's os.tmpdir() mkdtemp is removed with it", () => {
    const { tmp, tmpdir, scratch } = runSetup();
    // The test's temp dir was made in a directory of the worker's own, directly under the TMPDIR it was given...
    expect(path.dirname(tmpdir)).toBe(tmp);
    expect(path.basename(tmpdir)).toMatch(/^o-[A-Za-z0-9]{6}$/);
    expect(path.dirname(scratch)).toBe(tmpdir);
    // ...and nothing is left once the worker has exited.
    expect(fs.existsSync(scratch)).toBe(false);
    expect(fs.existsSync(tmpdir)).toBe(false);
    expect(leftovers(tmp)).toEqual([]);
  });

  it("keeps os.tmpdir() as given when the package opts out, and still removes the homes", () => {
    const { tmp, openrigHome, home, tmpdir, scratch } = runSetup({ OPENRIG_TEST_KEEP_TMPDIR: "1" });
    // No TMPDIR of its own: a test's temp dir is made straight under the TMPDIR the run was given (it is the
    // test's to remove, as before)...
    expect(tmpdir).toBe(tmp);
    expect(path.dirname(scratch)).toBe(tmp);
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith("o-"))).toEqual([]);
    // ...but the fixture homes go with the worker.
    expect(fs.existsSync(openrigHome)).toBe(false);
    expect(fs.existsSync(home)).toBe(false);
    expect(fixtureEntries(tmp)).toEqual([]);
  });

  it.for(["SIGTERM", "SIGINT", "SIGHUP", "ipc"] as const)("removes both homes and its TMPDIR when the worker is ended by %s", async (signal, context) => {
    if (process.platform === "win32" && signal !== "ipc") context.skip();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-home-signal-"));
    roots.push(tmp);
    const child = spawn(process.execPath, [
      "--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
      path.join(import.meta.dirname, "fixtures/fixture-home-child.ts"), "wait",
    ], { stdio: ["ignore", "pipe", "inherit", "ipc"], env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: tmp,
      ...(process.platform === "win32" ? { TEMP: tmp, TMP: tmp } : {}) } });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("close", (code, sig) => resolve({ code, signal: sig })));
    try {
      let output = "";
      const homes = await new Promise<{ openrigHome: string; home: string; tmpdir: string; scratch: string }>((resolve, reject) => {
        child.stdout!.on("data", (chunk: Buffer) => {
          output += String(chunk);
          const line = output.split("\n").find((l) => l.startsWith("{") && l.endsWith("}"));
          if (line) resolve(JSON.parse(line));
        });
        child.once("close", () => reject(new Error(`child ended before it printed its homes: ${output}`)));
      });
      // Alive, and with both homes on disk, when the signal arrives.
      expect(fs.existsSync(homes.openrigHome)).toBe(true);
      expect(fs.existsSync(homes.home)).toBe(true);
      expect(fs.existsSync(homes.scratch)).toBe(true);

      if (signal === "ipc") child.send("exit");
      else child.kill(signal);

      expect(await closed).toEqual(signal === "ipc" ? { code: 0, signal: null } : { code: null, signal });
      expect(fs.existsSync(homes.openrigHome)).toBe(false);
      expect(fs.existsSync(homes.home)).toBe(false);
      expect(fs.existsSync(homes.scratch)).toBe(false);
      expect(fs.existsSync(homes.tmpdir)).toBe(false);
      expect(leftovers(tmp)).toEqual([]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  // A vitest worker ends by exiting or by SIGTERM; a retained scaffold has to outlast both, marker or not.
  it.skipIf(process.platform === "win32").each([
    ["exit", "retain"], ["SIGTERM", "retain"], ["exit", "retain-unmarked"], ["SIGTERM", "retain-unmarked"],
  ] as const)("keeps a retained scenario scaffold past the worker's %s (%s), and removes the rest", async (end, mode) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-home-retain-"));
    roots.push(tmp);
    const child = spawn(process.execPath, [
      "--import", createRequire(import.meta.url).resolve("tsx"),
      path.join(import.meta.dirname, "fixtures/fixture-home-child.ts"), end === "exit" ? "exit" : "wait", mode,
    ], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, TMPDIR: tmp } });
    try {
      let output = "", errors = "";
      child.stderr!.on("data", (chunk: Buffer) => { errors += String(chunk); });
      child.stdout!.on("data", (chunk: Buffer) => {
        output += String(chunk);
        if (end === "SIGTERM" && output.includes("\n")) child.kill(end);
      });
      await new Promise((resolve) => child.once("close", resolve));
      const { openrigHome, home, tmpdir, scratch, retained, released } = JSON.parse(output.trim().split("\n").pop()!);
      expect(path.dirname(retained)).toBe(tmpdir);
      const marker = path.join(retained, ".openrig-retained");
      if (mode === "retain") expect(fs.readFileSync(marker, "utf-8")).toBe("daemon not confirmed stopped\n");
      else {
        expect(fs.existsSync(marker)).toBe(false);
        expect(errors).toContain(`Retention marker not written in ${retained}: ENOENT`);
      }
      expect(fs.existsSync(path.join(retained, "openrig-home"))).toBe(true);
      expect(fs.readdirSync(tmpdir)).toEqual([path.basename(retained)]);
      for (const gone of [released, scratch, openrigHome, home]) expect(fs.existsSync(gone), gone).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
  }, 65_000);

  it("leaves a fixture home it only reused, which belongs to whoever made it", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-home-parent-"));
    roots.push(tmp);
    const parentHome = path.join(tmp, ".openrig-test-fixture-home-parent");
    fs.mkdirSync(parentHome);
    fs.writeFileSync(path.join(parentHome, ".openrig-fixture"), "");

    const { openrigHome, tmpdir } = runSetup({ OPENRIG_HOME: parentHome, TMPDIR: tmp });

    expect(openrigHome).toBe(parentHome);
    expect(fs.existsSync(path.join(parentHome, ".openrig-fixture"))).toBe(true);
    // It did not create the home, so it did not make a TMPDIR of its own either: that one is the parent's.
    expect(tmpdir).toBe(tmp);
  });

  it("never touches an OPENRIG_HOME from the environment that has no marker", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-home-owner-"));
    roots.push(tmp);
    fs.writeFileSync(path.join(tmp, "state.db"), "owner state");

    const { openrigHome } = runSetup({ OPENRIG_HOME: tmp });

    expect(openrigHome).not.toBe(tmp);
    expect(fs.readFileSync(path.join(tmp, "state.db"), "utf-8")).toBe("owner state");
  });
});
