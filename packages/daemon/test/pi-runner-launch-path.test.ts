// A seat's runtime binary must be the one the daemon checked. The pane's login shell can reorder PATH (macOS
// path_helper puts /etc/paths.d, such as /opt/homebrew/bin, first), so the runner looks the runtime up on the daemon's
// PATH, carried as OPENRIG_LAUNCH_PATH, before its own. Its child keeps the pane's PATH for its tools.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { shellQuote, shellWord } from "../src/adapters/shell-quote.js";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPiRunnerCommand, piSeatPaths, PI_RUNNER_LAUNCH_PATH_ENV } from "../src/adapters/pi-runner-protocol.js";
import { durableNodeExecutable } from "../src/domain/durable-node-executable.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { OmpRuntimeAdapter } from "../src/adapters/omp-runtime-adapter.js";
import { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import { OmpResumeAdapter } from "../src/adapters/omp-resume.js";
import { PiCommunityRuntimeAdapter } from "../src/adapters/pi-community-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const RUNNER = nodePath.join(__dirname, "..", "src", "adapters", "pi-runner.ts");

let root: string | null = null;
afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = null; });

/** Run the real runner once. Each PATH directory not in `without` gets a fake `name` that records its directory and PATH, then exits. */
function runRunner(opts: { name: string; runnerArgs: string[]; pane: string[]; launch?: string[]; without?: string[] }) {
  root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-launch-path-")));
  const ran = nodePath.join(root, "ran.json");
  const dir = (label: string) => nodePath.join(root!, label);
  for (const label of new Set([...opts.pane, ...(opts.launch ?? [])])) {
    fs.mkdirSync(dir(label), { recursive: true });
    if (opts.without?.includes(label)) continue;
    fs.writeFileSync(nodePath.join(dir(label), opts.name),
      `#!/bin/sh\nprintf '{"dir":"%s","path":"%s","launchPath":"%s"}' '${label}' "$PATH" "\${OPENRIG_LAUNCH_PATH-}" > '${ran}'\nexit 3\n`, { mode: 0o755 });
  }
  const panePath = [...opts.pane.map(dir), "/usr/bin", "/bin"].join(":");
  const env: Record<string, string> = { PATH: panePath, HOME: root, TMPDIR: os.tmpdir() };
  if (opts.launch) env[PI_RUNNER_LAUNCH_PATH_ENV] = [...opts.launch.map(dir), "/usr/bin", "/bin"].join(":");
  const result = spawnSync(process.execPath, ["--import", "tsx", RUNNER,
    "--session-name", "dev@rig", "--state-root", nodePath.join(root, "state"), "--cwd", root, "--launch-id", "launch-1",
    ...opts.runnerArgs], { env, input: "", encoding: "utf8", timeout: 30_000 });
  const output = `${result.stdout}${result.stderr}`;
  return { ran: fs.existsSync(ran) ? JSON.parse(fs.readFileSync(ran, "utf8")) as { dir: string; path: string; launchPath: string } : undefined, output, panePath };
}

const kinds = [
  { kind: "pi", name: "pi", runnerArgs: ["--no-approve"] },
  { kind: "omp", name: "omp", runnerArgs: ["--runtime", "omp", "--approval-mode", "always-ask"] },
  { kind: "pi-rpc fork", name: "omo", runnerArgs: ["--runtime", "omo", "--no-approve", "--command", "omo"] },
] as const;

describe("runner runtime lookup uses the daemon's PATH first", () => {
  it.each(kinds)("$kind runs the binary on the daemon's PATH, not the pane's earlier one; its child keeps the pane PATH", ({ name, runnerArgs }) => {
    const { ran, output, panePath } = runRunner({ name, runnerArgs, pane: ["host-bin", "daemon-bin"], launch: ["daemon-bin"] });
    expect(ran?.dir, output).toBe("daemon-bin");
    expect(ran?.path).toBe(panePath);
    expect(ran?.launchPath).toBe("");
  }, 40_000);

  it.each(kinds)("$kind falls back to the pane's PATH when the daemon's PATH lacks it", ({ name, runnerArgs }) => {
    const { ran, output } = runRunner({ name, runnerArgs, pane: ["host-bin"], launch: ["other-bin"], without: ["other-bin"] });
    expect(ran?.dir, output).toBe("host-bin");
  }, 40_000);

  it("without a daemon PATH, Pi keeps the pane's lookup", () => {
    const { ran, output } = runRunner({ name: "pi", runnerArgs: ["--no-approve"], pane: ["host-bin", "daemon-bin"] });
    expect(ran?.dir, output).toBe("host-bin");
  }, 40_000);
});

