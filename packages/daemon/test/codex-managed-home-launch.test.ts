// A Codex start in a seat's own home makes that home ready first (OpenRig's own Codex home must exist before Codex runs
// there), and a home that couldn't be made ready is said in the start's result, not refused. Every executable below is a
// fixture; nothing signs in.
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";

const exec = promisify(execFile), roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-managed-launch-")); roots.push(root);
  const home = path.join(root, "home"), seatHome = path.join(root, "openrig", "codex-home"), cwd = path.join(root, "project"), bin = path.join(root, "bin");
  for (const dir of [home, cwd, bin]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(bin, "codex"), `#!${process.execPath}\nconst r={home:process.env.CODEX_HOME};if(process.argv.includes('--help'))console.log('Usage: codex [OPTIONS]');else if(process.argv.includes('--version'))console.log('codex-cli 0.155.1');else console.log(JSON.stringify(r));\n`, { mode: 0o700 });
  const cli = path.join(bin, "rig"); fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, OPENRIG_HOME: path.join(root, "openrig") };
  const ids: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig", OPENRIG_RUNTIME: "codex", OPENRIG_OCCUPANT_GENERATION: "generation" };
  const tmux = { getPaneCommand: vi.fn(async () => "bash"), getSessionEnv: vi.fn(async (_s: string, k: string) => ids[k]),
    sendShellCommand: vi.fn(async (_s: string, _cmd: string) => ({ ok: true })) };
  const fsOps = { homedir: home, readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c),
    exists: fs.existsSync, mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); } };
  const launchEnv = new (SeatLaunchEnvironment as any)(tmux, env, root, cli, undefined) as SeatLaunchEnvironment;
  const run = (cmd: string) => exec("/bin/bash", ["--noprofile", "--norc", "-c", cmd], { cwd, env, timeout: 15000 });
  return { root, home, seatHome, cwd, env, tmux, fsOps, launchEnv, run };
}

/** The preparation OpenRig wires: it makes the home (here, just the folder), or says why it couldn't. */
function preparer(seatHome: string, why?: string) {
  return vi.fn((home: string) => {
    if (home !== seatHome) return undefined;
    if (why) return why;
    fs.mkdirSync(home, { recursive: true });
    return undefined;
  });
}

function adapter(f: ReturnType<typeof fixture>, prepareSeatHome: (home: string) => string | undefined) {
  const a = new CodexRuntimeAdapter({ tmux: f.tmux as any, fsOps: f.fsOps, seatHome: (nodeId) => nodeId === "node" ? f.seatHome : undefined,
    launchPath: f.env.PATH, seatLaunchEnvironment: f.launchEnv, resolveGitAddDirs: async () => [],
    resolveManagedConfigSettings: async () => ({ enabled: true, codexVersion: "0.120.0" }), prepareSeatHome } as never);
  vi.spyOn(a as any, "dismissSkippableCodexUpdatePrompt").mockResolvedValue(undefined);
  vi.spyOn(a as any, "captureFreshThreadId").mockResolvedValue("fresh");
  vi.spyOn(a as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
  return a;
}

it.each(["fresh", "resume"])("a %s start in the seat's own home prepares it before Codex config is written there", async (kind) => {
  const f = fixture();
  const prepare = preparer(f.seatHome);
  const a = adapter(f, prepare);
  const result = await a.launchHarness({ nodeId: "node", tmuxSession: "seat@rig", cwd: f.cwd } as any,
    { name: "seat", ...(kind === "resume" ? { resumeToken: "old" } : {}) });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(prepare).toHaveBeenCalledWith(f.seatHome);
  expect(JSON.parse((await f.run(f.tmux.sendShellCommand.mock.calls.at(-1)![1])).stdout).home).toBe(f.seatHome);
  expect(fs.readFileSync(path.join(f.seatHome, "config.toml"), "utf8")).toContain("codex_hooks = true");
});

it("a seat without its own home isn't prepared", async () => {
  const f = fixture();
  const prepare = preparer(f.seatHome);
  const a = adapter(f, prepare);
  expect((await a.launchHarness({ nodeId: "other", tmuxSession: "seat@rig", cwd: f.cwd } as any, { name: "seat" })).ok).toBe(true);
  expect(prepare).not.toHaveBeenCalled();
});

it("a home that couldn't be prepared is named in the start's warnings, and the start isn't refused for it", async () => {
  const f = fixture();
  fs.mkdirSync(f.seatHome, { recursive: true });
  const a = adapter(f, preparer(f.seatHome, "OpenRig couldn't prepare its own Codex home (fixture)"));
  const result = await a.launchHarness({ nodeId: "node", tmuxSession: "seat@rig", cwd: f.cwd } as any, { name: "seat" });
  expect(result.ok).toBe(true);
  expect((result as { warnings?: string[] }).warnings).toEqual(expect.arrayContaining([expect.stringContaining("OpenRig couldn't prepare its own Codex home (fixture)")]));
});

it("the boot step and the legacy resume's managed config prepare the home they write", async () => {
  const f = fixture();
  const prepare = preparer(f.seatHome);
  const a = adapter(f, prepare);
  await a.ensureManagedConfig(f.seatHome);
  expect(prepare).toHaveBeenCalledWith(f.seatHome);
  expect(fs.readFileSync(path.join(f.seatHome, "config.toml"), "utf8")).toContain("codex_hooks = true");
  await a.ensureManagedConfig();
  expect(prepare).toHaveBeenCalledTimes(1);
});
