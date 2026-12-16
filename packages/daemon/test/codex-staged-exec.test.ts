// #4731: a Codex seat's launch reaches its pane as a private script that /bin/sh runs (TmuxAdapter.sendShellCommand).
// Codex must replace that shell, as Pi, OMP and the community harnesses do. Left as its child, the pane's foreground reads
// as the shell, and delivery refuses to type into the seat ("could not verify its expected codex agent").
// The `codex` below is a private fixture that records its pid, parent and environment; nothing here starts Codex.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxAdapter, type TmuxFileOps } from "../src/adapters/tmux.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { isShellForeground } from "../src/domain/shell-classifier.js";
import { shellQuote as quote } from "../src/adapters/shell-quote.js";

const run = promisify(execFile);
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

function available(command: string, args: string[]) {
  try { execFileSync(command, args, { stdio: "ignore" }); return true; } catch { return false; }
}

function tempRoot(prefix: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(root);
  return root;
}

// Every Codex path that types a launch into the seat's pane shell: launchHarness's fresh, resume and fork launches, the
// in-place restart's resume (sendResumeCommand) and the legacy pod-less resume (CodexResumeAdapter).
const kinds = ["fresh", "resume", "fork", "restart in place", "legacy resume"] as const;

const tmuxPath = (() => {
  if (process.platform === "win32") return undefined;
  try { return path.resolve(execFileSync("/bin/sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim()); }
  catch { return undefined; }
})();

describe.skipIf(process.platform === "win32" || !tmuxPath || !available(tmuxPath, ["-V"]) || !available("bash", ["-c", ":"]))(
  "a staged Codex launch in a real pane", () => {
    it.each(kinds)("%s: Codex replaces the staging shell, so it is the pane shell's child and the pane's foreground", async kind => {
      const root = tempRoot("codex-fg-");
      const socket = path.join(root, "tmux"), bin = path.join(root, "bin"), cwd = path.join(root, "project");
      const home = path.join(root, "home"), daemonHome = path.join(root, "codex home"), marker = path.join(root, "started.json");
      for (const dir of [bin, cwd, home, daemonHome]) fs.mkdirSync(dir, { recursive: true });
      const recorder = path.join(root, "record.cjs");
      fs.writeFileSync(recorder, [
        "const fs = require('node:fs');",
        "if (process.argv.includes('--help')) { console.log('Usage: codex [OPTIONS]'); process.exit(0); }",
        "if (process.argv.includes('--version')) { console.log('codex-cli 0.155.1'); process.exit(0); }",
        "process.title = 'codex-fixture';",
        "process.on('SIGTERM', () => process.exit(0));",
        "fs.writeFileSync(process.env.FIXTURE_MARKER + '.part', JSON.stringify({ pid: process.pid, ppid: process.ppid, home: process.env.CODEX_HOME, argv: process.argv.slice(2) }));",
        "fs.renameSync(process.env.FIXTURE_MARKER + '.part', process.env.FIXTURE_MARKER);",
        "setInterval(() => {}, 1000);",
      ].join("\n"));
      fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(recorder)} "$@"\n`, { mode: 0o755 });
      const cli = path.join(bin, "rig");
      fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const launchPath = `${bin}:${path.dirname(process.execPath)}:${path.dirname(tmuxPath!)}:/usr/bin:/bin`;
      const env = { HOME: home, PATH: launchPath, TMPDIR: root, TERM: "xterm-256color", FIXTURE_MARKER: marker };
      const tm = async (args: string[]) => (await run("tmux", ["-S", socket, "-f", "/dev/null", ...args], { env, timeout: 8000 })).stdout;
      const transport = new TmuxAdapter(async command => {
        if (!command.startsWith("tmux ")) throw Error("Unexpected fixture command");
        return (await run("/bin/sh", ["-c", command.replace(/^tmux /, "tmux -S " + quote(socket) + " -f /dev/null ")], { env, timeout: 8000 })).stdout;
      });
      try {
        await tm(["new-session", "-d", "-s", "seat", "-c", cwd, "bash --noprofile --norc -i"]);
        for (const [key, value] of [["OPENRIG_NODE_ID", "node"], ["OPENRIG_SESSION_NAME", "seat"], ["OPENRIG_RUNTIME", "codex"], ["OPENRIG_OCCUPANT_GENERATION", "generation"]]) {
          await tm(["set-environment", "-t", "seat", key, value]);
        }
        const launchEnv = new SeatLaunchEnvironment(transport, { PATH: launchPath, HOME: home, OPENRIG_HOME: path.join(root, "instance") }, root, cli, daemonHome);
        const fsOps = { homedir: home, readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c),
          exists: fs.existsSync, mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); } };
        const binding = { nodeId: "node", tmuxSession: "seat", cwd } as never;
        if (kind === "legacy resume") {
          const adapter = new CodexResumeAdapter(transport, { codexHome: daemonHome, seatLaunchEnvironment: launchEnv, launchPath } as never);
          vi.spyOn(adapter as any, "verifyResume").mockResolvedValue({ ok: true });
          expect((await adapter.resume("seat", "codex_id", "old", cwd)).ok).toBe(true);
        } else {
          const adapter = new CodexRuntimeAdapter({ tmux: transport, fsOps, codexHome: daemonHome, launchPath, seatLaunchEnvironment: launchEnv,
            resolveGitAddDirs: async () => [], resolveManagedConfigSettings: async () => ({ enabled: true, codexVersion: "0.120.0" }) } as never);
          vi.spyOn(adapter as any, "dismissSkippableCodexUpdatePrompt").mockResolvedValue(undefined);
          vi.spyOn(adapter as any, "captureFreshThreadId").mockResolvedValue("fresh");
          vi.spyOn(adapter as any, "captureVerifiedForkId").mockResolvedValue("fresh");
          vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
          vi.spyOn(adapter as any, "verifyResumeInPane").mockResolvedValue({ ok: true });
          if (kind === "restart in place") {
            const built = await adapter.buildResumeCommand(binding, { name: "seat", resumeToken: "old" });
            if (!built.ok) throw Error(built.error);
            expect((await adapter.sendResumeCommand("seat", built.command, "old", "node")).ok).toBe(true);
          } else {
            expect((await adapter.launchHarness(binding, { name: "seat",
              ...(kind === "resume" ? { resumeToken: "old" } : kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) })).ok).toBe(true);
          }
        }
        await expect.poll(() => fs.existsSync(marker), { timeout: 8000 }).toBe(true);
        const got = JSON.parse(fs.readFileSync(marker, "utf8")) as { pid: number; ppid: number; home?: string; argv: string[] };
        const panePid = Number((await tm(["display-message", "-p", "-t", "seat", "#{pane_pid}"])).trim());
        const paneCommand = (await transport.getPaneCommand("seat")) ?? "";
        expect({ parent: got.ppid, shellForeground: isShellForeground(paneCommand) }).toEqual({ parent: panePid, shellForeground: false });
        expect(got.home).toBe(daemonHome);
        if (kind === "resume" || kind === "restart in place" || kind === "legacy resume") expect(got.argv).toEqual(expect.arrayContaining(["resume", "old"]));
        if (kind === "fork") expect(got.argv).toEqual(expect.arrayContaining(["fork", "parent"]));
        process.kill(got.pid, "SIGTERM");
      } finally {
        await tm(["kill-server"]).catch(() => {});
      }
    }, 30_000);
  },
);

// A selected or cleared account home adds steps to the Codex command: removing inherited provider keys, and for a clear,
// the stale home. Composed as `unset …; …` before the command, the staged `exec unset …` starts no agent (Pi met this in
// 0.7.11). The real SeatLaunchEnvironment composes the command, the real TmuxAdapter stages it as the Codex adapters do,
// and /bin/sh runs the staged script with stale keys and a stale home in its environment.
describe("a Codex account home in the staged script", () => {
  const stale = { CODEX_HOME: "/codex/stale", OPENAI_API_KEY: "fixture-openai", CODEX_API_KEY: "fixture-codex", ANTHROPIC_API_KEY: "fixture-anthropic" };

  async function staged(target: Parameters<SeatLaunchEnvironment["command"]>[2], selection: "selected" | "none", daemonHome?: string) {
    const root = tempRoot("codex-staged-exec-");
    const cli = path.join(root, "rig");
    fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    // Stands in for Codex: says which process it is and what it was given.
    fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\nprintf 'pid=%s\\n' \"$$\"\nenv\n", { mode: 0o700 });
    const paneTmux = {
      getPaneCommand: async () => "bash",
      getSessionEnv: async (_session: string, key: string) => key === "OPENRIG_NODE_ID" ? "codex-node" : "seat@rig",
    } as unknown as TmuxAdapter;
    const launch = new SeatLaunchEnvironment(paneTmux, { PATH: `${bin}:/usr/bin:/bin`, OPENRIG_HOME: root }, root, cli, daemonHome,
      (_node, _runtime, clearing) => selection === "none" ? undefined : clearing ? "/codex/configured" : "/codex/selected");
    const command = await launch.command("seat@rig", "codex --no-alt-screen", { codexCwd: root, ...target });
    const script = path.join(root, "launch.sh");
    const files = new Map<string, string>();
    let names = 0;
    const fileOps: TmuxFileOps = {
      // The first name is the staged script; later ones are the paste buffer that types its invocation.
      tmpName: () => names++ === 0 ? script : path.join(root, "paste.txt"), bufferName: () => "buffer",
      writeFile: vi.fn(async (file, text) => { files.set(file, text); }),
      unlink: vi.fn(async file => { files.delete(file); }),
    };
    const transport = new TmuxAdapter(vi.fn(async (request: string) => request.includes("#{pane_current_command}") ? "bash" : ""), fileOps);
    expect(await transport.sendShellCommand("seat@rig", command, undefined, { execInScript: true })).toEqual({ ok: true });
    const body = files.get(script)!;
    fs.writeFileSync(script, body, { mode: 0o600 });
    const child = spawn("/bin/sh", [script], { env: { PATH: "/usr/bin:/bin", ...stale } });
    let out = "", err = "";
    child.stdout.on("data", c => { out += c; });
    child.stderr.on("data", c => { err += c; });
    const code = await new Promise<number | null>(resolve => child.on("close", resolve));
    return { command, body, ran: { code, out, err, shellPid: child.pid } };
  }

  it.each([
    ["launch, selection read from the seat", { nodeId: "codex-node", runtime: "codex", generation: "g1" }, "/codex/selected"],
    ["resume with the seat's selection", { runtime: "codex", nodeId: "codex-node", accountHome: "/codex/selected" }, "/codex/selected"],
    ["account switch to a new home", { nodeId: "codex-node", runtime: "codex", accountHome: "/codex/switched" }, "/codex/switched"],
  ] as const)("%s: the script removes the provider keys and execs Codex in its own process", async (_case, target, home) => {
    const { body, ran } = await staged(target, "selected");
    expect(body.split("\n")[1]!.startsWith("exec /usr/bin/env ")).toBe(true);
    expect(ran.err).toBe("");
    expect(ran.code).toBe(0);
    expect(ran.out).toContain(`CODEX_HOME=${home}\n`);
    expect(ran.out).not.toContain("fixture-");
    // exec: Codex took over the staging shell's process.
    expect(ran.out).toContain(`pid=${ran.shellPid}\n`);
  });

  it("a clear back to the configured home sets that home and execs Codex (a clear removes no provider keys, as before)", async () => {
    const { body, ran } = await staged({ nodeId: "codex-node", runtime: "codex", accountHome: null }, "selected");
    expect(body.split("\n")[1]!.startsWith("exec /usr/bin/env ")).toBe(true);
    expect(ran.err).toBe("");
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("CODEX_HOME=/codex/configured\n");
    expect(ran.out).toContain(`pid=${ran.shellPid}\n`);
  });

  it("a clear with a home already assigned keeps that home, as it did over the export", async () => {
    const { ran } = await staged({ nodeId: "codex-node", runtime: "codex", accountHome: null, codexHome: "/codex/seat-own" }, "selected");
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("CODEX_HOME=/codex/seat-own\n");
    expect(ran.out).toContain(`pid=${ran.shellPid}\n`);
  });

  it("a clear with no configured home removes the stale home, and Codex still execs", async () => {
    const { ran } = await staged({ nodeId: "codex-node", runtime: "codex", accountHome: null }, "none");
    expect(ran.err).toBe("");
    expect(ran.code).toBe(0);
    expect(ran.out).not.toContain("CODEX_HOME=");
    expect(ran.out).toContain(`pid=${ran.shellPid}\n`);
  });

  it("a seat with no account selection composes as before: no key removal, and Codex execs", async () => {
    const { command, ran } = await staged({ nodeId: "codex-node", runtime: "codex" }, "none", "/codex/daemon");
    expect(command.startsWith("/usr/bin/env '")).toBe(true);
    expect(command).not.toMatch(/(^|[ ;])(unset|-u) /);
    expect(ran.code).toBe(0);
    expect(ran.out).toContain("CODEX_HOME=/codex/daemon\n");
    expect(ran.out).toContain(`pid=${ran.shellPid}\n`);
  });
});