// Run once with this daemon's own interpreter, and once with an interpreter path and a temporary directory that hold a space.
// The builder quotes a path that needs it, so the expectations are written the way the builder writes them.
describe.each([
  { label: "this daemon's interpreter", execPath: undefined as string | undefined, tmpName: "brew-node-" },
  { label: "an interpreter path with a space", execPath: "/opt/Node Dist/bin/node", tmpName: "brew node-" },
])("launch sites carry the daemon's PATH to the runner ($label)", ({ execPath, tmpName }) => {
  const daemonPath = "/daemon/bin:/Applications/Some App.app/bin";
  const realExecPath = Object.getOwnPropertyDescriptor(process, "execPath")!;
  beforeEach(() => { if (execPath) Object.defineProperty(process, "execPath", { ...realExecPath, value: execPath }); });
  afterEach(() => { Object.defineProperty(process, "execPath", realExecPath); });
  // As the builder writes it: quoted for the shell when its path needs quoting.
  const interpreter = () => shellWord(durableNodeExecutable());
  const prefixOf = () => `env '${PI_RUNNER_LAUNCH_PATH_ENV}=${daemonPath}' ${interpreter()} `;
  const base = { runnerEntryPath: "/r.js", sessionName: "s@rig", stateRoot: "/sr", cwd: "/work", trust: "no-approve" as const, launchId: "L1" };

  it("prefixes the command only when a launch PATH is given", () => {
    expect(buildPiRunnerCommand({ ...base, launchPath: daemonPath })).toBe(`env '${PI_RUNNER_LAUNCH_PATH_ENV}=${daemonPath}' ${buildPiRunnerCommand(base)}`);
    // #5222: the runner starts with the interpreter the daemon runs on, named by its absolute path, not `node` looked up on
    // the pane's PATH (which a shell that skipped its profile may not have), by its durable spelling.
    expect(buildPiRunnerCommand(base).startsWith(`${interpreter()} `)).toBe(true);
  });

  // A daemon running from a Homebrew Node keg names that formula's opt link, as the daemon's other long-lived commands do:
  // an upgrade replaces the versioned keg (and may delete it) while the daemon keeps running, and the opt link follows it.
  it("a daemon on a versioned Homebrew Node keg starts the runner through the formula's opt link", () => {
    const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), tmpName)));
    const keg = nodePath.join(root, "Cellar", "node", "22.11.0");
    fs.mkdirSync(nodePath.join(keg, "bin"), { recursive: true });
    fs.writeFileSync(nodePath.join(keg, "bin", "node"), "#!/bin/sh\n", { mode: 0o755 });
    fs.mkdirSync(nodePath.join(root, "opt"));
    fs.symlinkSync(keg, nodePath.join(root, "opt", "node"));
    const original = Object.getOwnPropertyDescriptor(process, "execPath")!;
    Object.defineProperty(process, "execPath", { ...original, value: nodePath.join(keg, "bin", "node") });
    const optNode = shellWord(nodePath.join(root, "opt", "node", "bin", "node"));
    try {
      expect(buildPiRunnerCommand(base).startsWith(`${optNode} `)).toBe(true);
      // The keg upgraded: the opt link now names a newer keg, and the runner still starts through it.
      const newer = nodePath.join(root, "Cellar", "node", "23.1.0");
      fs.mkdirSync(nodePath.join(newer, "bin"), { recursive: true });
      fs.writeFileSync(nodePath.join(newer, "bin", "node"), "#!/bin/sh\n", { mode: 0o755 });
      fs.rmSync(nodePath.join(root, "opt", "node"));
      fs.symlinkSync(newer, nodePath.join(root, "opt", "node"));
      fs.rmSync(keg, { recursive: true });
      expect(buildPiRunnerCommand(base).startsWith(`${optNode} `)).toBe(true);
    } finally {
      Object.defineProperty(process, "execPath", original);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function fakeSeat(stateRoot: string, seat: string) {
    const files: Record<string, string> = {};
    const sessionFile = nodePath.join(piSeatPaths(stateRoot, seat).sessionsDir, "current.jsonl");
    files[sessionFile] = "history";
    const fsOps = {
      readFile: (p: string) => files[p]!, writeFile: (p: string, c: string) => { files[p] = c; },
      exists: (p: string) => p in files, mkdirp: () => {},
    };
    const tmux = {
      sendShellCommand: vi.fn(async (_session: string, command: string) => {
        const launchId = /--launch-id '([^']+)'/.exec(command)?.[1];
        files[piSeatPaths(stateRoot, seat).runnerStatePath] = JSON.stringify({ ready: true, launchId, sessionFile, updatedAt: "t" });
        return { ok: true };
      }),
      sendKeys: vi.fn(async () => ({ ok: true })),
      capturePaneContent: vi.fn(async () => ""),
      getSessionEnv: vi.fn(async () => undefined),
    } as unknown as TmuxAdapter;
    return { fsOps, tmux, sessionFile, typed: () => vi.mocked(tmux.sendShellCommand).mock.calls[0]?.[1] };
  }

  const preset = {
    name: "omo", command: "omo", maintainer: "fixture", limits: [], protocol: "pi-rpc" as const, launchResult: false, namesConversation: false,
    resume: true, startupAssisted: false, firstInput: false, runner: false, passesModel: false, launchWrapper: false, path: "/fake/omo.yaml",
  };

  it.each(["pi", "omp", "pi-rpc fork"] as const)("%s launch", async (kind) => {
    const seat = "dev@rig", stateRoot = "/state";
    const { fsOps, tmux, typed } = fakeSeat(stateRoot, seat);
    const deps = { fsOps, tmux, stateRoot, runnerEntryPath: "/daemon/pi-runner.js", launchPath: daemonPath, sleep: async () => {} };
    const adapter = kind === "omp" ? new OmpRuntimeAdapter(deps)
      : kind === "pi" ? new PiRuntimeAdapter(deps)
      : PiCommunityRuntimeAdapter.fromPiAdapter(new PiRuntimeAdapter(deps), "omo", preset as never);
    const result = await adapter.launchHarness({ tmuxSession: seat, cwd: "/work" } as never, { name: seat });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(typed()).toMatch(new RegExp(`^${prefixOf().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'/daemon/pi-runner.js' `));
  });

  it.each(["pi", "omp"] as const)("%s resume", async (kind) => {
    const seat = "dev@rig", stateRoot = "/state";
    const { fsOps, tmux, typed, sessionFile } = fakeSeat(stateRoot, seat);
    const Adapter = kind === "omp" ? OmpResumeAdapter : PiResumeAdapter;
    const result = await new Adapter(tmux, fsOps, { stateRoot, runnerEntryPath: "/daemon/pi-runner.js" }, { launchPath: daemonPath, sleep: async () => {} })
      .resume(seat, `${kind}_session_file`, sessionFile, "/work");
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(typed()?.startsWith(`${prefixOf()}'/daemon/pi-runner.js' `)).toBe(true);
  });
});

// A real login profile models the macOS path_helper ordering without depending
// on Homebrew or a globally installed Pi. Only this fixture's tmux server runs.
let hasTmux = false;
try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); hasTmux = true; } catch { /* optional native dependency */ }
it.skipIf(!hasTmux || process.platform === "win32")("a login profile's shadow pi cannot replace the binary the daemon checked", async () => {
  root = fs.realpathSync(fs.mkdtempSync(nodePath.join(process.env.TMUX_TMPDIR ?? (process.platform === "darwin" ? "/private/tmp" : os.tmpdir()), "pi-login-")));
  const socket = nodePath.join(root, "tmux.sock");
  const daemonBin = nodePath.join(root, "daemon-bin"), shadowBin = nodePath.join(root, "profile-bin");
  const ran = nodePath.join(root, "ran.json"), profilePi = nodePath.join(root, "profile-pi");
  const profilePath = nodePath.join(root, "profile-path");
  for (const [dir, label] of [[daemonBin, "checked"], [shadowBin, "shadow"]] as const) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(nodePath.join(dir, "pi"), `#!${process.execPath}
if (process.argv.includes('--version')) { console.log(${JSON.stringify(label)}); process.exit(0); }
require('node:fs').writeFileSync(${JSON.stringify(ran)}, JSON.stringify({binary:${JSON.stringify(label)}, path:process.env.PATH, launchPath:process.env.OPENRIG_LAUNCH_PATH ?? null}));
process.exit(3);
`, { mode: 0o755 });
  }
  fs.symlinkSync(process.execPath, nodePath.join(daemonBin, "node"));
  const daemonPath = `${daemonBin}:/usr/bin:/bin`;
  const check = spawnSync("pi", ["--version"], { env: { PATH: daemonPath }, encoding: "utf8" });
  expect(check.status, check.stderr).toBe(0);
  expect(check.stdout.trim()).toBe("checked");
  fs.writeFileSync(nodePath.join(root, ".bash_profile"),
    `export PATH=${shellQuote(shadowBin + ":" + daemonPath)}\ncommand -v pi > ${shellQuote(profilePi)}\nprintf '%s' "$PATH" > ${shellQuote(profilePath)}\n`);
  const command = buildPiRunnerCommand({ runnerEntryPath: RUNNER, sessionName: "login@fixture", stateRoot: nodePath.join(root, "state"), cwd: root, launchId: "login", trust: "no-approve", launchPath: daemonPath });
  const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  try {
    const start = spawnSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "login",
      "-e", `HOME=${root}`, "-e", `PATH=${daemonPath}`, "-c", root,
      `/bin/bash --login -c ${shellQuote(`NODE_OPTIONS=${shellQuote(`--import ${loader}`)} ${command}`)}`], { encoding: "utf8" });
    expect(start.status, start.stderr).toBe(0);
    await vi.waitFor(() => expect(fs.existsSync(ran)).toBe(true), { timeout: 15_000, interval: 25 });
    expect(fs.readFileSync(profilePi, "utf8").trim()).toBe(nodePath.join(shadowBin, "pi"));
    const child = JSON.parse(fs.readFileSync(ran, "utf8")) as { binary: string; path: string; launchPath: string | null };
    expect(child.binary).toBe(check.stdout.trim());
    expect(child.path).toBe(fs.readFileSync(profilePath, "utf8"));
    expect(child.path.startsWith(shadowBin + ":")).toBe(true);
    expect(child.launchPath).toBeNull();
  } finally {
    spawnSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore" });
  }
}, 20_000);
