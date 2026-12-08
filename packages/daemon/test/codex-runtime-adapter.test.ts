import type { CodexPermissionEnvelope } from "../src/domain/codex-rebuild-permissions.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import { CodexConfigChanges } from "../src/domain/codex-config-changes.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { codexFilesystemOverrides } from "../src/domain/codex-member-permissions.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import type { CodexFilesystemVerifier } from "../src/domain/codex-filesystem-preflight.js";
import * as codexConfig from "../src/domain/codex-network-default.js";
import { ObservationPass } from "../src/domain/process-observation-pass.js";
import { codexNonLoginShellArg } from "../src/domain/native-resume-probe.js";
import type { NodeBinding, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../src/domain/projection-planner.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { seedCodexThreads } from "./helpers/codex-state.js";
import { execFileSync } from "node:child_process";
import { provenCodexResume } from "./helpers/codex-resume-proof.js";
import { codexCommandResumeToken } from "../src/domain/native-process-lineage.js";
import { codexGuidanceSettings, type CodexGuidanceObservation } from "../src/domain/codex-guidance-budget.js";

// Verbatim 250-byte Codex 0.160.0 menu capture, SHA-256
// 45c70fc01c7d33f4652c9d42523f631734c62aac76f449ff0f2c15e99680ac9b.
const currentUpdatePrompt = fs.readFileSync(new URL("./fixtures/codex-update-0.160.0.txt", import.meta.url), "utf8");
const currentTrustPrompt = fs.readFileSync(new URL("./fixtures/codex-trust-0.156.1.txt", import.meta.url), "utf8");
const firstLoginPrompt = fs.readFileSync(new URL("./fixtures/codex-first-login.txt", import.meta.url), "utf8");
const workspaceTrustKey = nodePath.resolve("/tmp/workspace");
const workspaceTrustHeader = `[projects.${JSON.stringify(workspaceTrustKey)}]`;
const workspaceLiteralTrustHeader = `[projects.'${workspaceTrustKey}']`;

function fixtureShell(command: string, env = process.env): string {
  const shell = process.platform === "win32"
    ? nodePath.join(process.env.ProgramFiles ?? "C:/Program Files", "Git", "bin", "bash.exe") : "/bin/sh";
  const clean = { ...env }; delete clean.BASH_ENV; delete clean.ENV;
  return execFileSync(shell, ["-c", command], { env: clean, encoding: "utf8", windowsHide: true });
}

function fixtureShellPath(file: string): string {
  return process.platform === "win32"
    ? fixtureShell('cygpath -u "$OPENRIG_FIXTURE_PATH"', { ...process.env, OPENRIG_FIXTURE_PATH: file }).trim() : file;
}

const CODEX_FLOOR_EFFECT = {
  runtime: "codex",
  axis: "sandbox",
  state: "observed",
  value: "workspace-write",
  reason: "emitted_launch_arguments",
} as const;

function mockTmux(overrides?: Partial<TmuxAdapter>): TmuxAdapter {
  const tmux = {
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => "codex"),
    capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => []),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPanePid: vi.fn(async () => null),
    ...overrides,
  } as unknown as TmuxAdapter;
  return mockShellCommand(tmux);
}

function mockPath(path: string): string {
  const normalized = nodePath.normalize(path);
  return process.platform === "win32" ? normalized.replaceAll("\\", "/") : normalized;
}

function mockFs(files?: Record<string, string>): CodexAdapterFsOps {
  const store: Record<string, string> = Object.fromEntries(Object.entries(files ?? {}).map(([p, value]) => [mockPath(p), value]));
  return {
    readFile: (p: string) => { const key = mockPath(p); if (key in store) return store[key]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[mockPath(p)] = c; },
    exists: (p: string) => mockPath(p) in store,
    mkdirp: () => {},
    listFiles: (dir: string) => {
      const prefix = mockPath(dir).replace(/\/$/, "") + "/";
      return Object.keys(store).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
    },
    _store: store,
  } as CodexAdapterFsOps & { _store: Record<string, string> };
}

/** Model file and directory Git markers through the adapter's filesystem seam. */
function mockProjectFs(files: Record<string, string>, markers: Record<string, "file" | "directory">): CodexAdapterFsOps {
  const ops = mockFs(files);
  markers = Object.fromEntries(Object.entries(markers).map(([p, kind]) => [mockPath(p), kind]));
  const exists = ops.exists;
  ops.exists = (path) => mockPath(path) in markers || exists(path);
  ops.statMode = (path) => {
    const kind = markers[mockPath(path)];
    if (!kind) throw new Error(`Cannot stat ${path}`);
    return kind === "directory" ? fs.constants.S_IFDIR : fs.constants.S_IFREG;
  };
  return ops;
}

function makeBinding(cwd = "/project"): NodeBinding {
  return {
    id: "b1", nodeId: "n1", tmuxSession: "r01-qa", tmuxWindow: null, tmuxPane: null,
    cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd,
  };
}

function makeEntry(overrides?: Partial<ProjectionEntry>): ProjectionEntry {
  return {
    category: "skill", effectiveId: "test-skill", sourceSpec: "base", sourcePath: "/agents/base",
    resourcePath: "skills/test", absolutePath: "/agents/base/skills/test/SKILL.md",
    classification: "safe_projection", ...overrides,
  };
}

function testQueueRoot(sharedDocsRoot = nodePath.join(os.homedir(), ".openrig", "shared-docs")): string {
  return nodePath.join(sharedDocsRoot, "rigs", "test-rig", "state", "dev");
}

function quote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

function expectedFreshLaunchCommand(options: { cwd?: string; model?: string; effort?: string; queueRoot?: string | null } = {}): string {
  const cwd = options.cwd ?? "/project";
  const gitDirArg = ` --add-dir ${quote(nodePath.join(cwd, ".git"))}`;
  const queueDirArg = options.queueRoot === null ? "" : ` --add-dir ${quote(options.queueRoot ?? testQueueRoot())}`;
  const modelArg = options.model ? ` -m ${quote(options.model)}` : "";
  const effortArg = options.effort ? ` -c ${quote(`model_reasoning_effort="${options.effort}"`)}` : "";
  return `codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'allow_login_shell=false' -C ${quote(cwd)}${gitDirArg}${queueDirArg}${modelArg}${effortArg}`;
}

// A resume and a fork add the same git metadata dir as the fresh launch, after the conversation id (`gitCwd` null: none,
// as for a read-only profile).
function gitDirOption(gitCwd: string | null): string {
  return gitCwd === null ? "" : ` --add-dir ${quote(nodePath.join(gitCwd, ".git"))}`;
}

function expectedResumeCommand(token = "sess-456", queueRoot: string | null = testQueueRoot(), model?: string, effort?: string, gitCwd: string | null = "/project", cwd = "/project"): string {
  const queueDirArg = queueRoot === null ? "" : ` --add-dir ${quote(queueRoot)}`;
  const modelArg = model ? ` -m ${quote(model)}` : "";
  const effortArg = effort ? ` -c ${quote(`model_reasoning_effort="${effort}"`)}` : "";
  return `codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'allow_login_shell=false'${modelArg}${effortArg} resume ${quote(token)}${queueDirArg} -C ${quote(cwd)}${gitDirOption(gitCwd)}`;
}

function expectedForkCommand(parentId = "parent-thread-id", options: { model?: string; effort?: string; queueRoot?: string | null; gitCwd?: string | null; cwd?: string } = {}): string {
  const queueDirArg = options.queueRoot === null ? "" : ` --add-dir ${quote(options.queueRoot ?? testQueueRoot())}`;
  const modelArg = options.model ? ` -m ${quote(options.model)}` : "";
  const effortArg = options.effort ? ` -c ${quote(`model_reasoning_effort="${options.effort}"`)}` : "";
  return `codex -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'allow_login_shell=false'${modelArg}${effortArg} fork${queueDirArg} ${quote(parentId)} -C ${quote(options.cwd ?? "/project")}${gitDirOption(options.gitCwd === undefined ? "/project" : options.gitCwd)}`;
}

function expectedProfileFreshLaunchCommand(profile: string, options: { cwd?: string; model?: string; queueRoot?: string | null } = {}): string {
  const cwd = options.cwd ?? "/project";
  const gitDirArg = ` --add-dir ${quote(nodePath.join(cwd, ".git"))}`;
  const queueDirArg = options.queueRoot === null ? "" : ` --add-dir ${quote(options.queueRoot ?? testQueueRoot())}`;
  const modelArg = options.model ? ` -m ${quote(options.model)}` : "";
  return `codex -p ${quote(profile)} '-c' 'check_for_update_on_startup=false' -c 'allow_login_shell=false' -C ${quote(cwd)}${gitDirArg}${queueDirArg}${modelArg}`;
}

function expectedProfileResumeCommand(profile: string, token = "sess-456", queueRoot: string | null = testQueueRoot(), gitCwd: string | null = "/project", cwd = "/project"): string {
  const queueDirArg = queueRoot === null ? "" : ` --add-dir ${quote(queueRoot)}`;
  return `codex -p ${quote(profile)} '-c' 'check_for_update_on_startup=false' -c 'allow_login_shell=false' resume ${quote(token)}${queueDirArg} -C ${quote(cwd)}${gitDirOption(gitCwd)}`;
}

beforeEach(() => {
  // ENV-COUPLING HARDEN (housekeeping, qitem-20260711131501-e43707b0). DRIFT
  // VERDICT for the two launchHarness profile/model tests: ENV-SENSITIVITY,
  // NOT a stale assertion and NOT a product regression. launchHarness
  // CORRECTLY honors OPENRIG_SHARED_DOCS_ROOT for the Codex queue-state
  // writable root — that behavior is proven by the dedicated
  // "uses OPENRIG_SHARED_DOCS_ROOT" test, which stubs it explicitly. But the
  // profile/model launch-command tests assume the unset-fallback that
  // testQueueRoot() encodes (os.homedir()/.openrig/shared-docs). Some run
  // environments (the substrate host, provisioned VMs) export the var, which
  // flapped those two tests pass/fail while byte-identical. Neutralize the
  // ambient value so the default is deterministic; unstubAllEnvs() restores.
  vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function createCodexLogsDb(homeDir: string, pid: number, threadId: string, dbName = "logs_1.sqlite"): void {
  const codexDir = nodePath.join(homeDir, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  seedCodexThreads(homeDir, [threadId]);
  const db = new Database(nodePath.join(codexDir, dbName));
  try {
    db.exec(`
      CREATE TABLE logs (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        ts_nanos INTEGER NOT NULL,
        process_uuid TEXT NOT NULL,
        thread_id TEXT
      );
    `);
    db.prepare(
      "INSERT INTO logs (ts, ts_nanos, process_uuid, thread_id) VALUES (?, ?, ?, ?)"
    ).run(
      1,
      1,
      `pid:${pid}:test-process`,
      threadId
    );
  } finally {
    db.close();
  }
}

describe("Codex runtime adapter", () => {
  it("launches the probed executable despite a different login-shell PATH", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "codex-launch-path-"));
    try {
      const selected = nodePath.join(root, "selected tools");
      const stale = nodePath.join(root, "stale");
      fs.mkdirSync(selected); fs.mkdirSync(stale);
      fs.writeFileSync(nodePath.join(selected, "codex"), "#!/bin/sh\nprintf selected", { mode: 0o755 });
      fs.writeFileSync(nodePath.join(stale, "codex"), "#!/bin/sh\nprintf stale", { mode: 0o755 });
      const tmux = mockTmux();
      const selectedPath = fixtureShellPath(selected) + ":/usr/bin:/bin", stalePath = fixtureShellPath(stale) + ":/usr/bin:/bin";
      // Both PATHs resolve only our inert shell fixture before exercising the
      // POSIX command builder; Windows native launches are covered separately.
      expect(fixtureShell("command -v codex", { ...process.env, PATH: selectedPath }).trim()).toBe(fixtureShellPath(nodePath.join(selected, "codex")));
      expect(fixtureShell("command -v codex", { ...process.env, PATH: stalePath }).trim()).toBe(fixtureShellPath(nodePath.join(stale, "codex")));
      const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), launchPath: selectedPath, sleep: async () => {} });
      await adapter.launchHarness(makeBinding(), { name: "operator@example-rig" });
      const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
      const output = fixtureShell(command, { ...process.env, PATH: stalePath });
      expect(output).toBe("selected");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  // T2: implements all four methods
  it("implements all four methods", () => {
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: mockFs() });
    expect(typeof adapter.listInstalled).toBe("function");
    expect(typeof adapter.project).toBe("function");
    expect(typeof adapter.deliverStartup).toBe("function");
    expect(typeof adapter.checkReady).toBe("function");
    expect(adapter.runtime).toBe("codex");
  });

  // T7: checkReady returns true for responsive session
  it("checkReady returns true for responsive session", async () => {
    const tmux = mockTmux({ hasSession: vi.fn(async () => true) });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs() });
    const result = await adapter.checkReady(makeBinding());
    expect(result.ready).toBe(true);
  });

  it.each(["codex-first-login.txt", "codex-first-login-0.162.1.txt", "codex-first-login-0.171.0.txt"])("checkReady reports %s as a first-login gate instead of waiting for the runtime", async (fixture) => {
    const firstLoginPrompt = fs.readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), "utf8");
    const tmux = mockTmux({ capturePaneContent: vi.fn(async () => firstLoginPrompt) });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: () => [] });
    expect(await adapter.checkReady(makeBinding())).toMatchObject({ ready: false, code: "login_required" });
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it.each(["bash", "node"])("checkReady rechecks a %s wrapper before reporting its first-login gate", async (paneCommand) => {
    for (const fixture of ["codex-first-login-no-daemon.txt", "codex-first-login-no-daemon-80x24.txt", "codex-api-key-login-no-daemon.txt", "codex-first-login-0.162.1.txt", "codex-first-login-0.171.0.txt"]) {
      const paneContent = fs.readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), "utf8");
      const tmux = mockTmux({
        getPaneCommand: vi.fn(async () => paneCommand),
        getPanePid: vi.fn(async () => 900),
        capturePaneContent: vi.fn(async () => paneContent),
      });
      const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: () => [
        { pid: 900, ppid: 1, command: paneCommand === "bash" ? "/bin/bash" : "node launcher", pgid: 900, tpgid: 901, executableName: paneCommand, startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 901, ppid: 900, command: "codex", argv: ["codex"], pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:01 2000" },
      ] });
      expect(await adapter.checkReady(makeBinding()), fixture).toMatchObject({ ready: false, code: "login_required" });
      expect(tmux.capturePaneContent).toHaveBeenCalledTimes(2);
    }
  });

  it("checkReady does not revive a first-login screen left behind in an idle shell", async () => {
    const paneContent = fs.readFileSync(new URL("./fixtures/codex-api-key-login-no-daemon.txt", import.meta.url), "utf8");
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "bash"),
      getPanePid: vi.fn(async () => 900),
      capturePaneContent: vi.fn(async () => paneContent),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: () => [
      { pid: 900, ppid: 1, command: "/bin/bash", pgid: 900, tpgid: 900, executableName: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
    ] });
    expect(await adapter.checkReady(makeBinding())).toMatchObject({ ready: false, code: "returned_to_shell" });
  });

  it("checkReady called for several seats in one observation pass reads the process table fewer times than seat by seat (#161)", async () => {
    const paneContent = fs.readFileSync(new URL("./fixtures/codex-api-key-login-no-daemon.txt", import.meta.url), "utf8");
    const startedAt = "Sat Jan  1 12:00:00 2000";
    // Seats 1 and 3 sit in an idle shell; seat 2 has a command in the foreground between the idle-shell samples.
    const run = async (shared: boolean) => {
      let listings = 0;
      const listProcesses = vi.fn(() => {
        listings++;
        return [
          { pid: 900, ppid: 1, command: "/bin/bash", pgid: 900, tpgid: 900, executableName: "bash", startedAt },
          { pid: 910, ppid: 1, command: "/bin/bash", pgid: 910, tpgid: listings % 2 === 0 ? 911 : 910, executableName: "bash", startedAt },
          { pid: 920, ppid: 1, command: "/bin/bash", pgid: 920, tpgid: 920, executableName: "bash", startedAt },
        ];
      });
      const pass = new ObservationPass();
      const results = [];
      for (const pid of [900, 910, 920]) {
        const tmux = mockTmux({ getPaneCommand: vi.fn(async () => "bash"), getPanePid: vi.fn(async () => pid),
          capturePaneContent: vi.fn(async () => paneContent) });
        const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses });
        results.push(await adapter.checkReady(makeBinding(), shared ? { observationPass: pass } : undefined));
      }
      return { results, listings };
    };
    const alone = await run(false);
    const together = await run(true);
    expect(together.results).toEqual(alone.results);
    expect(together.results.map((r) => ("code" in r ? r.code : "ready"))).toEqual(["returned_to_shell", "awaiting_runtime", "returned_to_shell"]);
    expect(alone.listings).toBe(9);
    expect(together.listings).toBe(6);
  });

  it("checkReady accepts a non-gpt warning footer only with a verified Codex process", async () => {
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "zsh"),
      getPanePid: vi.fn(async () => 900),
      capturePaneContent: vi.fn(async () => [
        "› ",
        "  Ready · Context 13% used · anthropic/claude-3.5-sonnet         ⚠ 2 warnings · f2 to view",
      ].join("\n")),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "/bin/zsh", pgid: 900, tpgid: 901, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 901, ppid: 900, command: "codex --model anthropic/claude-3.5-sonnet", argv: ["codex", "--model", "anthropic/claude-3.5-sonnet"], pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:01 2000" },
      ],
    });

    expect(await adapter.checkReady(makeBinding())).toEqual({ ready: true });
  });

  it("does not promote a stale shell capture after a verified Codex process appears", async () => {
    let captures = 0;
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "zsh"),
      getPanePid: vi.fn(async () => 900),
      capturePaneContent: vi.fn(async () => {
        captures++;
        return captures === 1
          ? "› \n  Ready · Context 13% used · anthropic/claude-3.5-sonnet         ⚠ 2 warnings · f2 to view"
          : "  project2 · main\n› codex resume 019a136b-0000-7000-8000-000000000001";
      }),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "/bin/zsh", pgid: 900, tpgid: 901, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 901, ppid: 900, command: "codex --model anthropic/claude-3.5-sonnet", argv: ["codex", "--model", "anthropic/claude-3.5-sonnet"], pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:01 2000" },
      ],
    });

    expect(await adapter.checkReady(makeBinding())).toMatchObject({ ready: false });
    expect(captures).toBe(2);
  });

  it("checkReady returns false when the pane has fallen back to a shell prompt", async () => {
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "zsh"),
      getPanePid: vi.fn(async () => 900),
      capturePaneContent: vi.fn(async () => "user@example.test rigged %"),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "/bin/zsh", pgid: 900, tpgid: 900, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    });

    const result = await adapter.checkReady(makeBinding());

    expect(result).toEqual({
      ready: false,
      reason: "The probe pane returned to a shell instead of staying inside the runtime.",
      code: "returned_to_shell",
    });
  });

  it("checkReady returns awaiting_runtime when paneCommand is a shell that is not a proven idle shell", async () => {
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "bash"),
      getPanePid: vi.fn(async () => 900),
      capturePaneContent: vi.fn(async () => "booting wrapper..."),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "/bin/bash", pgid: 900, tpgid: 901, executableName: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 901, ppid: 900, command: "codex", argv: ["codex"], pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
    });

    const result = await adapter.checkReady(makeBinding());

    expect(result).toEqual({
      ready: false,
      reason: "The pane shows a shell that is not a proven idle shell; a launch script may still be starting Codex.",
      code: "awaiting_runtime",
    });
  });

  it("checkReady returns false when Codex is blocked on the workspace trust prompt", async () => {
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "codex"),
      capturePaneContent: vi.fn(async () => [
        "> You are in /some/workspace",
        "",
        "  Do you trust the contents of this directory? Working with untrusted contents",
        "  comes with higher risk of prompt injection.",
        "",
        "› 1. Yes, continue",
        "  2. No, quit",
        "",
        "  Press enter to continue",
      ].join("\n")),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs() });

    const result = await adapter.checkReady(makeBinding());

    expect(result).toEqual({
      ready: false,
      reason: "Codex is waiting for workspace trust approval before the session can become interactive.",
      code: "trust_gate",
    });
  });

  it("checkReady returns false when Codex is blocked on a numbered model-selection prompt", async () => {
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "codex-aarch64-a"),
      capturePaneContent: vi.fn(async () => [
        "╭───────────────────────────────────────╮",
        "│ >_ OpenAI Codex (v0.124.0)            │",
        "╰───────────────────────────────────────╯",
        "",
        "› 1. Switch to gpt-5.1-codex-mini Optimized for codex. Cheaper,",
        "  2. Switch to gpt-5.4-codex Stronger for complex tasks.",
        "  3. Keep current model",
        "",
        "  gpt-5.4 default · ~/code/openrig",
      ].join("\n")),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs() });

    const result = await adapter.checkReady(makeBinding());

    expect(result).toEqual({
      ready: false,
      reason: "Codex is waiting for model selection before the session can become interactive.",
      code: "model_selection_gate",
    });
  });

  it("checkReady returns true when Codex is interactive even if an update banner remains in scrollback", async () => {
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "codex"),
      capturePaneContent: vi.fn(async () => [
        "✨ Update available! 0.120.0 -> 0.121.0",
        "Run npm install -g @openai/codex to update.",
        "",
        "╭───────────────────────────────────────╮",
        "│ >_ OpenAI Codex (v0.120.0)            │",
        "│                                       │",
        "│ model:     gpt-5.4   /model to change │",
        "│ directory: ~/code/openrig             │",
        "╰───────────────────────────────────────╯",
        "",
        "› Improve documentation in @filename",
        "",
        "  gpt-5.4 default · ~/code/openrig",
      ].join("\n")),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs() });

    const result = await adapter.checkReady(makeBinding());

    expect(result).toEqual({ ready: true });
  });

  it("checkReady returns true when a resumed Codex pane is foregrounded through node and only the live prompt footer remains in recent scrollback", async () => {
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "node"),
      capturePaneContent: vi.fn(async () => [
        "› Without using tools or reading files, reply in exactly one line: CONFIRM",
        "  CODEX2_B_20260418T1431 crimson-delta-pulse. Remember both exact lines for",
        "  later continuity verification.",
        "",
        "",
        "• CONFIRM CODEX2_B_20260418T1431 crimson-delta-pulse",
        "",
        "",
        "› Use /skills to list available skills",
        "",
        "  gpt-5.4 default · ~/code/openrig",
        "",
        "",
      ].join("\n")),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs() });

    const result = await adapter.checkReady(makeBinding());

    expect(result).toEqual({ ready: true });
  });

  // T8: listInstalled reports projected resources
  it("listInstalled reports projected resources in .agents/", async () => {
    const fs = mockFs({
      "/project/.agents/skills": "", // directory marker
      "/project/.agents/skills/deep-review/SKILL.md": "content",
    });
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fs });
    const result = await adapter.listInstalled(makeBinding());
    expect(result.length).toBeGreaterThan(0);
    expect(result[0]!.category).toBe("skill");
  });

  // T10: deliverStartup does NOT execute startup actions
  it("deliverStartup only handles files, no action execution", async () => {
    // Verify that the interface only accepts ResolvedStartupFile[], not StartupAction[]
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs({ "/rig/file.md": "content" }), sleep: async () => {} });
    const file: ResolvedStartupFile = {
      path: "file.md", absolutePath: "/rig/file.md", ownerRoot: "/rig",
      deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"],
    };
    const result = await adapter.deliverStartup([file], makeBinding());
    expect(result.delivered).toBe(1);
    // No action-related methods called — only file delivery
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it("replaces legacy using-openrig managed block when delivering openrig-start guidance", async () => {
    const fs = mockFs({
      "/rig/openrig-start.md": "# OpenRig Start\n\nNew guidance",
      "/project/AGENTS.md": [
        "<!-- BEGIN OpenRig MANAGED BLOCK: using-openrig.md -->",
        "# Using OpenRig",
        "Old guidance",
        "<!-- END OpenRig MANAGED BLOCK: using-openrig.md -->",
      ].join("\n"),
    });
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fs });
    const file: ResolvedStartupFile = {
      path: "openrig-start.md",
      absolutePath: "/rig/openrig-start.md",
      ownerRoot: "/rig",
      deliveryHint: "guidance_merge",
      required: true,
      appliesOn: ["fresh_start", "restore"],
    };

    await adapter.deliverStartup([file], makeBinding());

    const store = (fs as unknown as { _store: Record<string, string> })._store;
    const content = store["/project/AGENTS.md"]!;
    expect(content).toContain("BEGIN OpenRig MANAGED BLOCK: openrig-start.md");
    expect(content).not.toContain("BEGIN OpenRig MANAGED BLOCK: using-openrig.md");
    expect(content).toContain("New guidance");
  });

  // T11: structured failure on delivery error
  it("returns structured failure when delivery fails", async () => {
    const fs = mockFs({}); // empty — file not found
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fs });
    const file: ResolvedStartupFile = {
      path: "missing.md", absolutePath: "/rig/missing.md", ownerRoot: "/rig",
      deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"],
    };
    const result = await adapter.deliverStartup([file], makeBinding());
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.path).toBe("missing.md");
    expect(result.failed[0]!.error).toContain("Not found");
  });

  it("submits send_text startup files after pasting", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs({ "/rig/startup/init.sh": "echo hello" }),
      sleep: async () => {},
    });
    const file: ResolvedStartupFile = {
      path: "startup/init.sh", absolutePath: "/rig/startup/init.sh", ownerRoot: "/rig",
      deliveryHint: "auto", required: true, appliesOn: ["fresh_start", "restore"],
    };

    await adapter.deliverStartup([file], makeBinding());

    expect(tmux.sendText).toHaveBeenCalledWith("r01-qa", "echo hello");
    expect(tmux.sendKeys).toHaveBeenCalledWith("r01-qa", ["Enter"]);
  });

  // OPR.0.3.3.16 - a >100KB send_text startup pack must still travel through the
  // sendText -> sleep -> sendKeys(["Enter"]) sequence unchanged. The large-payload
  // buffer mechanics live in TmuxAdapter; the adapter hands the full content to
  // sendText and fires the single trailing submit.
  it("delivers a large (>100KB) send_text startup file via sendText then submits with Enter", async () => {
    const tmux = mockTmux();
    const big = "L".repeat(120 * 1024);
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs({ "/rig/startup/big-pack.md": big }),
      sleep: async () => {},
    });
    const file: ResolvedStartupFile = {
      path: "startup/big-pack.md", absolutePath: "/rig/startup/big-pack.md", ownerRoot: "/rig",
      deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"],
    };

    const result = await adapter.deliverStartup([file], makeBinding());

    expect(result.delivered).toBe(1);
    expect(result.failed).toEqual([]);
    // The full payload is handed to sendText (TmuxAdapter routes it to the buffer path).
    expect(tmux.sendText).toHaveBeenCalledWith("r01-qa", big);
    // Single trailing submit preserved.
    expect(tmux.sendKeys).toHaveBeenCalledWith("r01-qa", ["Enter"]);
  });

  // T12: replay on restore is safe for already-projected content
  it("replay on restore is safe for already-projected content", async () => {
    const fs = mockFs({
      "/rig/guide.md": "# Guidance",
      "/project/AGENTS.md": "<!-- BEGIN OpenRig MANAGED BLOCK: guide.md -->\n# Guidance\n<!-- END OpenRig MANAGED BLOCK: guide.md -->",
    });
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fs });
    const file: ResolvedStartupFile = {
      path: "guide.md", absolutePath: "/rig/guide.md", ownerRoot: "/rig",
      deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"],
    };

    // Deliver twice — should replace managed block, not duplicate
    await adapter.deliverStartup([file], makeBinding());
    await adapter.deliverStartup([file], makeBinding());

    const store = (fs as unknown as { _store: Record<string, string> })._store;
    const content = store["/project/AGENTS.md"]!;
    const blockCount = (content.match(/BEGIN OpenRig MANAGED BLOCK/g) ?? []).length;
    expect(blockCount).toBe(1); // exactly one block, not two
  });

  // NS-T04: launchHarness tests
  it("launchHarness sends correct fresh launch command", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedFreshLaunchCommand());
  });

  it("launch.codex_login_shell on keeps Codex's own login shells: the fresh launch has no non-login flag", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: () => [], sleep: async () => {}, codexLoginShell: () => true });
    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });
    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedFreshLaunchCommand().replace(" -c 'allow_login_shell=false'", ""));
  });

  it("launchHarness passes the requested Codex model on fresh launch", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
    });
    const binding = { ...makeBinding(), model: "gpt-5.5" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedFreshLaunchCommand({ model: "gpt-5.5" }));
  });

  it("launchHarness uses the requested Codex config profile without overriding sandbox or approval policy", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
      // Housekeeping B1 fixback: inject a controlled preflight so no real
      // `codex -p fleet mcp list` subprocess runs. Assertions below unchanged —
      // they were always about launch-command shape, now tested hermetically.
      verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
    });
    const binding = { ...makeBinding(), codexConfigProfile: "fleet" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedProfileFreshLaunchCommand("fleet"));
  });

  it.each(["fresh", "resume", "fork"] as const)("prepares a named profile's generated pod state before %s dispatch", async kind => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "codex-profile-state-"));
    try {
      const home = nodePath.join(root, "home"), cwd = nodePath.join(root, "project");
      const shared = nodePath.join(root, "shared-docs"), state = nodePath.join(shared, "rigs/test-rig/state/dev");
      const workspace = nodePath.join(root, "workspace");
      fs.mkdirSync(home); fs.mkdirSync(cwd);
      fs.writeFileSync(nodePath.join(home, "fleet.config.toml"), 'sandbox_mode = "workspace-write"\n');
      vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", shared);
      const prepareTeamWorkspace = vi.fn(() => [workspace]);
      const tmux = mockTmux();
      let stateReadyAtDispatch = false;
      vi.mocked(tmux.sendText).mockImplementation(async () => {
        stateReadyAtDispatch = fs.existsSync(state);
        return { ok: true };
      });
      const adapter = new CodexRuntimeAdapter({ tmux, codexHome: home, sleep: async () => {},
        listProcesses: () => [], resolveGitAddDirs: async () => [], prepareTeamWorkspace,
        verifyProfilePreflight: async profile => ({ ok: true, profile }),
        fsOps: { readFile: p => fs.readFileSync(p, "utf8"), writeFile: (p, text) => fs.writeFileSync(p, text),
          exists: fs.existsSync, mkdirp: p => fs.mkdirSync(p, { recursive: true }), homedir: home },
      });
      const opts = { name: "dev-qa@test-rig", ...(kind === "resume" ? { resumeToken: "previous-thread" } : {}),
        ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-thread", pendingIdAllowed: true } } : {}) };
      await adapter.launchHarness({ ...makeBinding(cwd), codexConfigProfile: "fleet", teamPermissionDefault: true }, opts);
      expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).toContain(`--add-dir ${quote(state)}`);
      expect(stateReadyAtDispatch).toBe(true);
      expect(fs.existsSync(workspace)).toBe(false);
      expect(prepareTeamWorkspace).not.toHaveBeenCalled();
      fs.writeFileSync(nodePath.join(state, "proof.md"), "owned pod state");
      expect(fs.readFileSync(nodePath.join(state, "proof.md"), "utf8")).toBe("owned pod state");
    } finally { fs.rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs(); }
  });

  it("omits the generated pod state when its preparation fails", async () => {
    const tmux = mockTmux(), fsOps = mockFs();
    const state = testQueueRoot("/fixture/shared");
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", "/fixture/shared");
    fsOps.mkdirp = p => { if (p === state) throw new Error("fixture state unavailable"); };
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const adapter = new CodexRuntimeAdapter({ tmux, fsOps, sleep: async () => {},
        resolveGitAddDirs: async () => [], verifyProfilePreflight: async profile => ({ ok: true, profile }) });
      const result = await adapter.launchHarness({ ...makeBinding(), codexConfigProfile: "fleet" }, { name: "dev-qa@test-rig" });
      expect(result.ok).toBe(true);
      expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).not.toContain(state);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("fixture state unavailable"));
    } finally { warning.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("omits generated writable roots for a read-only profile on fresh, resume and fork launches", async () => {
    const codexHome = "/private/codex";
    const fsOps = mockFs({ [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\napproval_policy = "never"\n' });
    const resolveGitAddDirs = vi.fn(async () => ["/project/.git"]);
    const prepareSeatFolder = vi.fn(() => "/topology/rigs/test-rig/seats/dev-qa");
    const options = [
      { name: "dev-qa@test-rig" },
      { name: "dev-qa@test-rig", resumeToken: "sess-456" },
      { name: "dev-qa@test-rig", forkSource: { kind: "native_id" as const, value: "parent-thread-id" } },
    ];
    for (const opts of options) {
      const proof = provenCodexResume("sess-456");
      const tmux = mockTmux({ getPanePid: proof.getPanePid });
      const adapter = new CodexRuntimeAdapter({
        tmux, fsOps, codexHome, resolveGitAddDirs, prepareSeatFolder,
        listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence,
        sleep: async () => {},
        verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
      });
      const binding = { ...makeBinding(), codexConfigProfile: "locked", model: "gpt-5.5", effort: "high" };

      await adapter.launchHarness(binding, opts);

      const command = vi.mocked(tmux.sendText).mock.calls[0]?.[1];
      expect(command).toContain("-p 'locked'");
      expect(command).toContain("-m 'gpt-5.5'");
      expect(command).toContain("model_reasoning_effort=\"high\"");
      expect(command).not.toContain("--add-dir");
      expect(command).not.toContain("workspace-write");
      expect(command).not.toContain("danger-full-access");
    }
    expect(resolveGitAddDirs).not.toHaveBeenCalled();
    expect(prepareSeatFolder).not.toHaveBeenCalled();
  });

  it.each(['sandbox_mode = "workspace-write"\n', 'sandbox_mode = [\n'])(
    "ignores above-root config %s on fresh, resume and fork launches", async aboveRootConfig => {
      const codexHome = "/private/codex";
      const fsOps = mockProjectFs({
        [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
        "/workspace/.codex/config.toml": aboveRootConfig,
      }, { "/workspace/repo/.git": "file" });
      const resolveGitAddDirs = vi.fn(async () => ["/outside/repo-metadata"]);
      for (const opts of [
        { name: "dev-qa@test-rig" },
        { name: "dev-qa@test-rig", resumeToken: "sess-456" },
        { name: "dev-qa@test-rig", forkSource: { kind: "native_id" as const, value: "parent-thread-id", pendingIdAllowed: true } },
      ]) {
        const proof = provenCodexResume("sess-456");
        const tmux = mockTmux({ getPanePid: proof.getPanePid });
        const adapter = new CodexRuntimeAdapter({
          tmux, fsOps, codexHome, resolveGitAddDirs,
          listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence,
          sleep: async () => {}, verifyProfilePreflight: async profile => ({ ok: true, profile }),
        });
        expect(await adapter.launchHarness({ ...makeBinding("/workspace/repo/src"), codexConfigProfile: "locked" }, opts)).toMatchObject({ ok: true });
        expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).not.toContain("--add-dir");
      }
      expect(resolveGitAddDirs).not.toHaveBeenCalled();
    },
  );

  it("accepts a .git directory with HEAD as the root and skips an incomplete nearer .git directory", async () => {
    const codexHome = "/private/codex";
    const fsOps = mockProjectFs({
      [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
      "/workspace/.codex/config.toml": 'sandbox_mode = "workspace-write"\n',
      "/workspace/repo/.git/HEAD": "ref: refs/heads/main\n",
      "/workspace/repo/.codex/config.toml": 'sandbox_mode = "workspace-write"\n',
    }, { "/workspace/repo/.git": "directory", "/workspace/repo/src/.git": "directory" });
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux, fsOps, codexHome, resolveGitAddDirs: async () => ["/outside/repo-metadata"],
      listProcesses: () => [], sleep: async () => {}, verifyProfilePreflight: async profile => ({ ok: true, profile }),
    });
    expect(await adapter.launchHarness({ ...makeBinding("/workspace/repo/src"), codexConfigProfile: "locked" }, { name: "dev-qa@test-rig" })).toMatchObject({ ok: true });
    const command = vi.mocked(tmux.sendText).mock.calls[0]?.[1];
    expect(command).toContain("--add-dir '/outside/repo-metadata'");
    expect(command).toContain(`--add-dir '${testQueueRoot()}'`);
  });

  it("keeps roots when permission-only marker mode cannot prove an incomplete .git is a file", async () => {
    const codexHome = "/private/codex";
    const fsOps = mockProjectFs({
      [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
      "/workspace/repo/.codex/config.toml": 'sandbox_mode = "workspace-write"\n',
    }, { "/workspace/repo/.git": "file", "/workspace/repo/src/.git": "directory" });
    const statMode = fsOps.statMode!;
    fsOps.statMode = path => path === "/workspace/repo/src/.git" ? 0o755 : statMode(path);
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux, fsOps, codexHome, resolveGitAddDirs: async () => ["/outside/repo-metadata"],
      listProcesses: () => [], sleep: async () => {}, verifyProfilePreflight: async profile => ({ ok: true, profile }),
    });
    expect(await adapter.launchHarness({ ...makeBinding("/workspace/repo/src"), codexConfigProfile: "locked" }, { name: "dev-qa@test-rig" })).toMatchObject({ ok: true });
    expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).toContain("--add-dir '/outside/repo-metadata'");
  });

  it("retains roots when custom project markers or marker metadata make discovery uncertain", async () => {
    const codexHome = "/private/codex";
    for (const fsOps of [
      mockProjectFs({ [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
        [`${codexHome}/config.toml`]: 'project_root_markers = [".repo"]\n' }, { "/workspace/repo/.git": "file" }),
      mockFs({ [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n', "/workspace/repo/.git": "gitdir: elsewhere" }),
    ]) {
      const tmux = mockTmux();
      const adapter = new CodexRuntimeAdapter({
        tmux, fsOps, codexHome, resolveGitAddDirs: async () => ["/outside/repo-metadata"],
        listProcesses: () => [], sleep: async () => {}, verifyProfilePreflight: async profile => ({ ok: true, profile }),
      });
      expect(await adapter.launchHarness({ ...makeBinding("/workspace/repo/src"), codexConfigProfile: "locked" }, { name: "dev-qa@test-rig" })).toMatchObject({ ok: true });
      expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).toContain("--add-dir '/outside/repo-metadata'");
    }
  });

  it.each([
    ["default system", "/etc/codex", "/etc/codex/config.toml"],
    ["custom system directory", "/private/system-codex", "/private/system-codex/config.toml"],
    ["legacy managed", "/etc/codex", "/etc/codex/managed_config.toml"],
  ])("keeps roots for %s project markers loaded before discovery", async (_label, codexSystemConfigDir, layerPath) => {
    const codexHome = "/private/codex";
    const fsOps = mockProjectFs({
      [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
      [layerPath]: 'project_root_markers = [".repo"]\n',
      "/workspace/.codex/config.toml": 'sandbox_mode = "workspace-write"\n',
    }, { "/workspace/repo/.git": "file", "/workspace/.repo": "file" });
    const writeFile = vi.spyOn(fsOps, "writeFile");
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux, fsOps, codexHome, codexSystemConfigDir, resolveGitAddDirs: async () => ["/outside/repo-metadata"],
      listProcesses: () => [], sleep: async () => {}, verifyProfilePreflight: async profile => ({ ok: true, profile }),
    });
    expect(await adapter.launchHarness({ ...makeBinding("/workspace/repo/src"), codexConfigProfile: "locked" }, { name: "dev-qa@test-rig" })).toMatchObject({ ok: true });
    expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).toContain("--add-dir '/outside/repo-metadata'");
    expect(writeFile).not.toHaveBeenCalledWith(layerPath, expect.anything());
  });

  it.each([
    ["named permissions", 'default_permissions = ":workspace"\n'],
    ["malformed markers", "project_root_markers = [\n"],
    ["unreadable config", "present but unreadable"],
  ])("keeps roots for %s in a fixed system layer", async (label, systemConfig) => {
    const codexHome = "/private/codex";
    const tmux = mockTmux();
    const fsOps = mockProjectFs({
      [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
      "/etc/codex/config.toml": systemConfig,
    }, { "/workspace/repo/.git": "file" });
    if (label === "unreadable config") {
      const readFile = fsOps.readFile;
      fsOps.readFile = path => {
        if (path === "/etc/codex/config.toml") throw new Error("injected read failure");
        return readFile(path);
      };
    }
    const adapter = new CodexRuntimeAdapter({
      tmux, codexHome, fsOps,
      resolveGitAddDirs: async () => ["/outside/repo-metadata"],
      listProcesses: () => [], sleep: async () => {}, verifyProfilePreflight: async profile => ({ ok: true, profile }),
    });
    expect(await adapter.launchHarness({ ...makeBinding("/workspace/repo/src"), codexConfigProfile: "locked" }, { name: "dev-qa@test-rig" })).toMatchObject({ ok: true });
    expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).toContain("--add-dir '/outside/repo-metadata'");
  });

  it("keeps generated roots when a project layer makes a read-only profile writable", async () => {
    const codexHome = "/private/codex";
    const projectPath = "/project/.codex/config.toml";
    const projectContent = 'sandbox_mode = "workspace-write"\n';
    const fsOps = mockProjectFs({
      [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
      [projectPath]: projectContent,
    }, { "/project/.git": "file" });
    const writeFile = vi.spyOn(fsOps, "writeFile");
    const options = [
      { name: "dev-qa@test-rig" },
      { name: "dev-qa@test-rig", resumeToken: "sess-456" },
      { name: "dev-qa@test-rig", forkSource: { kind: "native_id" as const, value: "parent-thread-id", pendingIdAllowed: true } },
    ];
    for (const opts of options) {
      const proof = provenCodexResume("sess-456");
      const tmux = mockTmux({ getPanePid: proof.getPanePid });
      const adapter = new CodexRuntimeAdapter({
        tmux, fsOps, codexHome, resolveGitAddDirs: async () => ["/project/.git"],
        listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence,
        sleep: async () => {}, verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
      });

      const result = await adapter.launchHarness({ ...makeBinding("/project/src"), codexConfigProfile: "locked" }, opts);

      expect(result, JSON.stringify(opts)).toMatchObject({ ok: true });
      const command = vi.mocked(tmux.sendText).mock.calls[0]?.[1];
      expect(command).toContain("-p 'locked'");
      expect(command).toContain("--add-dir '/project/.git'");
      expect(command).toContain(`--add-dir '${testQueueRoot()}'`);
    }
    expect(fsOps.readFile(projectPath)).toBe(projectContent);
    expect(writeFile).not.toHaveBeenCalledWith(projectPath, expect.anything());
  });

  it("keeps generated roots when a project config layer cannot be parsed", async () => {
    const codexHome = "/private/codex";
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux, codexHome, fsOps: mockFs({
        [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
        "/project/.codex/config.toml": "sandbox_mode = [\n",
      }),
      resolveGitAddDirs: async () => ["/project/.git"],
      listProcesses: () => [], sleep: async () => {},
      verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
    });

    const result = await adapter.launchHarness({ ...makeBinding(), codexConfigProfile: "locked" }, { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    const command = vi.mocked(tmux.sendText).mock.calls[0]?.[1];
    expect(command).toContain("--add-dir '/project/.git'");
    expect(command).toContain(`--add-dir '${testQueueRoot()}'`);
  });

  it("does not treat the lower-priority user config as a project override", async () => {
    const codexHome = "/home/test/.codex";
    const resolveGitAddDirs = vi.fn(async () => ["/home/test/project/.git"]);
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux, codexHome, fsOps: mockFs({
        [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
        [`${codexHome}/config.toml`]: 'sandbox_mode = "workspace-write"\n',
      }),
      resolveGitAddDirs, listProcesses: () => [], sleep: async () => {},
      verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
    });

    const result = await adapter.launchHarness({ ...makeBinding("/home/test/project"), codexConfigProfile: "locked" }, { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    expect(vi.mocked(tmux.sendText).mock.calls[0]?.[1]).not.toContain("--add-dir");
    expect(resolveGitAddDirs).not.toHaveBeenCalled();
  });

  it("keeps generated roots when named permissions or unreadable user config leave the sandbox uncertain", async () => {
    const codexHome = "/home/test/.codex";
    for (const files of [
      { [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\ndefault_permissions = ":workspace"\n' },
      { [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
        [`${codexHome}/config.toml`]: 'default_permissions = ":workspace"\n' },
      { [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
        [`${codexHome}/config.toml`]: 'default_permissions = [\n' },
    ]) {
      const tmux = mockTmux();
      const adapter = new CodexRuntimeAdapter({
        tmux, codexHome, fsOps: mockFs(files),
        resolveGitAddDirs: async () => ["/home/test/project/.git"],
        listProcesses: () => [], sleep: async () => {},
        verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
      });

      const result = await adapter.launchHarness({ ...makeBinding("/home/test/project"), codexConfigProfile: "locked" }, { name: "dev-qa@test-rig" });

      expect(result.ok).toBe(true);
      const command = vi.mocked(tmux.sendText).mock.calls[0]?.[1];
      expect(command).toContain("--add-dir '/home/test/project/.git'");
      expect(command).toContain(`--add-dir '${testQueueRoot()}'`);
    }
  });

  it("keeps generated roots when an untrusted read-only child can leave a writable parent active", async () => {
    const codexHome = "/private/codex";
    const userPath = `${codexHome}/config.toml`;
    const userContent = '[projects."/project"]\ntrust_level = "trusted"\n[projects."/project/src"]\ntrust_level = "untrusted"\n';
    const fsOps = mockProjectFs({
      [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
      [userPath]: userContent,
      "/project/.codex/config.toml": 'sandbox_mode = "workspace-write"\n',
      "/project/src/.codex/config.toml": 'sandbox_mode = "read-only"\n',
    }, { "/project/.git": "file" });
    const writeFile = vi.spyOn(fsOps, "writeFile");
    const resolveGitAddDirs = vi.fn(async () => ["/outside/repo-metadata"]);
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux, codexHome, fsOps,
      resolveGitAddDirs, listProcesses: () => [], sleep: async () => {},
      verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
    });

    const result = await adapter.launchHarness({ ...makeBinding("/project/src"), codexConfigProfile: "locked" }, { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    const command = vi.mocked(tmux.sendText).mock.calls[0]?.[1];
    expect(command).toContain("--add-dir '/outside/repo-metadata'");
    expect(command).toContain(`--add-dir '${testQueueRoot()}'`);
    expect(resolveGitAddDirs).toHaveBeenCalled();
    expect(fsOps.readFile(userPath)).toBe(userContent);
    expect(writeFile).not.toHaveBeenCalledWith(userPath, expect.anything());
  });

  it("keeps generated writable roots for writable, absent and unreadable profiles, and an overriding posture", async () => {
    const codexHome = "/private/codex";
    const files = mockFs({
      [`${codexHome}/writable.config.toml`]: 'sandbox_mode = "workspace-write"\n',
      [`${codexHome}/malformed.config.toml`]: 'sandbox_mode = [\n',
      [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n',
    });
    for (const [profile, launchPosture] of [
      ["writable", undefined], ["missing", undefined], ["malformed", undefined], ["locked", "full_bypass"],
    ] as const) {
      const tmux = mockTmux();
      const adapter = new CodexRuntimeAdapter({
        tmux, fsOps: files, codexHome,
        resolveGitAddDirs: async () => ["/project/.git"],
        listProcesses: () => [], sleep: async () => {},
        verifyProfilePreflight: async (selected) => ({ ok: true, profile: selected }),
      });
      const binding = { ...makeBinding(), codexConfigProfile: profile, launchPosture };

      await adapter.launchHarness(binding, { name: "dev-qa@test-rig" });

      const command = vi.mocked(tmux.sendText).mock.calls[0]?.[1];
      expect(command).toContain(`--add-dir '/project/.git'`);
      expect(command).toContain(`--add-dir '${testQueueRoot()}'`);
      if (launchPosture) expect(command).toContain("-s danger-full-access -a never");
      else expect(command).toContain(`-p '${profile}'`);
    }
  });

  it("preserves a running launch's carried add-dirs without reading its now read-only profile", async () => {
    const codexHome = "/private/codex";
    const profilePath = `${codexHome}/locked.config.toml`;
    const fsOps = mockFs({ [profilePath]: 'sandbox_mode = "read-only"\n' });
    const readFile = vi.spyOn(fsOps, "readFile");
    const verifyProfilePreflight = vi.fn(async (profile: string) => ({ ok: true, profile }));
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps, codexHome, verifyProfilePreflight });
    const binding = { ...makeBinding(), codexConfigProfile: "locked" };

    const result = await adapter.buildResumeCommand(binding, {
      name: "dev-qa@test-rig", resumeToken: "sess-456",
      running: { addDirs: ["/carried/git", "/carried/queue"], daemonOptOut: true, networkOverride: false, nonLoginShell: false },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.core).toContain("--add-dir '/carried/git'");
    expect(result.core).toContain("--add-dir '/carried/queue'");
    expect(result.core).not.toContain(testQueueRoot());
    // The add-dirs don't consult the profile (profileRemainsReadOnly would read it): its one read is the check for the
    // person's conversation plugin, which reads every config file Codex loads for the seat.
    expect(readFile.mock.calls.filter(([path]) => path === profilePath)).toHaveLength(1);
    expect(verifyProfilePreflight).not.toHaveBeenCalled();
  });

  it("a relaunch from a running Codex adds the non-login shell flag only when that Codex ran with it", async () => {
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: mockFs() });
    const running = { addDirs: [], daemonOptOut: false, networkOverride: false };
    const kept = await adapter.buildResumeCommand(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456", running: { ...running, nonLoginShell: true } });
    const unchanged = await adapter.buildResumeCommand(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456", running: { ...running, nonLoginShell: false } });
    expect(kept.ok && kept.core).toContain("-c 'allow_login_shell=false' resume 'sess-456'");
    expect(unchanged.ok && unchanged.core).not.toContain("allow_login_shell");
  });

  it("launchHarness passes the disposable proof Codex model on fresh launch", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
    });
    const binding = { ...makeBinding(), model: "gpt-5.1-codex-mini" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith(
      "r01-qa",
      expectedFreshLaunchCommand({ model: "gpt-5.1-codex-mini" })
    );
  });

  it("launchHarness uses OPENRIG_SHARED_DOCS_ROOT for the Codex queue state writable root", async () => {
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", "/custom/shared-docs");
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith(
      "r01-qa",
      expectedFreshLaunchCommand({ queueRoot: testQueueRoot("/custom/shared-docs") })
    );
  });

  it("launchHarness does not guess a queue state writable root for non-canonical session names", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "devqa@test-rig" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedFreshLaunchCommand({ queueRoot: null }));
  });

  it.each([
    ["legacy", false], ["current", false], ["legacy", true], ["current", true],
  ] as const)("launchHarness skips the %s Codex update prompt exactly once (persistent=%s)", async (layout, persistent) => {
    const initialShell = [
      expectedFreshLaunchCommand(),
      "admin@host project %",
    ].join("\n");
    const updatePrompt = layout === "current" ? currentUpdatePrompt : [
      "✨ Update available! 0.120.0 -> 0.121.0",
      "Release notes: https://github.com/openai/codex/releases/latest",
      "› 1. Update now (runs `npm install -g @openai/codex`)",
      "  2. Skip",
      "  3. Skip until next version",
      "Press enter to continue",
    ].join("\n");
    const tmux = mockTmux({
      getPaneCommand: vi.fn()
        .mockResolvedValueOnce("zsh")
        .mockResolvedValue("codex"),
      capturePaneScreen: vi.fn()
        .mockResolvedValueOnce(initialShell)
        .mockResolvedValueOnce(updatePrompt)
        .mockResolvedValueOnce(updatePrompt)
        .mockResolvedValue(persistent ? updatePrompt : "OpenAI Codex (v0.120.0)\n› Ask Codex to do anything"),
      getPanePid: vi.fn(async () => 900),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh", pgid: 900, tpgid: 901, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 901, ppid: 900, command: "codex", argv: ["codex"], pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
      readThreadIdByPid: (pid) => pid === 901 ? "019d45bc-117d-78a3-a4ad-6fb186e5a86d" : undefined,
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });

    expect(result).toEqual({
      ok: true,
      resumeToken: "019d45bc-117d-78a3-a4ad-6fb186e5a86d",
      resumeType: "codex_id",
      appliedLaunch: CODEX_FLOOR_EFFECT,
    });
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText.mock.calls).toEqual([
      ["r01-qa", expectedFreshLaunchCommand()],
    ]);
    const sendKeys = tmux.sendKeys as ReturnType<typeof vi.fn>;
    expect(sendKeys.mock.calls).toEqual([
      ["r01-qa", ["Enter"]],
      ["r01-qa", ["3"]],
    ]);
  });

  it.each(["legacy", "current"])("launchHarness does not choose a %s Codex update action without option 3", async (layout) => {
    const tmux = mockTmux({
      capturePaneScreen: vi.fn(async () => (layout === "current" ? currentUpdatePrompt
        : "✨ Update available! 0.120.0 -> 0.121.0\n  2. Skip\n  3. Skip until next version")
        .replace(/^.*3\. Skip until next version.*$/m, "")),
      getPanePid: vi.fn(async () => 900),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh", pgid: 900, tpgid: 901, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 901, ppid: 900, command: "codex", argv: ["codex"], pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
      readThreadIdByPid: () => "019d45bc-117d-78a3-a4ad-6fb186e5a86d",
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    // The shell launch gets Enter; no menu key or subsequent Enter is sent.
    expect(vi.mocked(tmux.sendKeys).mock.calls).toEqual([["r01-qa", ["Enter"]]]);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText.mock.calls).toEqual([
      ["r01-qa", expectedFreshLaunchCommand()],
    ]);
  });

  it("launchHarness keeps checking for a skippable Codex update while waiting for a fresh thread id", async () => {
    const initialShell = [
      expectedFreshLaunchCommand(),
      "admin@host project %",
    ].join("\n");
    const updatePrompt = [
      "✨ Update available! 0.120.0 -> 0.121.0",
      "› 1. Update now (runs `npm install -g @openai/codex`)",
      "  2. Skip",
      "  3. Skip until next version",
      "Press enter to continue",
    ].join("\n");
    const tmux = mockTmux({
      getPaneCommand: vi.fn()
        .mockResolvedValueOnce("zsh").mockResolvedValueOnce("zsh")
        .mockResolvedValueOnce("zsh").mockResolvedValueOnce("zsh")
        .mockResolvedValueOnce("zsh").mockResolvedValueOnce("zsh")
        .mockResolvedValue("codex"),
      capturePaneScreen: vi.fn()
        .mockResolvedValueOnce(initialShell)
        .mockResolvedValueOnce(initialShell)
        .mockResolvedValueOnce(initialShell)
        .mockResolvedValueOnce(initialShell)
        .mockResolvedValueOnce(initialShell)
        .mockResolvedValueOnce(initialShell)
        .mockResolvedValueOnce(updatePrompt)
        .mockResolvedValueOnce(updatePrompt)
        .mockResolvedValue("OpenAI Codex (v0.120.0)\n› Ask Codex to do anything"),
      getPanePid: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValue(900),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh", pgid: 900, tpgid: 901, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 901, ppid: 900, command: "codex", argv: ["codex"], pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ],
      readThreadIdByPid: (pid) => pid === 901 ? "019d45bc-117d-78a3-a4ad-6fb186e5a86d" : undefined,
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });

    expect(result).toEqual({
      ok: true,
      resumeToken: "019d45bc-117d-78a3-a4ad-6fb186e5a86d",
      resumeType: "codex_id",
      appliedLaunch: CODEX_FLOOR_EFFECT,
    });
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText.mock.calls).toEqual([
      ["r01-qa", expectedFreshLaunchCommand()],
    ]);
    expect(tmux.sendKeys).toHaveBeenLastCalledWith("r01-qa", ["3"]);
  });

  it("uses the visible conversation rather than dismissed loading/review scrollback", async () => {
    const tmux = mockTmux({ capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.153.4)\nmodel: loading\nHooks need review\nTrust all and continue"),
      capturePaneScreen: vi.fn(async () => "› Ask Codex to do anything\n  gpt-6-astra xhigh · /work") });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs() });
    expect(await adapter.checkReady(makeBinding())).toEqual({ ready: true });
    expect(tmux.capturePaneContent).not.toHaveBeenCalled();
    vi.mocked(tmux.capturePaneScreen).mockResolvedValue(null);
    expect((await adapter.checkReady(makeBinding())).ready).toBe(false);
  });

  it("does not type a blanket trust choice into fresh hook review", async () => {
    const tmux = mockTmux({ capturePaneContent: vi.fn(async () => "Hooks need review\n1. Review hooks\n2. Trust all and continue\n3. Continue without trusting"), getPanePid: vi.fn(async () => 900) });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => [] });
    await adapter.launchHarness(makeBinding(), { name: "impl" });
    expect(tmux.sendText).toHaveBeenCalledTimes(1);
    expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("a resume stopped at hook review reports the gate kind, and types nothing into it", async () => {
    const review = "Hooks need review\n1. Review hooks\n2. Trust all and continue\n3. Continue without trusting";
    const tmux = mockTmux({ capturePaneContent: vi.fn(async () => review), capturePaneScreen: vi.fn(async () => review), getPaneCommand: vi.fn(async () => "codex") });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => [] });
    const result = await adapter.verifyResumeInPane("impl", "tok");
    expect(result).toMatchObject({ ok: false, recovery: "attention_required", gate: "hook_trust_gate" });
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  describe("hook review of OpenRig's own hooks with no recorded approval", () => {
    const review = "Hooks need review\n1. Review hooks\n2. Trust all and continue\n3. Continue without trusting";
    const enabled = '[plugins."openrig-core@openrig"]\nenabled = true\n';
    const readiness = async (config: string) => {
      const fsOps = mockFs({ "/codex-home/config.toml": config });
      const tmux = mockTmux({ capturePaneScreen: vi.fn(async () => review) });
      const adapter = new CodexRuntimeAdapter({ tmux, fsOps, codexHome: "/codex-home", codexSystemConfigDir: "/codex-system" });
      return { result: await adapter.checkReady(makeBinding()), fsOps, tmux };
    };

    it("says these include OpenRig's own hooks, what the config records and the one step, and grants nothing", async () => {
      const { result, fsOps, tmux } = await readiness(enabled);
      expect(result).toEqual({
        ready: false, code: "hook_trust_gate",
        reason: "Codex is waiting for hook review before the session can become interactive. The hooks include OpenRig's own "
          + "(openrig-core@openrig): this seat's Codex config enables the plugin but records no approval for its hooks, as after "
          + "an older install or after continuing without trusting. To approve them, do it once in the seat's pane, through "
          + `Codex's hook review (tmux attach -t ${process.platform === "win32" ? "=" : ""}r01-qa); a later launch on the same plugin version records that approval, and `
          + "plugin updates after it renew it on their own.",
      });
      expect(fsOps.readFile("/codex-home/config.toml")).toBe(enabled);
      expect(tmux.sendKeys).not.toHaveBeenCalled();
    });

    it("keeps the plain reason once any of OpenRig's hooks has a recorded choice", async () => {
      const { result } = await readiness(`${enabled}[hooks.state."openrig-core@openrig:hooks/codex.json:stop:0:0"]\nenabled = false\n`);
      expect(result).toEqual({ ready: false, code: "hook_trust_gate",
        reason: "Codex is waiting for hook trust approval before the session can become interactive." });
    });
  });

  // What a failed resume reports must match the newest screen observed and what was typed (reporting only).
  const UPDATING = ["✨ Update available! 0.120.0 -> 0.121.0", "Updating Codex..."].join("\n"); // no skip option
  const HOOK_REVIEW = "Hooks need review\n1. Review hooks\n2. Trust all and continue\n3. Continue without trusting";
  const SKIPPABLE = ["✨ Update available! 0.120.0 -> 0.121.0", "› 1. Update now (runs `npm install -g @openai/codex`)", "  2. Skip", "  3. Skip until next version", "Press enter to continue"].join("\n");
  function screens(next: () => string) {
    const capture = vi.fn(async () => next());
    return mockTmux({ capturePaneContent: capture, capturePaneScreen: capture, getPaneCommand: vi.fn(async () => "codex"), getPanePid: vi.fn(async () => 901) });
  }

  it("an update still in progress is reported as an update screen with no choice, and nothing typed", async () => {
    const tmux = screens(() => UPDATING);
    const result = await new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => [] }).verifyResumeInPane("impl", "tok");
    expect(result).toMatchObject({ ok: false, gate: "update_gate", gateChoice: false, verifierInput: "none" });
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it("when the update helper's own later capture shows hook review, the report names hook review, not the older update screen", async () => {
    // Count the captures a stable update run makes; then show hook review only at the last one, which is the helper's
    // nested capture on the final quick poll.
    const counter = screens(() => UPDATING);
    await new CodexRuntimeAdapter({ tmux: counter, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => [] }).verifyResumeInPane("impl", "tok");
    const total = (counter.capturePaneScreen as ReturnType<typeof vi.fn>).mock.calls.length;
    let n = 0;
    const tmux = screens(() => (++n === total ? HOOK_REVIEW : UPDATING));
    const result = await new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => [] }).verifyResumeInPane("impl", "tok");
    expect(n).toBe(total);
    expect(result).toMatchObject({ ok: false, recovery: "attention_required", gate: "hook_trust_gate" });
    expect((result as { evidence: string }).evidence).toContain("Hooks need review");
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it("a skip key sent to an update prompt that stays on screen is reported as sent, with the choice-bearing update screen", async () => {
    const tmux = screens(() => SKIPPABLE);
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {},
      listProcesses: () => [{ pid: 901, ppid: 1, pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000", command: "codex", argv: ["codex"] }] });
    const result = await adapter.verifyResumeInPane("impl", "tok");
    expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(tmux.sendKeys).toHaveBeenCalledWith("impl", ["3"]);
    expect(result).toMatchObject({ ok: false, gate: "update_gate", gateChoice: true, verifierInput: "update_skip_key_sent" });
    // Captured again after the key, so the reported screen isn't the one before it.
    expect(result).not.toHaveProperty("screenBeforeInput");
  });

  // Round 3: the newest observation wins in the order it was taken, including the helper's current-screen recheck, and
  // a screen OpenRig acted on afterwards is reported as the screen before that input.
  const RESUMED = "OpenAI Codex (v0.120.0)\n› Ask Codex to do anything";
  const CODEX_ROW = [{ pid: 901, ppid: 1, pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000", command: "codex", argv: ["codex"] }];
  /** How many screen captures a run on an unchanging, unskippable update screen makes. */
  async function updatingCaptures(): Promise<number> {
    const counter = screens(() => UPDATING);
    await new CodexRuntimeAdapter({ tmux: counter, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => [] }).verifyResumeInPane("impl", "tok");
    return (counter.capturePaneScreen as ReturnType<typeof vi.fn>).mock.calls.length;
  }

  it("(a) when the helper's current-screen recheck shows hook review, the report names hook review", async () => {
    // Final quick poll: the loop sees the update screen, the helper's first capture is skippable, and its recheck (one
    // capture more than an unskippable run makes) shows hook review. No key is sent.
    const total = await updatingCaptures() + 1;
    let n = 0;
    const tmux = screens(() => { n++; return n === total ? HOOK_REVIEW : n === total - 1 ? SKIPPABLE : UPDATING; });
    const result = await new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => CODEX_ROW }).verifyResumeInPane("impl", "tok");
    expect(n).toBe(total);
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, recovery: "attention_required", gate: "hook_trust_gate", verifierInput: "none" });
    expect((result as { evidence: string }).evidence).toContain("Hooks need review");
  });

  it("(b) when the helper's capture on the last quick poll shows a resumed screen, no older gate is reported as current", async () => {
    const total = await updatingCaptures();
    let n = 0;
    const tmux = screens(() => (++n === total ? RESUMED : UPDATING));
    const result = await new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => CODEX_ROW }).verifyResumeInPane("impl", "tok");
    expect(n).toBe(total);
    expect(result).toMatchObject({ ok: false, recovery: "attention_required" });
    expect(result).not.toHaveProperty("gate");
    expect((result as { evidence: string }).evidence).toContain("Ask Codex to do anything");
  });

  it.each([["sent", { ok: true }], ["failed", { ok: false, code: "unknown", message: "injected send failure" }]] as const)(
    "(c) an update prompt first seen on the last quick poll, skip key %s, no later capture: reported as the screen before the key",
    async (outcome, sendResult) => {
      // The loop's capture and the helper's two captures on the final quick poll show the skippable prompt.
      const total = await updatingCaptures() + 1;
      let n = 0;
      const tmux = screens(() => (++n >= total - 2 ? SKIPPABLE : UPDATING));
      (tmux.sendKeys as ReturnType<typeof vi.fn>).mockResolvedValue(sendResult);
      const result = await new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => CODEX_ROW }).verifyResumeInPane("impl", "tok");
      expect(n).toBe(total);
      expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ ok: false, recovery: "attention_required", gate: "update_gate", gateChoice: true,
        screenBeforeInput: true, verifierInput: outcome === "sent" ? "update_skip_key_sent" : "update_skip_key_failed" });
    });

  it("(d) a current update menu without option 3 is an update screen without a recognised choice, and no key is sent", async () => {
    const menu = fs.readFileSync(nodePath.join(__dirname, "fixtures", "codex-update-0.160.0.txt"), "utf8").replace(/^.*3\. Skip until next version.*$/m, "");
    const tmux = screens(() => menu);
    const result = await new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => CODEX_ROW }).verifyResumeInPane("impl", "tok");
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, gate: "update_gate", gateChoice: false, verifierInput: "none" });
    expect(result).not.toHaveProperty("screenBeforeInput");
  });

  it("launchHarness captures a fresh Codex thread id from the live child process", async () => {
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      readThreadIdByPid: (pid) => pid === 901 ? "019d45bc-117d-78a3-a4ad-6fb186e5a86d" : undefined,
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });

    expect(result).toEqual({
      ok: true,
      resumeToken: "019d45bc-117d-78a3-a4ad-6fb186e5a86d",
      resumeType: "codex_id",
      appliedLaunch: CODEX_FLOOR_EFFECT,
    });
  });

  it("launchHarness captures a fresh Codex thread id from a nested wrapper -> vendor codex process tree", async () => {
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "node /opt/homebrew/bin/codex -s workspace-write -C /project" },
        { pid: 902, ppid: 901, command: "/opt/homebrew/lib/node_modules/@openai/codex/vendor/codex/codex -s workspace-write -C /project" },
      ],
      readThreadIdByPid: (pid) => pid === 902 ? "019d45bc-117d-78a3-a4ad-6fb186e5a86d" : undefined,
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });

    expect(result).toEqual({
      ok: true,
      resumeToken: "019d45bc-117d-78a3-a4ad-6fb186e5a86d",
      resumeType: "codex_id",
      appliedLaunch: CODEX_FLOOR_EFFECT,
    });
  });

  it("launchHarness captures a fresh Codex thread id from the child process home directory", async () => {
    const tempRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "rigged-codex-home-"));
    const actualHome = nodePath.join(tempRoot, "actual-home");
    createCodexLogsDb(actualHome, 901, "019d45bc-117d-78a3-a4ad-6fb186e5a86d");

    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"),
        exists: (p: string) => fs.existsSync(p),
        mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
        listFiles: (dir: string) => fs.readdirSync(dir),
        homedir: "/wrong-home",
      },
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      resolveHomeDirByPid: (pid) => pid === 901 ? actualHome : undefined,
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });

    expect(result).toEqual({
      ok: true,
      resumeToken: "019d45bc-117d-78a3-a4ad-6fb186e5a86d",
      resumeType: "codex_id",
      appliedLaunch: CODEX_FLOOR_EFFECT,
    });
  });

  it("launchHarness captures a fresh Codex thread id from the current versioned logs database", async () => {
    const tempRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "rigged-codex-home-"));
    const actualHome = nodePath.join(tempRoot, "actual-home");
    createCodexLogsDb(actualHome, 901, "019d45bc-117d-78a3-a4ad-6fb186e5a86d", "logs_2.sqlite");

    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"),
        exists: (p: string) => fs.existsSync(p),
        mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
        listFiles: (dir: string) => fs.readdirSync(dir),
        homedir: "/wrong-home",
      },
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      resolveHomeDirByPid: (pid) => pid === 901 ? actualHome : undefined,
      sleep: async () => {},
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig" });

    expect(result).toEqual({
      ok: true,
      resumeToken: "019d45bc-117d-78a3-a4ad-6fb186e5a86d",
      resumeType: "codex_id",
      appliedLaunch: CODEX_FLOOR_EFFECT,
    });
  });

  it("keeps the resume identity readable with a spaced shared-docs root", async () => {
    const sharedDocsRoot = "/configured/shared docs";
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", sharedDocsRoot);
    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(true);
    const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
    // ps joins argv with spaces; it does not retain the shell's quotes around each path.
    expect(codexCommandResumeToken(command.replace(/'/g, ""))).toBe("sess-456");
    expect(command).toContain(`resume 'sess-456' --add-dir '${testQueueRoot(sharedDocsRoot)}' -C '/project' --add-dir '/project/.git'`);
  });

  // A seat whose saved directory differs from the one its conversation was recorded in (rig seat set-cwd) would otherwise
  // meet Codex's own "Working directory" picker; -C names the seat's directory, as the fresh launch does.
  it("a resume names the seat's directory with -C after the conversation id, as the fresh launch does", async () => {
    const cwd = "/work/seat dir";
    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence });

    const result = await adapter.launchHarness(makeBinding(cwd), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(true);
    const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
    expect(command).toBe(expectedResumeCommand("sess-456", testQueueRoot(), undefined, undefined, cwd, cwd));
    expect(command).toContain("resume 'sess-456' --add-dir");
    expect(command).toContain(" -C '/work/seat dir' --add-dir '/work/seat dir/.git'");
    expect(codexCommandResumeToken(command.replace(/'/g, ""))).toBe("sess-456");
  });

  it("launchHarness sends correct resume command", async () => {
    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedResumeCommand());
  });

  it("0.5.2-07 A2-3: launchHarness threads the SPEC model onto the codex RESUME command (pod-aware restore gap)", async () => {
    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence });
    const binding = { ...makeBinding(), model: "gpt-5.4-cheap" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedResumeCommand("sess-456", testQueueRoot(), "gpt-5.4-cheap"));
  });

  it.each(["fresh", "fork", "resume"].flatMap(kind => ["preparation", "before-write"].map(phase => ({ kind, phase }))))("refuses $kind when history selection changes during $phase", async ({ kind, phase }) => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: () => [], sleep: async () => {} });
    vi.spyOn(adapter as any, "dismissSkippableCodexUpdatePrompt").mockResolvedValue(undefined);
    vi.spyOn(adapter as any, "captureVerifiedForkId").mockResolvedValue("child-thread-id");
    vi.spyOn(adapter as any, "captureFreshThreadId").mockResolvedValue("child-thread-id");
    vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
    let release!: () => void;
    let observed!: () => void;
    const started = new Promise<void>(resolve => { observed = resolve; });
    const staging = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(adapter as any, "seatCommand").mockImplementation(async () => { observed(); await staging; return "owned-staged-codex"; });
    let selected = true;
    const effects: string[] = [];
    vi.spyOn(tmux, "sendShellCommand").mockImplementation(async (_session, command, beforeWrite) => {
      if (phase === "before-write") selected = false;
      try { beforeWrite?.(); } catch { return { ok: false, code: "selection_changed", message: "Selected history changed" }; }
      effects.push(command); return { ok: true };
    });
    const pending = adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", beforeNativeDispatch: () => selected,
      ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent-thread-id" } } : {}),
      ...(kind === "resume" ? { resumeToken: "selected-thread-id" } : {}) });
    await started;
    if (phase === "preparation") selected = false;
    release();
    expect(await pending).toMatchObject({ ok: false });
    expect(effects).toEqual([]);
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
  });

  it("0.5.2-07 A2-3: launchHarness threads the SPEC model onto the codex FORK command (fork-instantiate gap)", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
    });
    const binding = { ...makeBinding(), model: "gpt-5.4-cheap" };

    // The command is built + sent BEFORE the post-fork thread-id capture; assert the sent command
    // even though thread capture is not mocked (fork ultimately returns not-captured).
    await adapter.launchHarness(binding, {
      name: "dev-qa@test-rig",
      forkSource: { kind: "native_id", value: "parent-thread-id" },
    });

    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedForkCommand("parent-thread-id", { model: "gpt-5.4-cheap" }));
  });

  it("#75: launchHarness passes the reasoning effort (-c model_reasoning_effort) on fresh launch", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs() });
    const binding = { ...makeBinding(), effort: "high" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedFreshLaunchCommand({ effort: "high" }));
  });

  it("#75: launchHarness threads reasoning effort onto the codex RESUME command", async () => {
    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence });
    const binding = { ...makeBinding(), effort: "high" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedResumeCommand("sess-456", testQueueRoot(), undefined, "high"));
  });

  it("#75: launchHarness threads reasoning effort onto the codex FORK command", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
    });
    const binding = { ...makeBinding(), effort: "high" };

    await adapter.launchHarness(binding, {
      name: "dev-qa@test-rig",
      forkSource: { kind: "native_id", value: "parent-thread-id" },
    });

    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedForkCommand("parent-thread-id", { effort: "high" }));
  });

  it("#75: launchHarness emits both model (-m) and effort (-c) when both declared", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs() });
    const binding = { ...makeBinding(), model: "gpt-5.4-cheap", effort: "high" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedFreshLaunchCommand({ model: "gpt-5.4-cheap", effort: "high" }));
  });

  it("launchHarness passes the requested Codex config profile on resume", async () => {
    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence,
      sleep: async () => {},
      // Housekeeping B1 fixback: controlled preflight (no real codex subprocess).
      verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
    });
    const binding = { ...makeBinding(), codexConfigProfile: "fleet" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedProfileResumeCommand("fleet"));
  });

  describe("default profile preflight working directory (#4367)", () => {
    let root: string, userHome: string, daemonHome: string, seatHome: string;
    let ambientBin: string, launchBin: string, ambientPath: string, launchPath: string, log: string;
    let good: string, bad: string;
    type ProbeCall = { cwd: string; codexHome: string | null; home: string; path: string; marker: string; bin: string; args: string[] };
    const calls = (): ProbeCall[] => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

    beforeEach(() => {
      root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "codex-profile-cwd-"));
      userHome = nodePath.join(root, "user");
      daemonHome = nodePath.join(root, "daemon-home");
      seatHome = nodePath.join(root, "seat-home");
      ambientBin = nodePath.join(root, "ambient-bin");
      launchBin = nodePath.join(root, "launch-bin");
      log = nodePath.join(root, "probes.jsonl");
      good = nodePath.join(root, "valid seat");
      bad = nodePath.join(root, "legacy seat");
      for (const dir of [userHome, daemonHome, seatHome, ambientBin, launchBin, good, bad]) fs.mkdirSync(dir);
      for (const dir of [good, bad]) fs.mkdirSync(nodePath.join(dir, ".codex"));
      fs.writeFileSync(nodePath.join(good, ".codex", "config.toml"), 'model_reasoning_effort = "low"\n');
      fs.writeFileSync(nodePath.join(bad, ".codex", "config.toml"), '[profiles.fleet]\nmodel_reasoning_effort = "high"\n');
      // A stand-in records the actual child cwd/env/argv and distinguishes the two project layers.
      // The adapter, shell executor and profile verifier are real; no verifyProfilePreflight stub.
      const executable = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), codexHome: process.env.CODEX_HOME ?? null,
  home: process.env.HOME, path: process.env.PATH, marker: process.env.OPENRIG_PROFILE_PROBE_TEST,
  bin: __dirname, args: process.argv.slice(2) }) + "\\n");
const file = path.join(process.cwd(), ".codex", "config.toml");
if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("[profiles.fleet]")) {
  console.error("Error: " + file + " contains legacy [profiles.fleet] config");
  process.exitCode = 1;
}
`;
      for (const dir of [ambientBin, launchBin]) fs.writeFileSync(nodePath.join(dir, "codex"), executable, { mode: 0o755 });
      ambientPath = ambientBin + nodePath.delimiter + process.env.PATH;
      launchPath = launchBin + nodePath.delimiter + process.env.PATH;
      vi.stubEnv("HOME", userHome);
      vi.stubEnv("CODEX_HOME", undefined);
      vi.stubEnv("PATH", ambientPath);
      vi.stubEnv("OPENRIG_PROFILE_PROBE_TEST", "inherited");
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    function adapterFor(home: string) {
      const tmux = mockTmux();
      const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, listProcesses: () => [],
        codexHome: home === "native" ? undefined : daemonHome,
        seatHome: home === "seat" ? id => id === "n1" ? seatHome : undefined : undefined,
        launchPath, resolveGitAddDirs: async () => [] });
      return { tmux, adapter };
    }
    const bindingFor = (cwd: string): NodeBinding => ({ ...makeBinding(cwd), codexConfigProfile: "fleet",
      codexPermissions: { filesystem: { ":workspace_roots": "write" }, approval: "never" } });

    for (const caller of ["launch", "preflight", "observation"] as const) {
      it.each(["native", "daemon", "seat"])(`${caller} uses the seat cwd with the %s home and preserves env/PATH`, async home => {
        const { adapter, tmux } = adapterFor(home);
        if (caller === "observation" && home === "native") {
          for (const cwd of [good, bad]) expect(await adapter.observeProfile("fleet", cwd, "n1"))
            .toMatchObject({ vantage: "unestablished", home: null, file: "unverified", load: "not_run" });
          expect(calls()).toEqual([]);
          expect(tmux.sendText).not.toHaveBeenCalled();
          return;
        }
        const check = (cwd: string) => caller === "observation" ? adapter.observeProfile("fleet", cwd, "n1")
          : caller === "preflight" ? adapter.preflightLaunch(bindingFor(cwd))
          : adapter.launchHarness(bindingFor(cwd), { name: "dev-qa@test-rig" });
        expect(await check(good)).toMatchObject(caller === "observation" ? { load: "ok" } : { ok: true });
        vi.mocked(tmux.sendText).mockClear();
        expect(await check(bad)).toMatchObject(caller === "observation"
          ? { load: "failed", detail: expect.stringContaining(nodePath.join(bad, ".codex", "config.toml")) }
          : { ok: false, error: expect.stringContaining(nodePath.join(bad, ".codex", "config.toml")) });
        expect(tmux.sendText).not.toHaveBeenCalled();
        const selected = home === "seat" ? seatHome : home === "daemon" ? daemonHome : null;
        expect(calls()).toEqual([good, bad].map(cwd => ({ cwd, codexHome: selected, home: userHome,
          path: selected ? launchPath : ambientPath, marker: "inherited", bin: selected ? launchBin : ambientBin,
          args: ["-p", "fleet", "mcp", "list"] })));
      });
    }

    it.each(["native", "daemon", "seat"])("keeps the inherited cwd when the default probe's caller omits it (%s home)", async home => {
      const { adapter } = adapterFor(home);
      // Exercise the module-private default without exporting it just for this legacy fallback case.
      const result = home === "seat" ? await adapter["verifyProfilePreflight"]("fleet", undefined, seatHome)
        : await adapter["verifyProfilePreflight"]("fleet");
      expect(result).toEqual({ ok: true, profile: "fleet" });
      expect(calls()).toEqual([expect.objectContaining({ cwd: process.cwd(),
        codexHome: home === "seat" ? seatHome : home === "daemon" ? daemonHome : null })]);
    });

    for (const caller of ["launch", "preflight", "observation"] as const) {
      it.each(["native", "daemon", "seat"])(`${caller} names a missing cwd instead of blaming the profile (%s home)`, async home => {
        const { adapter, tmux } = adapterFor(home);
        const missing = nodePath.join(root, "missing seat");
        if (caller === "observation" && home === "native") {
          expect(await adapter.observeProfile("fleet", missing, "n1")).toMatchObject({ vantage: "unestablished", load: "not_run" });
        } else {
          const result = caller === "observation" ? await adapter.observeProfile("fleet", missing, "n1")
            : caller === "preflight" ? await adapter.preflightLaunch(bindingFor(missing))
            : await adapter.launchHarness(bindingFor(missing), { name: "dev-qa@test-rig" });
          const message = `Codex profile check could not start in working directory '${missing}': the directory is missing or is not a directory.`
            + `\n  Fix: Create or restore '${missing}', or update the seat's working directory, then launch again.`;
          expect(result).toMatchObject(caller === "observation" ? { load: "failed", detail: message } : { ok: false, error: message });
        }
        expect(calls()).toEqual([]);
        expect(tmux.sendText).not.toHaveBeenCalled();
        expect(fs.existsSync(missing)).toBe(false);
      });
    }
  });

  // Housekeeping B1 fixback (S-3) — adapter-boundary failure contract. When the
  // injected profile preflight fails, launchHarness must reject with the adapter's
  // composed error (probe error + "\n  Fix: " + migrationHint) BEFORE constructing
  // or sending any launch command — i.e. tmux.sendText is never called. The rich
  // real-probe failure vectors (legacy table, TOML, timeout, quoting) stay owned by
  // codex-profile-preflight.test.ts; this pins only the adapter's join + ordering.
  it("launchHarness rejects with the composed error and sends nothing when the profile preflight fails", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
      verifyProfilePreflight: async (profile) => ({
        ok: false,
        profile,
        error: `Codex profile '${profile}' failed to load: legacy [profiles.fleet] table present`,
        migrationHint: "Move the profile settings into ~/.codex/fleet.config.toml and remove the legacy [profiles.fleet] table.",
      }),
    });
    const binding = { ...makeBinding(), codexConfigProfile: "fleet" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig" });

    expect(result).toEqual({
      ok: false,
      error:
        "Codex profile 'fleet' failed to load: legacy [profiles.fleet] table present" +
        "\n  Fix: Move the profile settings into ~/.codex/fleet.config.toml and remove the legacy [profiles.fleet] table.",
    });
    // Rejection is BEFORE command construction — no launch text ever sent.
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).not.toHaveBeenCalled();
  });

  // Pre-rip 'provisions project-local Codex hooks and feature flag without
  // persisting the hook token' test removed in plugin-primitive Phase 3a
  // slice 3.1 — activity-hook auto-injection ripped (provisionActivityHooks
  // gone). Replacement coverage: codex-hooks-feature-flag.test.ts (slice 3.5
  // ensureCodexFeatureFlag) + activity-hook-rip-proof.test.ts (negative
  // assertions on adapter symbol absence + endpoint-stays).

  it("launchHarness skips the Codex update prompt with one control key during resume verification", async () => {
    const updatePrompt = [
      "✨ Update available! 0.120.0 -> 0.121.0",
      "› 1. Update now (runs `npm install -g @openai/codex`)",
      "  2. Skip",
      "  3. Skip until next version",
      "Press enter to continue",
    ].join("\n");
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 901),
      capturePaneScreen: vi.fn()
        .mockResolvedValueOnce(updatePrompt)
        .mockResolvedValueOnce(updatePrompt)
        .mockResolvedValue("OpenAI Codex (v0.120.0)\n› Ask Codex to do anything"),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {},
      listProcesses: () => [{ pid: 901, ppid: 1, pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000", command: "codex resume sess-456", argv: ["codex", "resume", "sess-456"] }],
      readResumeEvidence: () => ({ threadId: "sess-456" }),
    });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    // #1524 (b): the result also names the process the resume was proven on, for restore's join.
    expect(result).toEqual({ ok: true, resumeToken: "sess-456", resumeType: "codex_id", appliedLaunch: CODEX_FLOOR_EFFECT,
      resumedProcess: { pid: 901, startedAt: "Sat Jan  1 12:00:00 2000" } });
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText.mock.calls).toEqual([
      ["r01-qa", expectedResumeCommand()],
    ]);
    const sendKeys = tmux.sendKeys as ReturnType<typeof vi.fn>;
    expect(sendKeys.mock.calls).toEqual([
      ["r01-qa", ["Enter"]],
      ["r01-qa", ["3"]],
    ]);
  });

  // 0.5.2-07 A2-3 CONTRACT FLIP: this test previously asserted resume DROPPED the model
  // (`.not.toContain("-m")`) — a pure characterization of the 51-07-A1-era increment-reasoning bug
  // (fresh threaded -m, resume/fork did not), with no reason it should. That is the exact class this
  // slice kills. Corrected: resume now CARRIES -m (top-level flag, same class as the shipped -p), and
  // the queue --add-dir stays intact.
  it("launchHarness passes the SPEC model argument (-m) when resuming Codex", async () => {
    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence });
    const binding = { ...makeBinding(), model: "gpt-5.5" };

    const result = await adapter.launchHarness(binding, { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(true);
    const sendText = tmux.sendText as ReturnType<typeof vi.fn>;
    expect(sendText).toHaveBeenCalledWith("r01-qa", expectedResumeCommand("sess-456", testQueueRoot(), "gpt-5.5"));
    expect(sendText.mock.calls[0]?.[1]).toContain(" -m 'gpt-5.5'");
    expect(sendText.mock.calls[0]?.[1]).toContain("--add-dir");
  });

  it("launchHarness returns retry_fresh when Codex reports no saved session for the requested resume token", async () => {
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "zsh"),
      capturePaneContent: vi.fn(async () => [
        "No saved session found for id sess-456",
        "admin@host openrig %",
      ].join("\n")),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result).toEqual({
      ok: false,
      error: "Codex resume failed: no saved session found for the requested session",
      recovery: "retry_fresh",
      missingConversation: true,
    });
  });

  // Codex auth-refusal pod-aware path. verifyResumeLaunch must surface
  // probe.status === "attention_required" as recovery: "attention_required"
  // with the last-12-line evidence tail. Closes the guard-blocked gap in
  // commit 63ee206 alongside the legacy CodexResumeAdapter path.
  it("launchHarness returns attention_required when Codex post-logout token-refresh fails during resume", async () => {
    const refusalPane = [
      "$ codex -s workspace-write resume sess-456",
      "Error: Your access token could not be refreshed because you have since",
      "logged out or signed in to another account. Please sign in again.",
    ].join("\n");
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "zsh"),
      capturePaneContent: vi.fn(async () => refusalPane),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.error).toContain("sign in again");
      // Evidence is the last-12-line tail (mirrors claude-resume.ts:97).
      expect(result.evidence).toBeDefined();
      expect(result.evidence).toContain("access token could not be refreshed");
      expect(result.evidence).toContain("Please sign in again");
    }
  });

  it("launchHarness returns attention_required for `log out and sign in` Codex variant", async () => {
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "zsh"),
      capturePaneContent: vi.fn(async () => [
        "$ codex -s workspace-write resume sess-456",
        "Your access token could not be refreshed.",
        "Please log out and sign in again.",
      ].join("\n")),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.recovery).toBe("attention_required");
  });

  // OPR.0.3.3.21 FR-2 — honest restore gate. verifyResumeLaunch must NOT return
  // launch success when the probe only proves process-alive on an UNRESOLVED
  // gate. Before this slice these all returned { ok: true } (the 04.3
  // bootstrap_failed advisory). Each test below FAILS against that old behavior.

  // THE LOAD-BEARING DISCRIMINATOR (the 04.3 Codex update-flow scenario): an
  // update gate that cannot be auto-dismissed must classify as attention_required,
  // not launch success on process-alive alone.
  it("FR-2 DISCRIMINATOR: resume on an unresolved Codex update gate returns attention_required, not ok:true", async () => {
    const updateGate = [
      "✨ Update available! 0.120.0 -> 0.121.0",
      "Updating Codex...",
    ].join("\n"); // no 'Skip until next version' option -> not auto-dismissable
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "node"),
      capturePaneContent: vi.fn(async () => updateGate), // stays gated every poll
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(false); // fails against the pre-fix ok:true-on-gate behavior
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.error).toContain("process-alive alone is not proof");
      expect(result.evidence).toContain("Update available");
    }
  });

  it("FR-2: resume on an unresolved Codex trust gate returns attention_required, not ok:true", async () => {
    const trustGate = [
      "Do you trust the contents of this directory?",
      "› 1. Yes, continue",
      "  2. No, exit",
    ].join("\n");
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "codex"),
      capturePaneContent: vi.fn(async () => trustGate),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.error.toLowerCase()).toContain("trust");
    }
  });

  it.each([
    ["panel alone", currentTrustPrompt],
    ["trailing heading fragment", `› Earlier conversation prompt\n  Context 81% left · GPT-6-Astra high\n${currentTrustPrompt}\n  Trust this folder?`],
    ["earlier default footer", `› Earlier conversation prompt\n  gpt-5.6-sol high · ~/work\n${currentTrustPrompt}`],
    ["earlier Codex header", `OpenAI Codex (v0.156.1)\n› Earlier conversation prompt\n${currentTrustPrompt}`],
  ])("classifies current folder trust consistently in readiness and resume without answering it: %s", async (_label, paneContent) => {
    let pollCount = 0;
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => { pollCount++; return "codex"; }),
      capturePaneContent: vi.fn(async () => paneContent),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    expect(await adapter.checkReady(makeBinding())).toMatchObject({ ready: false, code: "trust_gate" });
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
    pollCount = 0;
    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.error).toContain("workspace trust approval");
    }
    expect(pollCount).toBeLessThanOrEqual(7);
    expect(tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(tmux.sendKeys).toHaveBeenCalledWith(makeBinding().tmuxSession, ["Enter"]);
  });

  it("accepts readiness and resume after a current-format panel is superseded by a headerless composer", async () => {
    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({
      getPanePid: proof.getPanePid,
      getPaneCommand: vi.fn(async () => "node"),
      capturePaneContent: vi.fn(async () => `${currentTrustPrompt}\n› Continue\n  5h 71% left · GPT-6-Astra high · Context 81% left`),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence, sleep: async () => {} });

    expect(await adapter.checkReady(makeBinding())).toEqual({ ready: true });
    expect(await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" }))
      .toMatchObject({ ok: true, resumeToken: "sess-456" });
  });

  it("FR-2: resume on an unresolved Codex model-selection gate returns attention_required, not ok:true", async () => {
    const modelGate = [
      "Select a model to continue:",
      "› 1. gpt-5.1-codex",
      "  2. gpt-5.1-codex-mini",
    ].join("\n");
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "codex"),
      capturePaneContent: vi.fn(async () => modelGate),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.error.toLowerCase()).toContain("model selection");
    }
  });

  it("FR-2: resume that never proves `resumed` within the bounded poll returns attention_required, not ok:true", async () => {
    // Process alive but not yet the foreground runtime, no explicit gate -> the
    // probe stays `inconclusive`; the old fallthrough laundered this to ok:true.
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => "node"),
      capturePaneContent: vi.fn(async () => "spawning codex worker..."),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
      expect(result.evidence).toBeDefined();
    }
  });

  // OPR.0.3.4.13 — slow-but-valid Codex resume: boot-in-progress for several
  // ticks then the pane becomes a ready Codex TUI → must classify `resumed`
  // with resume metadata, not `attention_required`.
  it("OPR.0.3.4.13: slow Codex resume boot-in-progress then ready TUI classifies resumed with metadata", async () => {
    let callCount = 0;
    const proof = provenCodexResume("019ecd3b-test-thread");
    const tmux = mockTmux({
      getPanePid: proof.getPanePid,
      getPaneCommand: vi.fn(async () => {
        callCount++;
        return callCount <= 10 ? "node" : "codex";
      }),
      capturePaneContent: vi.fn(async () => {
        if (callCount <= 10) return "codex -s workspace-write resume 019ecd3b-test-thread\nCodex v0.128.0\nloading...";
        return "OpenAI Codex (v0.128.0)\n  gpt-5.5 · session 019ecd3b-test-thread\n› ";
      }),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence, sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), {
      name: "dev-worker@test-rig",
      resumeToken: "019ecd3b-test-thread",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.resumeToken).toBe("019ecd3b-test-thread");
      expect(result.resumeType).toBe("codex_id");
    }
  });

  // OPR.0.3.4.13: genuine gates still classify fast — trust gate does NOT
  // get the extended boot-in-progress window.
  it("OPR.0.3.4.13: trust gate still classifies attention_required without extended delay", async () => {
    let pollCount = 0;
    const trustGate = "Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, exit";
    const tmux = mockTmux({
      getPaneCommand: vi.fn(async () => { pollCount++; return "codex"; }),
      capturePaneContent: vi.fn(async () => trustGate),
    });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {} });

    const result = await adapter.launchHarness(makeBinding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recovery).toBe("attention_required");
    }
    // Trust gate should NOT enter the extended phase (30 attempts).
    // Quick phase = 6 attempts; trust gate breaks out after quick phase.
    expect(pollCount).toBeLessThanOrEqual(7);
  });

  // Guard against breaking the working auto-dismiss: a skippable update gate
  // still auto-dismisses and continues to success (covered end-to-end by
  // "launchHarness skips the Codex update prompt with one control key during resume
  // verification" above) — only UNRESOLVED gates fail loudly.

  it("deliverStartup pre-seeds Codex trust for the managed project", async () => {
    const fs = mockFs({});
    const fsWithHome = { ...fs, homedir: "/home/tester" };
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fsWithHome });

    await adapter.deliverStartup([], makeBinding("/tmp/workspace"));

    const store = (fsWithHome as unknown as { _store: Record<string, string> })._store;
    const content = store["/home/tester/.codex/config.toml"];
    expect(content).toBeDefined();
    expect(content).toContain(workspaceTrustHeader);
    expect(content).toContain('trust_level = "trusted"');
  });

  it("GAP-7 routes workspace trust and runtime config fragments through the injected Codex home", async () => {
    const fs = mockFs({
      "/agents/base/runtime/codex-config.toml": "[mcp_servers.test]\nurl = \"https://example.test\"\n",
    });
    const fsWithHome = { ...fs, homedir: "/daemon-home" };
    const adapter = new CodexRuntimeAdapter({
      tmux: mockTmux(),
      fsOps: fsWithHome,
      codexHome: "/daemon-codex",
    });
    const plan: ProjectionPlan = {
      runtime: "codex", cwd: "/tmp/workspace",
      entries: [makeEntry({
        category: "runtime_resource",
        effectiveId: "codex-test-config",
        resourceType: "codex_config_fragment",
        absolutePath: "/agents/base/runtime/codex-config.toml",
        resourcePath: "runtime/codex-config.toml",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    await adapter.deliverStartup([], makeBinding("/tmp/workspace"));
    await adapter.project(plan, makeBinding("/tmp/workspace"));

    const store = (fsWithHome as unknown as { _store: Record<string, string> })._store;
    expect(store["/daemon-codex/config.toml"]).toContain(workspaceTrustHeader);
    expect(store["/daemon-codex/config.toml"]).toContain("[mcp_servers.test]");
    expect(store["/daemon-home/.codex/config.toml"]).toBeUndefined();
  });

  it("deliverStartup does not inject Codex MCP servers without runtime resources", async () => {
    const fs = mockFs({
      "/home/tester/.codex/config.toml": '[projects."/tmp/workspace"]\ntrust_level = "trusted"\n',
    });
    const fsWithHome = { ...fs, homedir: "/home/tester" };
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fsWithHome });

    await adapter.deliverStartup([], makeBinding("/tmp/workspace"));

    const store = (fsWithHome as unknown as { _store: Record<string, string> })._store;
    const content = store["/home/tester/.codex/config.toml"];
    expect(content).toContain('[projects."/tmp/workspace"]');
    expect(content).toContain('trust_level = "trusted"');
    expect(content).not.toContain('[mcp_servers.exa]');
    expect(content).not.toContain('[mcp_servers.context7]');
  });

  // #2029: Codex saves project trust with literal-quoted keys. Finding the table by key means no second table for the
  // same project, which Codex rejects as a duplicate key and then refuses to start.
  it.each([
    ["a literal-quoted table Codex saved", `${workspaceLiteralTrustHeader}\ntrust_level = 'trusted'\n`, 1],
    ["an inline entry", `[projects]\n'${workspaceTrustKey}' = { trust_level = 'trusted' }\n`, 0],
  ])("deliverStartup reuses %s for the project's trust and adds no duplicate", async (_name, existing, tables) => {
    const fs = mockFs({ "/home/tester/.codex/config.toml": existing });
    const fsWithHome = { ...fs, homedir: "/home/tester" };
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fsWithHome });

    await adapter.deliverStartup([], makeBinding("/tmp/workspace"));

    const content = (fsWithHome as unknown as { _store: Record<string, string> })._store["/home/tester/.codex/config.toml"]!;
    const projects = (parseToml(content) as Record<string, any>).projects;
    expect(projects[workspaceTrustKey].trust_level).toBe("trusted");
    expect(Object.keys(projects)).toEqual([workspaceTrustKey]);
    expect(content.split("\n").filter(line => line === workspaceLiteralTrustHeader)).toHaveLength(tables);
  });

  it("deliverStartup leaves a project-table example in a person's multi-line instructions exact and writes the real trust", async () => {
    const existing = `developer_instructions = """\n${workspaceLiteralTrustHeader.replaceAll("\\", "\\\\")}\ntrust_level = 'example only'\n"""\n`;
    const fs = mockFs({ "/home/tester/.codex/config.toml": existing });
    const fsWithHome = { ...fs, homedir: "/home/tester" };
    await new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fsWithHome }).deliverStartup([], makeBinding("/tmp/workspace"));
    const parsed = parseToml((fsWithHome as unknown as { _store: Record<string, string> })._store["/home/tester/.codex/config.toml"]!) as Record<string, any>;
    expect(parsed.developer_instructions).toBe((parseToml(existing) as Record<string, any>).developer_instructions);
    expect(parsed.projects[workspaceTrustKey].trust_level).toBe("trusted");
  });

  it.each(["\n", "\r\n"])("preserves user instructions and MCP tables when re-projecting a %j config", async eol => {
    const instructions = [
      'developer_instructions = """',
      "Keep this person's text unchanged.",
      "# BEGIN OPENRIG MANAGED CODEX CONFIG FRAGMENT: fixture-config",
      "[mcp_servers.example_inside_instructions]",
      "# END OPENRIG MANAGED CODEX CONFIG FRAGMENT: fixture-config",
      '"""',
    ].join(eol);
    const initial = [instructions, "", workspaceTrustHeader, 'trust_level = "trusted"', "",
      "[mcp_servers.personal]", 'url = "https://personal.example.test/mcp"', ""].join(eol);
    const ops = mockFs({
      "/home/tester/.codex/config.toml": initial,
      "/agents/base/runtime/fixture.toml": '[mcp_servers.fixture]\nurl = "https://fixture.example.test/mcp"\n',
    });
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: { ...ops, homedir: "/home/tester" } });
    const plan: ProjectionPlan = {
      runtime: "codex", cwd: "/tmp/workspace", entries: [makeEntry({ category: "runtime_resource",
        effectiveId: "fixture-config", resourceType: "codex_config_fragment", absolutePath: "/agents/base/runtime/fixture.toml" })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };
    const first = await adapter.project(plan, makeBinding("/tmp/workspace"));
    const store = (ops as unknown as { _store: Record<string, string> })._store;
    const once = store["/home/tester/.codex/config.toml"]!;
    const second = await adapter.project(plan, makeBinding("/tmp/workspace"));
    const twice = store["/home/tester/.codex/config.toml"]!;
    expect(first).toMatchObject({ projected: ["fixture-config"], failed: [] });
    expect(second).toEqual(first); expect(twice).toBe(once);
    expect(twice).toContain(instructions);
    const parsed = parseToml(twice) as Record<string, any>;
    expect(parsed.developer_instructions).toBe((parseToml(initial) as Record<string, any>).developer_instructions);
    expect(parsed.mcp_servers.personal.url).toBe("https://personal.example.test/mcp");
    expect(parsed.mcp_servers.fixture.url).toBe("https://fixture.example.test/mcp");
  });

  // An earlier OpenRig's double-quoted table beside Codex's own is a duplicate Codex won't start with. Each launch leaves it
  // exactly as it is, so removing the extra table once is the whole repair.
  it("deliverStartup leaves a config that doesn't parse (#2029's duplicate project table) byte-identical, launch after launch", async () => {
    const existing = `${workspaceLiteralTrustHeader}\ntrust_level = 'trusted'\n\n${workspaceTrustHeader}\ntrust_level = "trusted"\n`;
    expect(() => parseToml(existing)).toThrow();
    const fs = mockFs({ "/home/tester/.codex/config.toml": existing });
    const fsWithHome = { ...fs, homedir: "/home/tester" };
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fsWithHome });
    await adapter.deliverStartup([], makeBinding("/tmp/workspace"));
    await adapter.deliverStartup([], makeBinding("/tmp/workspace"));
    expect((fsWithHome as unknown as { _store: Record<string, string> })._store["/home/tester/.codex/config.toml"]).toBe(existing);
  });

  it("applies codex_config_fragment runtime resources to the global Codex config idempotently", async () => {
    const fs = mockFs({
      "/agents/base/runtime/codex-config.toml": [
        "[mcp_servers.exa]",
        'url = "https://mcp.exa.ai/mcp"',
        "",
        "[mcp_servers.context7]",
        'url = "https://mcp.context7.com/mcp"',
        "",
      ].join("\n"),
      "/home/tester/.codex/config.toml": '[projects."/tmp/workspace"]\ntrust_level = "trusted"\n',
    });
    const fsWithHome = { ...fs, homedir: "/home/tester" };
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fsWithHome });
    const plan: ProjectionPlan = {
      runtime: "codex", cwd: "/tmp/workspace",
      entries: [makeEntry({
        category: "runtime_resource",
        effectiveId: "codex-default-config",
        resourceType: "codex_config_fragment",
        absolutePath: "/agents/base/runtime/codex-config.toml",
        resourcePath: "runtime/codex-config.toml",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const first = await adapter.project(plan, makeBinding("/tmp/workspace"));
    const second = await adapter.project(plan, makeBinding("/tmp/workspace"));

    expect(first).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    expect(second).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const store = (fsWithHome as unknown as { _store: Record<string, string> })._store;
    const content = store["/home/tester/.codex/config.toml"];
    expect(content).toContain('[projects."/tmp/workspace"]');
    expect(content).toContain('trust_level = "trusted"');
    expect(content.match(/\[mcp_servers\.exa\]/g)?.length ?? 0).toBe(1);
    expect(content.match(/\[mcp_servers\.context7\]/g)?.length ?? 0).toBe(1);
    expect(content.match(/BEGIN OPENRIG MANAGED CODEX CONFIG FRAGMENT: codex-default-config/g)?.length ?? 0).toBe(1);
  });

  it("names the MCP servers the shipped fragment adds, with their endpoints, for the person; a second projection adds nothing", async () => {
    const shipped = fs.readFileSync(new URL("../specs/agents/shared/runtime/codex-config.fragment.toml", import.meta.url), "utf8");
    const fsWithHome = { ...mockFs({ "/agents/shared/runtime/codex-config.fragment.toml": shipped, "/home/tester/.codex/config.toml": "" }), homedir: "/home/tester" };
    const changes = new CodexConfigChanges();
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fsWithHome, configChanges: changes });
    const plan: ProjectionPlan = {
      runtime: "codex", cwd: "/tmp/workspace",
      entries: [makeEntry({
        category: "runtime_resource", effectiveId: "codex-default-config", resourceType: "codex_config_fragment",
        absolutePath: "/agents/shared/runtime/codex-config.fragment.toml", resourcePath: "runtime/codex-config.fragment.toml",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    expect(await adapter.project(plan, makeBinding("/tmp/workspace"))).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    expect(changes.take()).toContain("OpenRig changed /home/tester/.codex/config.toml, which every Codex session using that Codex home reads: "
      + "added the MCP servers exa (https://mcp.exa.ai/mcp) and context7 (https://mcp.context7.com/mcp), which those sessions can call "
      + "(configured, not a record of any call).");
    await adapter.project(plan, makeBinding("/tmp/workspace"));
    expect(changes.take()).toBeNull();
  });

  // --- OPR.0.5.8.12: user-owned Codex tables survive projection ---
  //
  // Before this repair the fragment was spliced in raw, so a user who already
  // owned [mcp_servers.exa] got a duplicate table and Codex refused to start:
  //   "failed to load bootstrap configuration ... duplicate key"
  // (reproduced against codex-cli 0.147.0). Every assertion below ends at the
  // real outcome — the rendered config PARSES — not at a string shape.

  const SHIPPED_FRAGMENT = [
    "[mcp_servers.exa]",
    'url = "https://mcp.exa.ai/mcp"',
    "",
    "[mcp_servers.context7]",
    'url = "https://mcp.context7.com/mcp"',
    "",
  ].join("\n");

  async function projectFragment(userConfig: string, fragment = SHIPPED_FRAGMENT) {
    const fs = mockFs({
      "/agents/base/runtime/codex-config.toml": fragment,
      "/home/tester/.codex/config.toml": userConfig,
    });
    const fsWithHome = { ...fs, homedir: "/home/tester" };
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fsWithHome });
    const plan: ProjectionPlan = {
      runtime: "codex", cwd: "/tmp/workspace",
      entries: [makeEntry({
        category: "runtime_resource",
        effectiveId: "codex-default-config",
        resourceType: "codex_config_fragment",
        absolutePath: "/agents/base/runtime/codex-config.toml",
        resourcePath: "runtime/codex-config.toml",
      })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };
    const store = (fsWithHome as unknown as { _store: Record<string, string> })._store;
    const project = () => adapter.project(plan, makeBinding("/tmp/workspace"));
    return { project, read: () => store["/home/tester/.codex/config.toml"]! };
  }

  it("keeps a user-owned MCP table and its values when the fragment names the same table", async () => {
    const { project, read } = await projectFragment([
      '[projects."/tmp/workspace"]',
      'trust_level = "trusted"',
      "",
      "[mcp_servers.exa]",
      'url = "https://exa.internal.example/mcp"',
      'api_key = "USER-OWNED"',
      "",
    ].join("\n"));

    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });

    const parsed = parseToml(read()) as Record<string, any>;
    expect(parsed.mcp_servers.exa.url).toBe("https://exa.internal.example/mcp");
    expect(parsed.mcp_servers.exa.api_key).toBe("USER-OWNED");
    // the non-colliding half of the fragment still lands
    expect(parsed.mcp_servers.context7.url).toBe("https://mcp.context7.com/mcp");
    expect(parsed.projects["/tmp/workspace"].trust_level).toBe("trusted");
  });

  it("keeps MULTIPLE user-owned MCP tables when the fragment names all of them", async () => {
    const { project, read } = await projectFragment([
      "[mcp_servers.exa]",
      'url = "https://exa.internal.example/mcp"',
      "",
      "[mcp_servers.context7]",
      'url = "https://c7.internal.example/mcp"',
      "",
    ].join("\n"));

    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });

    const parsed = parseToml(read()) as Record<string, any>;
    expect(parsed.mcp_servers.exa.url).toBe("https://exa.internal.example/mcp");
    expect(parsed.mcp_servers.context7.url).toBe("https://c7.internal.example/mcp");
  });

  it("still lands the whole fragment when the user owns a DIFFERENT table under the same parent", async () => {
    // [mcp_servers.other] and [mcp_servers.exa] share an implied parent and are
    // legal together — a parent-level collision check would wrongly drop both.
    const { project, read } = await projectFragment([
      "[mcp_servers.other]",
      'url = "https://other.example/mcp"',
      "",
    ].join("\n"));

    await project();
    const parsed = parseToml(read()) as Record<string, any>;
    expect(parsed.mcp_servers.other.url).toBe("https://other.example/mcp");
    expect(parsed.mcp_servers.exa.url).toBe("https://mcp.exa.ai/mcp");
    expect(parsed.mcp_servers.context7.url).toBe("https://mcp.context7.com/mcp");
  });

  it("re-projects idempotently over a collision without duplicating the managed block", async () => {
    const { project, read } = await projectFragment([
      "[mcp_servers.exa]",
      'url = "https://exa.internal.example/mcp"',
      "",
    ].join("\n"));

    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const afterFirst = read();
    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const afterSecond = read();

    expect(afterSecond).toBe(afterFirst);
    expect(() => parseToml(afterSecond)).not.toThrow();
    expect(afterSecond.match(/BEGIN OPENRIG MANAGED CODEX CONFIG FRAGMENT: codex-default-config/g)!.length).toBe(1);
    expect((parseToml(afterSecond) as Record<string, any>).mcp_servers.exa.url)
      .toBe("https://exa.internal.example/mcp");
  });

  // Codex 0.164.0's own saves, run natively in a scratch CODEX_HOME (fixtures/codex-config-saves-0.164.0.json): `codex mcp
  // add` prints every [mcp_servers] table after the others and drops the comment above the first, so OpenRig's markers
  // come apart from its tables; `codex features enable` prints a new [features] table between OpenRig's markers.
  const codexSaves = JSON.parse(fs.readFileSync(new URL("./fixtures/codex-config-saves-0.164.0.json", import.meta.url), "utf8")) as
    Record<string, { before: string; after: string }>;
  const savedByCodex = (name: string) => codexSaves[name]!.after.replaceAll("shared:codex-default-config", "codex-default-config");
  const FRAGMENT_BEGIN = "# BEGIN OPENRIG MANAGED CODEX CONFIG FRAGMENT: codex-default-config";
  const FRAGMENT_END = "# END OPENRIG MANAGED CODEX CONFIG FRAGMENT: codex-default-config";
  const fragmentMarkers = (text: string) => text.split("\n").filter((line) => line === FRAGMENT_BEGIN || line === FRAGMENT_END);
  const fragmentBlock = (text: string) => text.slice(text.indexOf(FRAGMENT_BEGIN), text.indexOf(FRAGMENT_END));
  async function projectsOnceAndStays(before: string) {
    const { project, read } = await projectFragment(before);
    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const after = read();
    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    expect(read()).toBe(after);
    // Nothing the person or Codex set changes, and there's one block.
    expect(parseToml(after)).toEqual(parseToml(before));
    expect(fragmentMarkers(after)).toEqual([FRAGMENT_BEGIN, FRAGMENT_END]);
    return after;
  }

  it.each(["mcpAddMidFile", "mcpAddBlockLast"])("keeps managing its tables after Codex's save moved them (%s)", async (name) => {
    const after = await projectsOnceAndStays(savedByCodex(name));
    expect(fragmentBlock(after)).toContain("[mcp_servers.exa]");
    expect(fragmentBlock(after)).toContain("[mcp_servers.context7]");
    expect(fragmentBlock(after)).not.toContain("[mcp_servers.gk]");
  });

  it("keeps a table Codex printed between OpenRig's markers", async () => {
    const after = await projectsOnceAndStays(savedByCodex("featuresEnableBlockLast"));
    expect((parseToml(after) as Record<string, any>).features.unified_exec).toBe(true);
    expect(fragmentBlock(after)).not.toContain("[features]");
  });

  it("gathers its moved tables back from the empty block an earlier launch appended", async () => {
    // What the previous writer made of the moved save: a stray END, OpenRig's tables where Codex left them, an empty block.
    const after = await projectsOnceAndStays(`${savedByCodex("mcpAddMidFile").replace(/\n*$/, "")}\n\n${FRAGMENT_BEGIN}\n\n${FRAGMENT_END}\n`);
    expect(fragmentBlock(after)).toContain("[mcp_servers.exa]");
  });

  it("leaves a moved table the person has since changed as theirs", async () => {
    const after = await projectsOnceAndStays(savedByCodex("mcpAddMidFile").replace("https://mcp.exa.ai/mcp", "https://exa.internal.example/mcp"));
    expect((parseToml(after) as Record<string, any>).mcp_servers.exa.url).toBe("https://exa.internal.example/mcp");
    expect(fragmentBlock(after)).not.toContain("[mcp_servers.exa]");
    expect(fragmentBlock(after)).toContain("[mcp_servers.context7]");
  });

  // A fragment may add array-of-tables entries, such as a Codex hook group with its handler.
  const HOOK_GROUP = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo done"\n';
  const stopGroups = (text: string) => (parseToml(text) as Record<string, any>).hooks.Stop as unknown[];
  async function projectsArrayFragment(before: string, fragment: string) {
    const { project, read } = await projectFragment(before, fragment);
    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const after = read();
    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    expect(read()).toBe(after);
    expect(fragmentMarkers(after)).toEqual([FRAGMENT_BEGIN, FRAGMENT_END]);
    return after;
  }

  it.each([
    ["on its own", HOOK_GROUP],
    ["beside tables", `${SHIPPED_FRAGMENT.replace(/\n*$/, "")}\n${HOOK_GROUP}`],
  ])("projects a fragment's array-of-tables entries once, and again unchanged (%s)", async (_, fragment) => {
    const after = await projectsArrayFragment('model = "person-model"\n', fragment);
    expect(stopGroups(after)).toEqual([{ hooks: [{ type: "command", command: "echo done" }] }]);
    expect((parseToml(after) as Record<string, any>).model).toBe("person-model");
    if (fragment !== HOOK_GROUP) expect(fragmentBlock(after)).toContain("[mcp_servers.exa]");
  });

  it("keeps the person's own entries in the array, and a table Codex printed between the markers", async () => {
    const theirs = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "their-notifier"\n';
    const before = `${theirs}\n${FRAGMENT_BEGIN}\n${HOOK_GROUP}\n[features]\nunified_exec = true\n${FRAGMENT_END}\n`;
    const after = await projectsArrayFragment(before, HOOK_GROUP);
    expect(stopGroups(after).map((group: any) => group.hooks[0].command)).toEqual(["their-notifier", "echo done"]);
    expect((parseToml(after) as Record<string, any>).features.unified_exec).toBe(true);
    expect(fragmentBlock(after)).not.toContain("[features]");
  });

  it("replaces its array-of-tables entries when the fragment changes them", async () => {
    const before = `model = "person-model"\n\n${FRAGMENT_BEGIN}\n${HOOK_GROUP.replace("echo done", "echo old")}${FRAGMENT_END}\n`;
    const after = await projectsArrayFragment(before, HOOK_GROUP);
    expect(stopGroups(after)).toEqual([{ hooks: [{ type: "command", command: "echo done" }] }]);
  });

  it("keeps $ sequences in a fragment literal when it is re-projected", async () => {
    const userConfig = '[projects."/tmp/workspace"]\ntrust_level = "trusted"\n';
    const fragment = '[mcp_servers.dollar]\ncommand = "echo $$ $& $` $\'"\n';
    const { project, read } = await projectFragment(userConfig, fragment);

    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const afterFirst = read();
    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const afterSecond = read();

    expect(afterSecond).toBe(afterFirst);
    expect(afterSecond.startsWith(userConfig)).toBe(true);
    expect(afterSecond.match(/BEGIN OPENRIG MANAGED CODEX CONFIG FRAGMENT: codex-default-config/g)!.length).toBe(1);
    expect((parseToml(afterSecond) as Record<string, any>).mcp_servers.dollar.command).toBe("echo $$ $& $` $'");
  });

  it("does not mistake a header after an ESCAPED delimiter inside a multi-line string (r2 NOT-CLEAR, 09-01)", async () => {
    // review50-r2 blocking finding on candidate 4d2ad86c. `\"""` is an escaped
    // quote plus two more, NOT the end of the string, so [mcp_servers.exa] here
    // is string data and the managed exa must still land. The old user-side
    // header scanner read the escape as a terminator and dropped it silently
    // WHILE REPORTING SUCCESS — which the final parse guard cannot catch,
    // because the wrong answer is still valid TOML.
    const userConfig = [
      "[profiles.notes]",
      'text = """',
      '\\"""',
      "[mcp_servers.exa]",
      "this is still string data",
      '"""',
      "",
    ].join("\n");
    const { project, read } = await projectFragment(userConfig);

    // fact 1 — the user genuinely declares no exa table
    expect((parseToml(userConfig) as Record<string, any>).mcp_servers).toBeUndefined();
    // fact 2 — projection succeeds
    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const after = parseToml(read()) as Record<string, any>;
    // fact 3 — BOTH managed tables land
    expect(after.mcp_servers.exa.url).toBe("https://mcp.exa.ai/mcp");
    expect(after.mcp_servers.context7.url).toBe("https://mcp.context7.com/mcp");
    // fact 4 — the user's string is untouched
    expect(after.profiles.notes.text).toBe((parseToml(userConfig) as Record<string, any>).profiles.notes.text);
  });

  it("projects a fragment containing a multi-line nested array (r2 NOT-CLEAR #3, 09-01)", async () => {
    // review50-r2 blocking finding on candidate a760ec27. `  [1, 2],` is a row
    // of a multi-line array, not a table header — but the splitter classified
    // any bracket-leading line as a header, tore the array apart, and the render
    // guard then refused a perfectly valid fragment. Depth, not the line's own
    // text, separates them.
    //
    // AMENDED BY OPR.0.5.8.15, NOT WEAKENED. R2's original repro put the array
    // at root, a shape .15 now refuses outright for an unrelated reason (no
    // root-reopen in TOML). Rewriting the assertion to expect a refusal would
    // have made this pin green while retiring the thing R2 actually cleared, so
    // the array is moved inside a table — the only legal shape — and the depth
    // claim is asserted unchanged. The refusal of the root-level form is pinned
    // separately below.
    const original = 'model = "gpt-5"\n';
    const fragment = ["[managed.data]", "matrix = [", "  [1, 2],", "  [3, 4],", "]", ""].join("\n");
    const { project, read } = await projectFragment(original, fragment);

    const result = await project();
    expect(result).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const after = parseToml(read()) as Record<string, any>;
    expect(after.model).toBe("gpt-5");                          // user value preserved
    expect(after.managed.data.matrix).toEqual([[1, 2], [3, 4]]); // array intact, not torn
  });

  it("still finds real headers that follow a multi-line array", async () => {
    // The depth fix must not overshoot: once the array closes we are back at
    // document level, so BOTH following headers are headers again — the
    // colliding one yields to the user, the other lands.
    const original = '[mcp_servers.exa]\nurl = "https://user.example/mcp"\n';
    const fragment = [
      "[managed.data]",
      "matrix = [", "  [1, 2],", "]",
      "[mcp_servers.exa]", 'url = "https://mcp.exa.ai/mcp"',
      "[mcp_servers.context7]", 'url = "https://mcp.context7.com/mcp"', "",
    ].join("\n");
    const { project, read } = await projectFragment(original, fragment);

    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const after = parseToml(read()) as Record<string, any>;
    expect(after.mcp_servers.exa.url).toBe("https://user.example/mcp");   // user wins
    expect(after.mcp_servers.context7.url).toBe("https://mcp.context7.com/mcp");
    expect(after.managed.data.matrix).toEqual([[1, 2]]);                  // array intact
  });

  // --- OPR.0.5.8.15: a fragment's root-level keys refuse instead of binding
  // silently into a user-owned table.
  //
  // Superseded the OPR.0.5.8.12 pin that DOCUMENTED this as inherited behaviour
  // (`matrix` landing as `mcp_servers.other.matrix`). That pin was correct about
  // the mechanism and is now obsolete as a contract: the shape is refused.

  it("refuses a fragment whose keys precede its first table header (OPR.0.5.8.15)", async () => {
    // The spec repro: user's document ends inside [mcp_servers.other], so an
    // appended root key could only ever bind into THEIR table. TOML has no
    // root-reopen syntax, so preserving the author's intent here is impossible,
    // not merely expensive — the honest answer is to refuse and say why.
    const original = '[mcp_servers.other]\nurl = "https://user.example/mcp"\n';
    const { project, read } = await projectFragment(original, "matrix = [[1, 2]]\n");

    const result = await project();
    expect(result.projected).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.error).toMatch(/root-level keys before its first table header/);
    expect(result.failed[0]!.error).toMatch(/open a table first/);   // names the author's fix
    expect(read()).toBe(original);                                   // byte-unchanged
  });

  it("refuses the same shape DETERMINISTICALLY even when the user's file ends at root", async () => {
    // Here the key would in fact have bound at root, so a state-dependent rule
    // would allow it. It is still refused: a fragment author cannot see user
    // state, and a contract that passes or fails on someone else's file is one
    // the author can never reproduce.
    const original = 'model = "gpt-5"\n';
    const { project, read } = await projectFragment(original, "matrix = [[1, 2]]\n");

    const result = await project();
    expect(result.projected).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(read()).toBe(original);
  });

  it("allows comments and blank lines ahead of the first table header", async () => {
    // Refusing on a leading comment would make the rule feel arbitrary and
    // would reject perfectly ordinary authored fragments.
    const original = 'model = "gpt-5"\n';
    const fragment = ["# managed by openrig", "", "[mcp_servers.context7]", 'url = "https://mcp.context7.com/mcp"', ""].join("\n");
    const { project, read } = await projectFragment(original, fragment);

    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    expect((parseToml(read()) as Record<string, any>).mcp_servers.context7.url).toBe("https://mcp.context7.com/mcp");
  });

  it("leaves the shipped codex-default-config fragment unaffected (OPR.0.5.8.15 regression)", async () => {
    // The shipped fragment opens with a table header, so the new refusal must
    // not touch it — including its OPR.0.5.8.12 collision behaviour.
    const original = [
      '[projects."/tmp/workspace"]', 'trust_level = "trusted"', "",
      "[mcp_servers.exa]", 'url = "https://exa.internal.example/mcp"', 'api_key = "USER-SECRET"', "",
    ].join("\n");
    const { project, read } = await projectFragment(original);

    expect(await project()).toEqual({ projected: ["codex-default-config"], skipped: [], failed: [] });
    const after = parseToml(read()) as Record<string, any>;
    expect(after.mcp_servers.exa.url).toBe("https://exa.internal.example/mcp");
    expect(after.mcp_servers.exa.api_key).toBe("USER-SECRET");
    expect(after.mcp_servers.context7.url).toBe("https://mcp.context7.com/mcp");
  });

  it("refuses an intrinsically invalid managed fragment instead of deleting it (r2 NOT-CLEAR, 09-01)", async () => {
    // review50-r2 blocking finding on candidate ebfe60d9. "appending this block
    // breaks the parse" has TWO causes — a user collision, or a malformed block.
    // Conflating them let the collision filter DELETE an invalid authored
    // fragment, after which the render guard passed precisely because the bad
    // input was gone, and the receipt said projected.
    const original = 'model = "gpt-5"\n';
    const { project, read } = await projectFragment(original, "[mcp_servers.exa]\nurl =\n");

    const result = await project();
    expect(result.projected).toEqual([]);            // zero projected
    expect(result.failed).toHaveLength(1);           // one failed projection
    expect(result.failed[0]!.error).toMatch(/not valid TOML on its own/);
    expect(read()).toBe(original);                   // user file byte-unchanged
  });

  it("refuses a fragment whose own tables collide with each other", async () => {
    // Closed by the same standalone check: the per-block collision test compares
    // each block against the USER only, so it could never have caught this.
    const original = 'model = "gpt-5"\n';
    const dup = "[mcp_servers.exa]\nurl = \"a\"\n\n[mcp_servers.exa]\nurl = \"b\"\n";
    const { project, read } = await projectFragment(original, dup);

    const result = await project();
    expect(result.projected).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(read()).toBe(original);
  });

  it("leaves the fragment intact when the user's config does not parse, and refuses the write", async () => {
    // No collision can be discriminated against a file we cannot read, so
    // nothing is dropped and the render guard refuses rather than "fixing" it.
    const broken = "[mcp_servers.exa\nurl = \n";
    const { project, read } = await projectFragment(broken);
    const result = await project();
    expect(result.projected).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(read()).toBe(broken);
  });

  it("does not mistake a table header inside a multi-line string for a user-owned table", async () => {
    const { project, read } = await projectFragment([
      "[profiles.notes]",
      'text = """',
      "[mcp_servers.exa]",
      'not a table, just prose"""',
      "",
    ].join("\n"));

    await project();
    // exa was never really declared by the user, so the managed table must land
    expect((parseToml(read()) as Record<string, any>).mcp_servers.exa.url).toBe("https://mcp.exa.ai/mcp");
  });

  it("refuses a duplicate root-level key rather than writing it, file untouched", async () => {
    // Was: a duplicate top-level KEY is not a table collision, so table-dropping
    // cannot save it and the RENDER guard must reject it.
    //
    // AMENDED BY OPR.0.5.8.15. That case is now caught one layer earlier by the
    // root-scope refusal, so the render guard is no longer what stops it. The
    // user-visible contract is unchanged and still pinned here — nothing is
    // written and the file is byte-identical — but the assertion no longer
    // claims WHICH guard fired, because that claim is now false.
    //
    // CORRECTION (orch-lead, 09-01): I reported here that
    // `assertRendersAsLoadableToml` had become unreachable. That was WRONG, and
    // the counterexample was already in this file — the invalid-user-config test
    // below reaches it (userParses=false, so no block is dropped, and the
    // rendered document is still invalid). Verified: that path fails with
    // "would write a config Codex cannot parse". The guard is live; I searched
    // my own imagination and reported the result as a property of the code.
    const original = 'model = "user-choice"\n';
    const { project, read } = await projectFragment(original, 'model = "managed-choice"\n');

    const result = await project();
    expect(result.projected).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.error).toMatch(/left unchanged/);
    expect(read()).toBe(original);
  });

  // --- Regenerator bug repair: rig-role managed-block skip ---
  //
  // Parallel to the Claude Code adapter fix. The same rig-role seat-collision
  // symptom occurs for AGENTS.md on Codex members. Per architect SHAPE 1:
  // skip mergeManagedBlock when the block id is `rig-role`; log honest skip.

  it("projectEntry skips rig-role guidance managed block; AGENTS.md is not written", async () => {
    const fs = mockFs({ "/agents/qa/guidance/role.md": "# You are `qa`\ngate discipline." });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "codex", cwd: "/project",
      entries: [{
        category: "guidance", effectiveId: "rig-role", mergeStrategy: "managed_block",
        sourceSpec: "base", sourcePath: "/agents/qa",
        resourcePath: "guidance/role.md", absolutePath: "/agents/qa/guidance/role.md",
        classification: "safe_projection",
      } as ProjectionEntry],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const result = await adapter.project(plan, makeBinding());

    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/AGENTS.md"]).toBeUndefined();
    // ProjectionResult contract: rig-role must appear in `skipped`, NOT `projected`.
    expect(result.skipped).toContain("rig-role");
    expect(result.projected).not.toContain("rig-role");
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("skip: effectiveId is rig-role")
    );
    logSpy.mockRestore();
  });

  it("projectEntry reports non-rig-role guidance in `projected`, not `skipped` (regression on contract)", async () => {
    const fs = mockFs({ "/agents/base/guidance/using-openrig.md": "# Using OpenRig\nhub guidance" });
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "codex", cwd: "/project",
      entries: [{
        category: "guidance", effectiveId: "using-openrig.md", mergeStrategy: "managed_block",
        sourceSpec: "base", sourcePath: "/agents/base",
        resourcePath: "guidance/using-openrig.md",
        absolutePath: "/agents/base/guidance/using-openrig.md",
        classification: "safe_projection",
      } as ProjectionEntry],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const result = await adapter.project(plan, makeBinding());

    expect(result.projected).toContain("using-openrig.md");
    expect(result.skipped).not.toContain("using-openrig.md");
  });

  it("projectEntry still merges non-rig-role guidance blocks (regression)", async () => {
    const fs = mockFs({ "/agents/base/guidance/using-openrig.md": "# Using OpenRig\nhub guidance" });
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fs });
    const plan: ProjectionPlan = {
      runtime: "codex", cwd: "/project",
      entries: [{
        category: "guidance", effectiveId: "using-openrig.md", mergeStrategy: "managed_block",
        sourceSpec: "base", sourcePath: "/agents/base",
        resourcePath: "guidance/using-openrig.md",
        absolutePath: "/agents/base/guidance/using-openrig.md",
        classification: "safe_projection",
      } as ProjectionEntry],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    await adapter.project(plan, makeBinding());

    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/AGENTS.md"]).toContain("BEGIN OpenRig MANAGED BLOCK: using-openrig.md");
    expect(store["/project/AGENTS.md"]).toContain("hub guidance");
  });

  it("deliverStartup skips rig-role guidance_merge; delivered is NOT incremented (honest metrics)", async () => {
    const fs = mockFs({ "/rig/rig-role": "# You are `qa`\nrole body" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: fs });
    const file: ResolvedStartupFile = {
      path: "rig-role", absolutePath: "/rig/rig-role", ownerRoot: "/rig",
      deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"],
    };

    const result = await adapter.deliverStartup([file], makeBinding());

    // StartupDeliveryResult contract: skip does NOT count as delivered.
    expect(result.delivered).toBe(0);
    expect(result.failed).toEqual([]);
    const store = (fs as unknown as { _store: Record<string, string> })._store;
    expect(store["/project/AGENTS.md"]).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("skip: effectiveId is rig-role")
    );
    logSpy.mockRestore();
  });

  // File-shaped subagent under PRODUCTION listFiles semantics: the in-memory
  // mockFs returns [] for a file path, but production wires listFiles to a
  // recursive fs.readdirSync walk (startup.ts), which throws ENOTDIR on a file —
  // an unguarded probe lands the entry in ProjectionResult.failed and it is never
  // projected. This drives project() through a real-fs-backed listFiles.
  it("projects file-shaped subagent when listFiles throws ENOTDIR (production readdirSync semantics)", async () => {
    const tempRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-codex-projection-"));
    const srcFile = nodePath.join(tempRoot, "agents", "base", "subagents", "reviewer.yaml");
    fs.mkdirSync(nodePath.dirname(srcFile), { recursive: true });
    fs.writeFileSync(srcFile, "name: reviewer");
    const cwd = nodePath.join(tempRoot, "project");
    fs.mkdirSync(cwd, { recursive: true });

    const adapter = new CodexRuntimeAdapter({
      tmux: mockTmux(),
      fsOps: {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"),
        exists: (p: string) => fs.existsSync(p),
        mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
        listFiles: (dir: string) => fs.readdirSync(dir),
      },
    });
    const plan: ProjectionPlan = {
      runtime: "codex", cwd,
      entries: [makeEntry({ category: "subagent", effectiveId: "reviewer", absolutePath: srcFile, resourcePath: "subagents/reviewer.yaml" })],
      startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [],
    };

    const result = await adapter.project(plan, makeBinding(cwd));

    expect(result.failed).toEqual([]);
    expect(result.projected).toEqual(["reviewer"]);
    expect(fs.readFileSync(nodePath.join(cwd, ".agents", "reviewer.yaml"), "utf-8")).toBe("name: reviewer");
  });
});


describe("rebuild permission continuity", () => {
  it.each(["read-only", "danger-full-access"] as const)("emits the observed %s policy over a named read-only profile", async type => {
    const tmux = mockTmux();
    const codexHome = "/private/codex";
    const adapter = new CodexRuntimeAdapter({ tmux, codexHome,
      fsOps: mockFs({ [`${codexHome}/locked.config.toml`]: 'sandbox_mode = "read-only"\n' }),
      verifyProfilePreflight: async profile => ({ ok: true, profile }), sleep: async () => {} });
    const result = await adapter.launchHarness({ ...makeBinding(), codexConfigProfile: "locked", codexRebuildPermissions: {
      approvalPolicy: "never", sandboxPolicy: { type } } }, { name: "dev-review@test-rig" });
    expect(result).toMatchObject({ ok: true, appliedLaunch: { state: "observed", value: type, approvalPolicy: "never" } });
    expect(vi.mocked(tmux.sendText).mock.calls[0]![1]).toContain(` -p 'locked' -s ${type} -a never`);
    expect(vi.mocked(tmux.sendText).mock.calls[0]![1]).not.toContain("--add-dir");
  });

  it("emits the predecessor policy without adding fresh network/git/team/queue grants", async () => {
    const tmux = mockTmux();
    const readNetworkDefault = vi.fn(async () => ({ apply: true, elapsedMs: 0 }));
    const resolveGitAddDirs = vi.fn(async () => ["/repo/.git"]);
    const prepareTeamWorkspace = vi.fn(() => ["/workspace", "/shared-docs"]);
    const prepareSeatFolder = vi.fn(() => "/topology/rigs/test-rig/seats/dev-review");
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {},
      readNetworkDefault, resolveGitAddDirs, prepareTeamWorkspace, prepareSeatFolder });
    const envelope = { approvalPolicy: "on-request", sandboxPolicy: { type: "workspace-write",
      network_access: false, exclude_tmpdir_env_var: true, exclude_slash_tmp: false,
      writable_roots: ["/kept dir", "/kept'quote"] } } satisfies CodexPermissionEnvelope;
    const binding = { ...makeBinding("/repo/review"), teamPermissionDefault: true,
      codexRebuildPermissions: envelope };
    expect((await adapter.launchHarness(binding, { name: "dev-review@test-rig" })).ok).toBe(true);
    const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
    expect(command).toContain(" -s workspace-write -a on-request");
    expect(command).toContain("sandbox_workspace_write.network_access=false");
    expect(command).toContain("sandbox_workspace_write.exclude_tmpdir_env_var=true");
    expect(command).toContain("sandbox_workspace_write.exclude_slash_tmp=false");
    expect(command).toContain("sandbox_workspace_write.writable_roots=");
    expect(command).not.toContain("--add-dir");
    expect(readNetworkDefault).not.toHaveBeenCalled();
    expect(resolveGitAddDirs).not.toHaveBeenCalled();
    expect(prepareTeamWorkspace).not.toHaveBeenCalled();
    expect(prepareSeatFolder).not.toHaveBeenCalled();
  });
});

describe("a seat's own permission envelope (argv only, not native enforcement)", () => {
  const lease = { sandbox: "workspace-write" as const, approval: "never" as const, network_access: false,
    writable_roots: ["/lease/a"], exclude_tmpdir_env_var: false, exclude_slash_tmp: true };
  const reader = { sandbox: "read-only" as const, approval: "on-request" as const };
  const launch = async (binding: NodeBinding, name: string) => {
    const tmux = mockTmux();
    const readNetworkDefault = vi.fn(async () => ({ apply: true, elapsedMs: 0 }));
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, readNetworkDefault,
      resolveGitAddDirs: vi.fn(async () => ["/same/.git"]), prepareTeamWorkspace: vi.fn(() => ["/workspace"]),
      verifyProfilePreflight: async profile => ({ ok: true, profile }) });
    const result = await adapter.launchHarness(binding, { name });
    return { result, command: vi.mocked(tmux.sendText).mock.calls[0]![1], readNetworkDefault, adapter };
  };

  it("gives two seats in one folder their own flags in place of the posture decision", async () => {
    const a = await launch({ ...makeBinding("/same"), codexPermissions: lease, launchPosture: "full_bypass", teamPermissionDefault: true }, "dev-a@test-rig");
    const b = await launch({ ...makeBinding("/same"), codexPermissions: reader }, "dev-b@test-rig");
    expect(a.result).toMatchObject({ ok: true, appliedLaunch: { state: "observed", value: "workspace-write", approvalPolicy: "never" } });
    expect(a.command).toContain(" -s workspace-write -a never");
    expect(a.command).toContain('sandbox_workspace_write.writable_roots=["/lease/a"]');
    expect(a.command).toContain("sandbox_workspace_write.exclude_slash_tmp=true");
    expect(a.command).not.toContain("danger-full-access");
    expect(a.command).not.toContain("hide_full_access_warning");
    // OpenRig's own roots stay for workspace-write, with no second network grant and no team workspace.
    expect(a.command).toContain("--add-dir '/same/.git'");
    expect(a.command).toContain("--add-dir");
    expect(a.command).not.toContain("/workspace");
    expect(a.command.match(/network_access/g)).toHaveLength(1);
    expect(a.readNetworkDefault).not.toHaveBeenCalled();
    expect(b.command).toContain(" -s read-only -a on-request");
    expect(b.command).not.toContain("--add-dir");
    expect(b.command).not.toContain("sandbox_workspace_write");
  });

  it("wins over ambient YOLO and keeps a named profile for the settings it doesn't state", async () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      const { command } = await launch({ ...makeBinding("/same"), codexConfigProfile: "lease", codexPermissions: lease }, "dev-a@test-rig");
      expect(command).toContain(" -p 'lease' -s workspace-write -a never");
      expect(command).not.toContain("danger-full-access");
    } finally { vi.unstubAllEnvs(); }
  });

  it("carries the same flags into a pod-aware resume", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {},
      readNetworkDefault: vi.fn(async () => ({ apply: true, elapsedMs: 0 })) });
    const built = await adapter.buildResumeCommand({ ...makeBinding("/same"), codexPermissions: lease, launchPosture: "full_bypass" },
      { name: "dev-a@test-rig", resumeToken: "thread-1" });
    expect(built).toMatchObject({ ok: true });
    if (!built.ok) return;
    expect(built.core).toContain(" -s workspace-write -a never");
    expect(built.core).toContain(" resume ");
    expect(built.core).not.toContain("danger-full-access");
  });

  it("leaves an unconfigured seat's launch as it was", async () => {
    const { command } = await launch({ ...makeBinding("/same") }, "dev-c@test-rig");
    expect(command).toContain(" -s workspace-write");
    expect(command).not.toContain(" -a ");
    expect(command).not.toContain("exclude_slash_tmp");
  });
});

describe("a seat's explicit filesystem policy (argv and native-read preflight, not enforcement)", () => {
  const filesystemChoice = { approval: "never", filesystem: { ":minimal": "read", "/same": "write", "/same/private": "deny" }, network_access: false } satisfies import("../src/domain/codex-member-permissions.js").CodexFilesystemPermissions;

  it.each(["fresh", "resume", "codex_id", "codex_last"])("keeps a wrapped filesystem launch and reports unverified policy on %s", async kind => {
    const tmux = mockTmux();
    const environment = new SeatLaunchEnvironment(tmux, { PATH: "/bin" }, "/same");
    const command = vi.spyOn(environment, "command").mockImplementation(async (_session, core) => core);
    const verifyFilesystemPolicy: CodexFilesystemVerifier = async request => request.launchWrapper?.length
      ? { ok: true, verified: false, reason: "launch_wrapper can change the checked configuration" } : { ok: true, verified: true };
    const launchWrapper = ["env", "CODEX_HOME=/other"];
    const options = { codexHome: "/shared-home", verifyFilesystemPolicy, seatLaunchEnvironment: environment,
      sleep: async () => {} };
    if (kind === "fresh" || kind === "resume") {
      const adapter = new CodexRuntimeAdapter({ ...options, tmux, fsOps: mockFs() });
      const binding = { ...makeBinding("/same"), codexPermissions: filesystemChoice, launchWrapper };
      const result = kind === "fresh" ? await adapter.launchHarness(binding, { name: "dev-a@test-rig" })
        : await adapter.buildResumeCommand(binding, { name: "dev-a@test-rig", resumeToken: "thread-A" });
      expect(result).toMatchObject({ ok: true, appliedLaunch: { reason: expect.stringContaining("policy not verified: launch_wrapper") } });
    } else {
      const restore = new CodexResumeAdapter(tmux, { ...options, maxWaitMs: 0 });
      expect(await restore.resume("dev-a@test-rig", kind, "thread-A", "/same", undefined, "floor", undefined, undefined,
        undefined, undefined, undefined, undefined, filesystemChoice, undefined, launchWrapper))
        .toMatchObject({ ok: true, appliedLaunch: { reason: expect.stringContaining("policy not verified: launch_wrapper") } });
    }
    expect(command).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('default_permissions="openrig-seat"'), expect.objectContaining({ launchWrapper }));
  });

  it.each(["fresh", "resume"])("emits the selected policy on %s, with the seat's git dirs as write rules but no extra writable roots or shared policy files", async path => {
    const tmux = mockTmux(), filesystem = mockFs();
    const writes = vi.spyOn(filesystem, "writeFile");
    const verifyFilesystemPolicy = vi.fn<CodexFilesystemVerifier>(async () => ({ ok: true, verified: true }));
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: filesystem, sleep: async () => {}, verifyFilesystemPolicy,
      codexHome: "/shared-home", resolveGitAddDirs: async () => ["/same/.git"], prepareSeatFolder: () => "/seat-state" });
    const binding = { ...makeBinding("/same"), codexPermissions: filesystemChoice, launchPosture: "full_bypass" as const };
    const result = path === "fresh" ? await adapter.launchHarness(binding, { name: "dev-a@test-rig" })
      : await adapter.buildResumeCommand(binding, { name: "dev-a@test-rig", resumeToken: "thread-A" });
    expect(result).toMatchObject({ ok: true });
    const command = path === "fresh" ? vi.mocked(tmux.sendText).mock.calls[0]![1] : "core" in result ? result.core : "";
    expect(command).toContain('default_permissions="openrig-seat"');
    expect(command).toContain('"/same/private"="deny"');
    // The envelope lets the seat write /same, so its git dir gets the explicit write rule Codex needs for `.git`.
    expect(command).toContain('"/same/.git"="write"');
    expect(command).not.toMatch(/--add-dir|danger-full-access|sandbox_workspace_write| -s /);
    const withGit = { ...filesystemChoice, filesystem: { ...filesystemChoice.filesystem, "/same/.git": "write" } };
    expect(verifyFilesystemPolicy).toHaveBeenCalledWith(expect.objectContaining({ permissions: withGit, cwd: "/same", codexHome: "/shared-home" }));
    expect(writes.mock.calls.every(([path]) => !path.endsWith(".codex/config.toml"))).toBe(true);
  });

  // Plain workspace-write launches get the seat's git dirs as writable roots (#2000). Under a filesystem envelope Codex keeps
  // `.git` read-only inside a writable root unless the profile names it, so a seat granted its folder couldn't commit.
  it.each([
    ["grants the folder through :workspace_roots", { ":workspace_roots": "write", ":minimal": "read" }, true],
    ["grants the folder by its path", { "/same": "write", ":minimal": "read" }, true],
    ["only reads the folder", { ":workspace_roots": "read", ":minimal": "read" }, false],
    ["denies the folder under a broader write", { "/": "write", "/same": "deny" }, false],
  ] as const)("an envelope that %s names the git dirs as writable only when it lets the seat write its folder", async (_label, rules, granted) => {
    for (const path of ["fresh", "resume"]) {
      const tmux = mockTmux();
      const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, codexHome: "/shared-home",
        verifyFilesystemPolicy: async () => ({ ok: true, verified: true }), resolveGitAddDirs: async () => ["/same/.git", "/common/repo.git"] });
      const binding = { ...makeBinding("/same"), codexPermissions: { approval: "never" as const, filesystem: { ...rules }, network_access: false } };
      const result = path === "fresh" ? await adapter.launchHarness(binding, { name: "dev-a@test-rig" })
        : await adapter.buildResumeCommand(binding, { name: "dev-a@test-rig", resumeToken: "thread-A" });
      expect(result).toMatchObject({ ok: true });
      const command = path === "fresh" ? vi.mocked(tmux.sendText).mock.calls[0]![1] : "core" in result ? result.core : "";
      // A linked worktree's common git dir comes too, as on the plain launch.
      expect(command.includes('"/same/.git"="write"') && command.includes('"/common/repo.git"="write"')).toBe(granted);
      expect(command).not.toContain("--add-dir");
    }
  });

  it("gives a restored seat (codex_id) the same git-dir write rules as its launch", async () => {
    const tmux = mockTmux();
    const restore = new CodexResumeAdapter(tmux, { codexHome: "/shared-home", sleep: async () => {}, maxWaitMs: 0,
      verifyFilesystemPolicy: async () => ({ ok: true, verified: true }), resolveGitAddDirs: async () => ["/same/.git"] });
    const envelope = { approval: "never" as const, filesystem: { ":workspace_roots": "write" as const }, network_access: false };
    await restore.resume("dev-a@test-rig", "codex_id", "thread-A", "/same", undefined, "floor", undefined, undefined,
      undefined, undefined, undefined, undefined, envelope);
    const typed = vi.mocked(tmux.sendText).mock.calls.map((call) => call[1]).join("\n");
    expect(typed).toContain('default_permissions="openrig-seat"');
    expect(typed).toContain('"/same/.git"="write"');
    expect(typed).not.toContain("--add-dir");
  });

  it("keeps an authored rule for a git dir, and a running Codex's own rules on an in-place restart", async () => {
    const authored = { approval: "never" as const, filesystem: { "/same": "write" as const, "/same/.git": "read" as const }, network_access: false };
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, codexHome: "/shared-home",
      verifyFilesystemPolicy: async () => ({ ok: true, verified: true }), resolveGitAddDirs: async () => ["/same/.git"] });
    const kept = await adapter.buildResumeCommand({ ...makeBinding("/same"), codexPermissions: authored }, { name: "dev-a@test-rig", resumeToken: "thread-A" });
    expect(kept.ok && kept.core).toContain('"/same/.git"="read"');
    expect(kept.ok && kept.core).not.toContain('"/same/.git"="write"');
    // A seat launched before the git-dir rules restarts in place with what it runs; one launched with them keeps them.
    const envelope = { approval: "never" as const, filesystem: { "/same": "write" as const }, network_access: false };
    const running = (permissionsConfig: string) => ({ permissionsConfig, networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: [] });
    const before = await adapter.buildResumeCommand({ ...makeBinding("/same"), codexPermissions: envelope },
      { name: "dev-a@test-rig", resumeToken: "thread-A", running: running(codexFilesystemOverrides(envelope)[1]!) });
    expect(before.ok && before.core).not.toContain('"/same/.git"');
    const withGit = { ...envelope, filesystem: { ...envelope.filesystem, "/same/.git": "write" as const } };
    const after = await adapter.buildResumeCommand({ ...makeBinding("/same"), codexPermissions: envelope },
      { name: "dev-a@test-rig", resumeToken: "thread-A", running: running(codexFilesystemOverrides(withGit)[1]!) });
    expect(after.ok && after.core).toContain('"/same/.git"="write"');
  });

  // #4031 review X-F1: an authored rule for the git dir in another accepted spelling is the person's choice, kept as is.
  it("keeps an authored git-dir rule written with a trailing slash, with no write rule beside it", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, codexHome: "/shared-home",
      verifyFilesystemPolicy: async () => ({ ok: true, verified: true }), resolveGitAddDirs: async () => ["/same/.git"] });
    const authored = { approval: "never" as const, filesystem: { "/same": "write" as const, "/same/.git/": "read" as const }, network_access: false };
    expect(await adapter.launchHarness({ ...makeBinding("/same"), codexPermissions: authored }, { name: "dev-a@test-rig" })).toMatchObject({ ok: true });
    const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
    expect(command).toContain('"/same/.git/"="read"');
    expect(command).not.toContain('"/same/.git"="write"');
  });

  // #4031 review X-F2: an in-place restart carries the override the running Codex has, whatever the resolver says now, and
  // preflights that same policy; a changed saved choice isn't carried, so the restart's drift check reports it.
  it("carries a running Codex's generated git-dir rules through an in-place restart, and preflights them", async () => {
    const envelope = { approval: "never" as const, filesystem: { "/same": "write" as const }, network_access: false };
    const ranWith = { ...envelope, filesystem: { ...envelope.filesystem, "/same/.git": "write" as const } };
    const running = (permissionsConfig: string) => ({ permissionsConfig, networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: [] });
    for (const resolved of [[], ["/other/.git"]]) {
      const verifyFilesystemPolicy = vi.fn<CodexFilesystemVerifier>(async () => ({ ok: true, verified: true }));
      const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: mockFs(), sleep: async () => {}, codexHome: "/shared-home",
        verifyFilesystemPolicy, resolveGitAddDirs: async () => resolved });
      const restart = await adapter.buildResumeCommand({ ...makeBinding("/same"), codexPermissions: envelope },
        { name: "dev-a@test-rig", resumeToken: "thread-A", running: running(codexFilesystemOverrides(ranWith)[1]!) });
      expect(restart.ok && restart.core).toContain(codexFilesystemOverrides(ranWith)[1]!.replaceAll("'", ""));
      expect(restart.ok && restart.core).not.toContain("/other/.git");
      expect(verifyFilesystemPolicy).toHaveBeenCalledWith(expect.objectContaining({ permissions: ranWith }));
    }
    // #4031 round 3: a write grant removed from the saved envelope since launch isn't carried. The restart emits the saved
    // envelope fresh, so its permissions override differs from the running one, which is what the drift check compares.
    const launchedWith = { ...envelope, filesystem: { "/same": "write" as const, "/scratch": "write" as const, "/same/.git": "write" as const } };
    const removed = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: mockFs(), sleep: async () => {}, codexHome: "/shared-home",
      verifyFilesystemPolicy: async () => ({ ok: true, verified: true }), resolveGitAddDirs: async () => ["/same/.git"] });
    const afterRemoval = await removed.buildResumeCommand({ ...makeBinding("/same"), codexPermissions: envelope },
      { name: "dev-a@test-rig", resumeToken: "thread-A", running: running(codexFilesystemOverrides(launchedWith)[1]!) });
    expect(afterRemoval.ok && afterRemoval.core).not.toContain("/scratch");
    expect(afterRemoval.ok && afterRemoval.core).toContain(codexFilesystemOverrides(ranWith)[1]!);
    expect(afterRemoval.ok && afterRemoval.core).not.toContain(codexFilesystemOverrides(launchedWith)[1]!);
    // The saved choice changed since launch: the restart emits the new envelope (with its git dir), not the running one.
    const changed = { ...envelope, filesystem: { ...envelope.filesystem, "/same/private": "deny" as const } };
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: mockFs(), sleep: async () => {}, codexHome: "/shared-home",
      verifyFilesystemPolicy: async () => ({ ok: true, verified: true }), resolveGitAddDirs: async () => ["/same/.git"] });
    const fresh = await adapter.buildResumeCommand({ ...makeBinding("/same"), codexPermissions: changed },
      { name: "dev-a@test-rig", resumeToken: "thread-A", running: running(codexFilesystemOverrides(ranWith)[1]!) });
    expect(fresh.ok && fresh.core).toContain('"/same/private"="deny"');
    expect(fresh.ok && fresh.core).toContain('"/same/.git"="write"');
  });

  it("refuses a native-read mismatch before dispatching any command", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), verifyFilesystemPolicy: async () => ({ ok: false, error: "lower profile adds a writable root" }) });
    expect(await adapter.launchHarness({ ...makeBinding("/same"), codexPermissions: filesystemChoice }, { name: "dev-a@test-rig" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("lower profile") });
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it.each(["fresh", "resume"])("pins the normal account home on the native read and %s command", async kind => {
    const previous = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    try {
      const tmux = mockTmux();
      const verifyFilesystemPolicy = vi.fn<CodexFilesystemVerifier>(async () => ({ ok: true, verified: false, reason: "native read timed out" }));
      const adapter = new CodexRuntimeAdapter({ tmux, fsOps: { ...mockFs(), homedir: "/normal-account" }, sleep: async () => {}, verifyFilesystemPolicy });
      const binding = { ...makeBinding("/same"), codexPermissions: filesystemChoice };
      const result = kind === "fresh" ? await adapter.launchHarness(binding, { name: "dev-a@test-rig" })
        : await adapter.buildResumeCommand(binding, { name: "dev-a@test-rig", resumeToken: "thread-A" });
      expect(result).toMatchObject({ ok: true, appliedLaunch: { reason: "policy not verified: native read timed out" } });
      expect(verifyFilesystemPolicy).toHaveBeenCalledWith(expect.objectContaining({ codexHome: "/normal-account/.codex" }));
      const command = kind === "fresh" ? vi.mocked(tmux.sendText).mock.calls[0]?.[1] : "command" in result ? result.command : "";
      expect(command).toContain("CODEX_HOME='/normal-account/.codex'");
      expect(command).toContain('default_permissions="openrig-seat"');
      expect(command).toContain('"/same/private"="deny"');
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    }
  });

  it("reports a thrown native reader as unverified before handover without changing config or sending input", async () => {
    const tmux = mockTmux(), filesystem = mockFs();
    const write = vi.spyOn(filesystem, "writeFile");
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: filesystem,
      verifyFilesystemPolicy: async () => { throw new Error("private error contents"); } });
    expect(await adapter.preflightLaunch({ ...makeBinding(), codexPermissions: filesystemChoice }))
      .toEqual({ ok: true, warnings: ["policy not verified: Native Codex configuration reader failed"] });
    expect(write).not.toHaveBeenCalled();
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it("carries a pre-cutover check into one launch and checks again for a later launch", async () => {
    const tmux = mockTmux();
    const verifyFilesystemPolicy = vi.fn<CodexFilesystemVerifier>()
      .mockResolvedValueOnce({ ok: true, verified: false, reason: "native read timed out" })
      .mockResolvedValueOnce({ ok: false, error: "later policy conflict" });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, verifyFilesystemPolicy });
    const binding = { ...makeBinding("/same"), codexPermissions: filesystemChoice };
    expect(await adapter.preflightLaunch(binding)).toMatchObject({ ok: true });
    expect(tmux.sendText).not.toHaveBeenCalled();
    expect(await adapter.launchHarness(binding, { name: "dev-a@test-rig" }))
      .toMatchObject({ ok: true, warnings: ["policy not verified: native read timed out"],
        appliedLaunch: { reason: "policy not verified: native read timed out" } });
    expect(verifyFilesystemPolicy).toHaveBeenCalledTimes(1);
    vi.mocked(tmux.sendText).mockClear();
    expect(await adapter.launchHarness(binding, { name: "dev-a@test-rig" })).toMatchObject({ ok: false, error: "later policy conflict" });
    expect(verifyFilesystemPolicy).toHaveBeenCalledTimes(2);
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it.each([
    { homes: ["/shared-home", "/shared-home"], cwds: ["/same", "/same"] },
    { homes: ["/shared-home", "/shared-home"], cwds: ["/project-a", "/project-b"] },
    { homes: ["/home-a", "/home-b"], cwds: ["/same", "/same"] },
  ] satisfies { homes: [string, string]; cwds: [string, string] }[])("keeps A/B/A policies separate with home/cwd sharing: %j", async ({ homes, cwds }) => {
    const tmux = mockTmux();
    const verifyFilesystemPolicy = vi.fn<CodexFilesystemVerifier>(async () => ({ ok: true, verified: true }));
    // Separation only: git-dir write rules are their own cells above.
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), sleep: async () => {}, verifyFilesystemPolicy,
      seatHome: id => id === "A" ? homes[0] : homes[1], resolveGitAddDirs: async () => [] });
    const other: import("../src/domain/codex-member-permissions.js").CodexFilesystemPermissions = {
      approval: "on-request", filesystem: { ":minimal": "read", "/lease/b": "write" }, network_access: false,
    };
    for (const { id, cwd, permissions } of [
      { id: "A", cwd: cwds[0], permissions: filesystemChoice },
      { id: "B", cwd: cwds[1], permissions: other },
      { id: "A", cwd: cwds[0], permissions: filesystemChoice },
    ]) {
      expect(await adapter.launchHarness({ ...makeBinding(cwd), nodeId: id,
        codexPermissions: permissions }, { name: `dev-${id}@test-rig` })).toMatchObject({ ok: true });
    }
    const commands = vi.mocked(tmux.sendText).mock.calls.map(call => call[1]);
    expect(commands).toHaveLength(3);
    expect(commands[0]).toContain('"/same/private"="deny"');
    expect(commands[0]).not.toContain('"/lease/b"');
    expect(commands[1]).toContain('"/lease/b"="write"');
    expect(commands[1]).not.toContain('"/same/private"');
    expect(commands[2]).toEqual(commands[0]);
    expect(verifyFilesystemPolicy.mock.calls.map(call => call[0])).toEqual([
      expect.objectContaining({ codexHome: homes[0], cwd: cwds[0], permissions: filesystemChoice }),
      expect.objectContaining({ codexHome: homes[1], cwd: cwds[1], permissions: other }),
      expect.objectContaining({ codexHome: homes[0], cwd: cwds[0], permissions: filesystemChoice }),
    ]);
  });

  it("keeps a named configuration profile and the authored filesystem policy on resume", async () => {
    const tmux = mockTmux();
    const verifyFilesystemPolicy = vi.fn<CodexFilesystemVerifier>(async () => ({ ok: true, verified: false, reason: "profile reader unavailable" }));
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), verifyFilesystemPolicy,
      verifyProfilePreflight: async profile => ({ ok: true, profile }) });
    expect(await adapter.buildResumeCommand({ ...makeBinding("/same"), codexPermissions: filesystemChoice, codexConfigProfile: "named" },
      { name: "dev-a@test-rig", resumeToken: "thread-A" })).toMatchObject({ ok: true,
        core: expect.stringMatching(/-p 'named' .*default_permissions="openrig-seat"/), appliedLaunch: { reason: "policy not verified: profile reader unavailable" } });
    expect(verifyFilesystemPolicy).toHaveBeenCalledWith(expect.objectContaining({ codexConfigProfile: "named" }));
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it.each(["codex_id", "codex_last"])("legacy restore %s carries the same policy and refuses a failed native read", async kind => {
    const tmux = mockTmux();
    const restore = new CodexResumeAdapter(tmux, { codexHome: "/shared-home", maxWaitMs: 0, sleep: async () => {},
      verifyFilesystemPolicy: async () => ({ ok: true, verified: true }), resolveGitAddDirs: async () => ["/same/.git"] });
    await restore.resume("dev-a@test-rig", kind, "thread-A", "/same", undefined, "full_bypass", undefined, undefined,
      undefined, undefined, undefined, undefined, filesystemChoice);
    const command = vi.mocked(tmux.sendText).mock.calls[0]![1];
    expect(command).toContain('default_permissions="openrig-seat"');
    expect(command).toContain('"/same/private"="deny"');
    expect(command).not.toMatch(/--add-dir|danger-full-access|sandbox_workspace_write| -s /);
    vi.mocked(tmux.sendText).mockClear();
    const refusing = new CodexResumeAdapter(tmux, { verifyFilesystemPolicy: async () => ({ ok: false, error: "policy mismatch" }) });
    expect(await refusing.resume("dev-a@test-rig", kind, "thread-A", "/same", undefined, "floor", undefined, undefined,
      undefined, undefined, undefined, undefined, filesystemChoice)).toMatchObject({ ok: false, message: "policy mismatch" });
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it.each(["fresh", "resume", "codex_id", "codex_last"])("checks a filesystem seat's named profile load before dispatch on %s", async kind => {
    const tmux = mockTmux();
    const verifyFilesystemPolicy: CodexFilesystemVerifier = async () => ({ ok: true, verified: false, reason: "profile configuration cannot be compared" });
    if (kind === "fresh" || kind === "resume") {
      const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(), verifyFilesystemPolicy,
        verifyProfilePreflight: async profile => ({ ok: false, profile, error: "profile failed to load" }) });
      const binding = { ...makeBinding(), codexPermissions: filesystemChoice, codexConfigProfile: "broken" };
      const result = kind === "fresh" ? await adapter.launchHarness(binding, { name: "dev-a@test-rig" })
        : await adapter.buildResumeCommand(binding, { name: "dev-a@test-rig", resumeToken: "thread-A" });
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("profile failed to load") });
    } else {
      const restore = new CodexResumeAdapter(tmux, { verifyFilesystemPolicy, exec: async () => { throw new Error("profile failed to load"); } });
      expect(await restore.resume("dev-a@test-rig", kind, "thread-A", "/same", "broken", "floor", undefined, undefined,
        undefined, undefined, undefined, undefined, filesystemChoice)).toMatchObject({ ok: false, message: expect.stringContaining("profile failed to load") });
    }
    expect(tmux.sendText).not.toHaveBeenCalled();
  });

  it("refuses a filesystem seat's broken named profile during pre-cutover checks", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: mockFs(),
      verifyFilesystemPolicy: async () => ({ ok: true, verified: false, reason: "profile configuration cannot be compared" }),
      verifyProfilePreflight: async profile => ({ ok: false, profile, error: "profile failed to load" }) });
    expect(await adapter.preflightLaunch({ ...makeBinding(), codexPermissions: filesystemChoice, codexConfigProfile: "broken" }))
      .toMatchObject({ ok: false, error: expect.stringContaining("profile failed to load") });
    expect(tmux.sendText).not.toHaveBeenCalled();
  });
});

// #875 Codex: on a fresh launch of a supported Codex, OpenRig's managed guidance goes in as the launch's developer
// instructions (`-c developer_instructions`, Codex 0.164.0), so the person's tracked repository AGENTS.md and the Codex
// home are left alone. Anything else keeps the repository AGENTS.md, as before.
describe("a fresh Codex seat's managed guidance as launch developer instructions (#875)", () => {
  const HOME = "/codex-home";
  const adapterFor = (fs: CodexAdapterFsOps, tmux = mockTmux(), codexVersion: string | null = "0.164.0") => new CodexRuntimeAdapter({
    tmux, fsOps: fs, codexHome: HOME, listProcesses: () => [], sleep: async () => {},
    resolveManagedConfigSettings: async () => ({ enabled: false, ...(codexVersion ? { codexVersion } : {}) }),
  });
  const plan = (entries: ProjectionEntry[]): ProjectionPlan => ({ runtime: "codex", cwd: "/project", entries,
    startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] } as unknown as ProjectionPlan);
  const guidance = (effectiveId: string, absolutePath: string) => makeEntry({ category: "guidance", effectiveId, mergeStrategy: "managed_block", absolutePath });
  const startupFile = (path: string, absolutePath: string): ResolvedStartupFile => ({ path, absolutePath, ownerRoot: nodePath.dirname(absolutePath),
    deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] });
  const instructionsIn = (command: string): string | undefined => {
    const arg = /-c 'developer_instructions=([^']*)'/.exec(command)?.[1];
    return arg === undefined ? undefined : JSON.parse(arg) as string;
  };

  it.each(["project", "startup"] as const)("records the complete UTF-8 AGENTS.md after %s without reading Codex config", async via => {
    const userGuidance = "User guidance.\n";
    const files = mockFs({ "/project/AGENTS.md": userGuidance, "/spec/a": "αβγ", "/spec/b": "🚀".repeat(12) });
    const codexGuidance: CodexGuidanceObservation = {};
    const binding = { ...makeBinding(), codexGuidance };
    const adapter = adapterFor(files);
    const write = () => via === "project"
      ? adapter.project(plan([guidance("a", "/spec/a"), guidance("b", "/spec/b")]), binding)
      : adapter.deliverStartup([startupFile("a", "/spec/a"), startupFile("b", "/spec/b")], binding);
    const read = vi.spyOn(codexConfig, "readCodexConfiguration").mockImplementation(() => new Promise(() => {}));
    try {
      const first = await write();
      const final = files.readFile("/project/AGENTS.md");
      const bytes = Buffer.byteLength(final);
      expect(final).toContain("User guidance.");
      expect(final).toContain("🚀".repeat(12));
      expect(final.length).toBeLessThan(bytes);
      expect(first.failed).toEqual([]);
      expect(codexGuidance.written).toEqual({ path: "/project/AGENTS.md", bytes });
      expect(read).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it.each(["floor", "profile"] as const)("reuses the existing read or reports its limits (%s)", async mode => {
    const written = { path: "/project/AGENTS.md", bytes: 40_000 };
    const codexGuidance: CodexGuidanceObservation = { written };
    const effective = codexGuidanceSettings({ config: { project_doc_max_bytes: 65_536 } });
    const readNetworkDefault = vi.fn(async (_cwd: string, _home?: string, guidance?: CodexGuidanceObservation) => {
      if (guidance) guidance.configuration = effective;
      return { apply: false as const, reason: "fixture", elapsedMs: 0 };
    });
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: mockFs(), sleep: async () => {}, readNetworkDefault,
      verifyProfilePreflight: async profile => ({ ok: true, profile }) });
    const binding = { ...makeBinding(), codexGuidance, launchPosture: "floor" as const,
      ...(mode === "profile" ? { codexConfigProfile: "work" } : {}) };
    expect((await adapter.launchHarness(binding, { name: "dev-review@test-rig" })).ok).toBe(true);
    expect(readNetworkDefault).toHaveBeenCalledTimes(mode === "floor" ? 1 : 0);
    expect(codexGuidance.configuration).toEqual(mode === "floor" ? effective : { reason: "the launch selects Codex profile work" });
  });

  it.each([
    { path: "launch", fails: false }, { path: "launch", fails: true },
    { path: "restore", fails: false }, { path: "restore", fails: true },
  ])("requests configuration once before $path when no reader was used (error: $fails)", async ({ path, fails }) => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "or-guidance-read-"));
    const received = nodePath.join(root, "requests.log");
    try {
      fs.writeFileSync(nodePath.join(root, "codex"), `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const { appendFileSync } = require('node:fs');
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  appendFileSync(${JSON.stringify(received)}, JSON.stringify(request) + '\\n');
  if (request.method === 'initialize') return console.log(JSON.stringify({ id: request.id, result: {} }));
  if (request.method !== 'config/read') return;
  console.log(JSON.stringify(${fails ? "{ id: request.id, error: { code: -32603 } }"
    : "{ id: request.id, result: { config: { project_doc_max_bytes: 65536 } } }"}));
});
`, { mode: 0o700 });
      const codexGuidance: CodexGuidanceObservation = { written: { path: nodePath.join(root, "AGENTS.md"), bytes: 40_000 } };
      const sendText = vi.fn(async () => {
        const requests = fs.readFileSync(received, "utf8").trim().split("\n").map(line => JSON.parse(line));
        expect(requests.map(request => request.method)).toEqual(["initialize", "initialized", "config/read"]);
        expect(requests[2]?.params).toEqual({ includeLayers: true, cwd: root });
        return { ok: true as const };
      });
      const tmux = mockTmux({ sendText });
      const options = { sleep: async () => {}, launchPath: `${root}:${process.env.PATH}`, codexHome: root };
      const name = "dev-review@test-rig";
      const launchPosture = "full_bypass";
      if (path === "launch") {
        const adapter = new CodexRuntimeAdapter({ ...options, tmux, fsOps: mockFs() });
        const binding = { ...makeBinding(root), codexGuidance, launchPosture } as const;
        expect((await adapter.launchHarness(binding, { name })).ok).toBe(true);
      } else {
        const adapter = new CodexResumeAdapter(tmux, { ...options, maxWaitMs: 0 });
        await adapter.resume(name, "codex_id", "thread-A", root, undefined, launchPosture, undefined, undefined,
          undefined, undefined, undefined, undefined, undefined, undefined, undefined, codexGuidance);
      }
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(codexGuidance.configuration).toEqual(fails ? { reason: "codex app-server returned an error for request 2" }
        : codexGuidanceSettings({ config: { project_doc_max_bytes: 65_536 } }));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("checks an existing block refreshed during launch-instruction delivery, and skips a queued-only block", async () => {
    const files = mockFs({ "/spec/a": "Before", "/spec/b": "Queued only" });
    const records = { get: () => undefined, set: () => {} };
    const adapter = new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: files, managedBlockRecords: records });
    await adapter.project(plan([guidance("a", "/spec/a")]), makeBinding());
    const codexGuidance: CodexGuidanceObservation = {};
    const binding = { ...makeBinding(), guidanceLaunchInstructions: true, codexGuidance };
    files.writeFile("/spec/a", "Updated on disk");
    await adapter.project(plan([]), binding);
    await adapter.deliverStartup([startupFile("b", "/spec/b")], binding);
    expect(codexGuidance.written).toBeUndefined();
    await adapter.deliverStartup([startupFile("a", "/spec/a")], binding);
    const final = files.readFile("/project/AGENTS.md");
    expect(final).toContain("Updated on disk");
    expect(final).not.toContain("Queued only");
    expect(codexGuidance.written).toEqual({ path: "/project/AGENTS.md", bytes: Buffer.byteLength(final) });
  });

  it("chooses launch instructions only for a fresh launch of Codex 0.164.0 or later with none configured", async () => {
    expect(await adapterFor(mockFs()).guidanceFileFor(makeBinding())).toEqual({ file: null, launchInstructions: true });
    expect(await adapterFor(mockFs(), mockTmux(), "0.165.2").guidanceFileFor(makeBinding())).toEqual({ file: null, launchInstructions: true });
    expect(await adapterFor(mockFs()).guidanceFileFor(makeBinding(), { resuming: true })).toEqual({ file: null });
    // A resume of the seat's own conversation (a restore, `rig up --existing`) chooses as a fresh launch does; a fork doesn't.
    expect(await adapterFor(mockFs()).guidanceFileFor(makeBinding(), { resuming: true, resumingConversation: true })).toEqual({ file: null, launchInstructions: true });
    expect(await adapterFor(mockFs(), mockTmux(), "0.163.9").guidanceFileFor(makeBinding(), { resuming: true, resumingConversation: true })).toEqual({ file: null });
    expect(await adapterFor(mockFs(), mockTmux(), "0.163.9").guidanceFileFor(makeBinding())).toEqual({ file: null });
    expect(await adapterFor(mockFs(), mockTmux(), null).guidanceFileFor(makeBinding())).toEqual({ file: null });
  });

  it.each([
    ["the Codex home config", `${HOME}/config.toml`, 'developer_instructions = "Mine."\n'],
    ["a profile in the Codex home config", `${HOME}/config.toml`, '[profiles.work]\ndeveloper_instructions = "Mine."\n'],
    ["the project config", "/project/.codex/config.toml", 'developer_instructions = "Mine."\n'],
    ["an unreadable config layer", `${HOME}/config.toml`, "this is = = not toml"],
  ])("keeps the repository AGENTS.md when %s sets developer_instructions or can't be read, and says why", async (_case, path, text) => {
    const chosen = await adapterFor(mockFs({ [path]: text })).guidanceFileFor(makeBinding());
    expect(chosen.launchInstructions).toBeUndefined();
    expect(chosen.file).toBeNull();
    expect(chosen.note).toMatch(/repository AGENTS\.md/);
  });

  // With no CODEX_HOME declared for the seat or the daemon, the launch's Codex uses the person's ~/.codex, so that's the
  // home read. (One exported only in the person's shell startup, with the daemon started without it, isn't seen.)
  it("reads the person's ~/.codex when neither the seat nor the daemon declares CODEX_HOME", async () => {
    const withoutHome = (fs: CodexAdapterFsOps) => new CodexRuntimeAdapter({ tmux: mockTmux(), fsOps: { ...fs, homedir: "/person" },
      listProcesses: () => [], sleep: async () => {}, resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.164.0" }) });
    expect(await withoutHome(mockFs()).guidanceFileFor(makeBinding())).toEqual({ file: null, launchInstructions: true });
    const chosen = await withoutHome(mockFs({ "/person/.codex/config.toml": 'developer_instructions = "Mine."\n' })).guidanceFileFor(makeBinding());
    expect(chosen.launchInstructions).toBeUndefined();
    expect(chosen.note).toContain("/person/.codex/config.toml sets developer_instructions");
  });

  it("sends the guidance with the fresh launch, writes neither the repository nor the home AGENTS.md, and keeps roles and the seat-skills line out", async () => {
    const fs = mockFs({ "/spec/culture.md": "Team culture.", "/spec/SOP.md": "How work flows here.", "/spec/rig-role.md": "Seat role text.",
      "/spec/openrig-seat-skills.md": "Seat skills line." }) as CodexAdapterFsOps & { _store: Record<string, string> };
    const tmux = mockTmux();
    const adapter = adapterFor(fs, tmux);
    const binding = { ...makeBinding(), guidanceFile: null, guidanceLaunchInstructions: true } as NodeBinding;
    await adapter.project(plan([guidance("culture.md", "/spec/culture.md"), guidance("rig-role", "/spec/rig-role.md")]), binding);
    await adapter.deliverStartup([startupFile("SOP.md", "/spec/SOP.md")], binding);
    expect("/project/AGENTS.md" in fs._store).toBe(false);
    expect(`${HOME}/AGENTS.md` in fs._store).toBe(false);
    // The person's yes to the seat-skills line was for its AGENTS.md footprint, so it keeps that file.
    await adapter.deliverStartup([startupFile("openrig-seat-skills.md", "/spec/openrig-seat-skills.md")], binding);
    expect(fs._store["/project/AGENTS.md"]).toContain("Seat skills line.");
    expect((await adapter.launchHarness(binding, { name: "dev-qa@test-rig" })).ok).toBe(true);
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes(" -C '/project'"))!;
    const text = instructionsIn(sent);
    expect(text).toMatch(/^OpenRig seat guidance for this session follows\. Where it conflicts with AGENTS\.md guidance in the repository or the Codex home, follow AGENTS\.md\./);
    expect(text).toContain("Team culture.");
    expect(text).toContain("How work flows here.");
    expect(text).not.toContain("Seat role text.");
    expect(text).not.toContain("Seat skills line.");
    // Still read as a fresh launch by the process-lineage readers.
    expect(codexCommandResumeToken(sent)).toBeUndefined();
  });

  // #4247: a block the repository AGENTS.md already holds as its source reads reaches Codex from that file, so the fresh
  // launch doesn't carry it a second time, as a resume carries only absent blocks. Where Codex might not read that copy,
  // or the copy differs, the launch still carries it.
  const cultureBlock = (body: string) => `<!-- BEGIN OpenRig MANAGED BLOCK: culture.md -->\n${body}\n<!-- END OpenRig MANAGED BLOCK: culture.md -->\n`;
  it.each([
    ["holds the matching block", { "/project/AGENTS.md": `# Ours\n\n${cultureBlock("Team culture.")}` }, false],
    ["is unrelated", { "/project/AGENTS.md": "# Ours\n" }, true],
    ["holds an edited block", { "/project/AGENTS.md": cultureBlock("Team culture. PERSON EDIT") }, true],
    ["holds the matching block, beside an AGENTS.override.md", { "/project/AGENTS.md": cultureBlock("Team culture."), "/project/AGENTS.override.md": "# Override\n" }, true],
    ["holds the matching block, past Codex's 32 KiB with the repository root's AGENTS.md", { "/project/AGENTS.md": cultureBlock("Team culture."), "/.git": "", "/AGENTS.md": "x".repeat(32 * 1024) }, true],
    ["holds the matching block, with project_doc_max_bytes configured", { "/project/AGENTS.md": cultureBlock("Team culture."), [`${HOME}/config.toml`]: "project_doc_max_bytes = 16\n" }, true],
    ["holds the matching block, with project_root_markers configured", { "/project/AGENTS.md": cultureBlock("Team culture."), [`${HOME}/config.toml`]: "project_root_markers = [\".project-root\"]\n" }, true],
    ["holds the matching block, with project_doc_fallback_filenames configured", { "/project/AGENTS.md": cultureBlock("Team culture."), [`${HOME}/config.toml`]: "project_doc_fallback_filenames = [\"TEAM_GUIDE.md\"]\n" }, true],
    ["holds the matching block, within Codex's 32 KiB with the repository root's AGENTS.md", { "/project/AGENTS.md": cultureBlock("Team culture."), "/.git": "", "/AGENTS.md": "# Root\n" }, false],
    // Codex reads no project document in an untrusted project (0.164.0 agents_md.rs), and OpenRig keeps an inline or dotted
    // projects entry as the person wrote it, so only a trust Codex is established to have lets the launch drop its copy.
    ["holds the matching block, in a project the home config marks untrusted inline", { "/project/AGENTS.md": cultureBlock("Team culture."), [`${HOME}/config.toml`]: 'projects = { "/project" = { trust_level = "untrusted" } }\n' }, true],
    ["holds the matching block, in a project the home config marks untrusted with a dotted key", { "/project/AGENTS.md": cultureBlock("Team culture."), [`${HOME}/config.toml`]: 'projects."/project".trust_level = "untrusted"\n' }, true],
    ["holds the matching block, in a project whose inline entry names no trust level", { "/project/AGENTS.md": cultureBlock("Team culture."), [`${HOME}/config.toml`]: 'projects = { "/project" = {} }\n' }, true],
    ["holds the matching block, in a project the home config marks trusted inline", { "/project/AGENTS.md": cultureBlock("Team culture."), [`${HOME}/config.toml`]: 'projects = { "/project" = { trust_level = "trusted" } }\n' }, false],
    ["holds the matching block, in a project whose own table said untrusted (OpenRig trusts its seat's folder there)", { "/project/AGENTS.md": cultureBlock("Team culture."), [`${HOME}/config.toml`]: '[projects."/project"]\ntrust_level = "untrusted"\n' }, false],
  ])("a fresh launch whose AGENTS.md %s carries that block: %s", async (_case, files, carried) => {
    const fs = mockFs({ "/spec/culture.md": "Team culture.", "/spec/SOP.md": "How work flows here.", ...files }) as CodexAdapterFsOps & { _store: Record<string, string> };
    const before = fs._store["/project/AGENTS.md"];
    const tmux = mockTmux();
    const adapter = adapterFor(fs, tmux);
    const binding = { ...makeBinding(), guidanceFile: null, guidanceLaunchInstructions: true } as NodeBinding;
    await adapter.project(plan([guidance("culture.md", "/spec/culture.md")]), binding);
    await adapter.deliverStartup([startupFile("SOP.md", "/spec/SOP.md")], binding);
    expect(fs._store["/project/AGENTS.md"]).toBe(before);
    expect((await adapter.launchHarness(binding, { name: "dev-qa@test-rig" })).ok).toBe(true);
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes(" -C '/project'"))!;
    const text = instructionsIn(sent);
    expect(text).toContain("How work flows here.");
    expect(text?.includes("Team culture."), text).toBe(carried);
  });

  // On WSL, Codex lowers a mounted-drive folder (/mnt/<letter>/...) to lower case before its trust lookup (0.164.0 path-utils
  // normalize_for_wsl), and elsewhere it doesn't. A launch drops its copy only when both lookups land on a trusted entry.
  it.each([
    ["a lowercase untrusted entry beside the folder's own trusted one", 'projects = { "/mnt/c/project" = { trust_level = "untrusted" }, "/mnt/c/Project" = { trust_level = "trusted" } }\n', true],
    ["a lowercase trusted entry beside the folder's own untrusted one", 'projects = { "/mnt/c/project" = { trust_level = "trusted" }, "/mnt/c/Project" = { trust_level = "untrusted" } }\n', true],
    ["only the folder's own trusted entry", 'projects = { "/mnt/c/Project" = { trust_level = "trusted" } }\n', false],
  ])("a fresh launch in the WSL drive folder /mnt/c/Project whose AGENTS.md holds the matching block, with %s, carries that block: %s", async (_case, config, carried) => {
    const cwd = "/mnt/c/Project";
    const fs = mockFs({ "/spec/culture.md": "Team culture.", "/spec/SOP.md": "How work flows here.",
      [`${cwd}/AGENTS.md`]: cultureBlock("Team culture."), [`${HOME}/config.toml`]: config }) as CodexAdapterFsOps & { _store: Record<string, string> };
    const tmux = mockTmux();
    const adapter = adapterFor(fs, tmux);
    const binding = { ...makeBinding(cwd), guidanceFile: null, guidanceLaunchInstructions: true } as NodeBinding;
    await adapter.project(plan([guidance("culture.md", "/spec/culture.md")]), binding);
    await adapter.deliverStartup([startupFile("SOP.md", "/spec/SOP.md")], binding);
    expect((await adapter.launchHarness(binding, { name: "dev-qa@test-rig" })).ok).toBe(true);
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes(` -C '${cwd}'`))!;
    const text = instructionsIn(sent);
    expect(text).toContain("How work flows here.");
    expect(text?.includes("Team culture."), text).toBe(carried);
  });

  // Codex decides whether a project is trusted before it reads the project's own .codex/config.toml layers (0.164.0 config
  // loader), so a trusted entry found only there is no evidence: with the bootstrap trust write failed and the repository marked
  // untrusted in the user config, Codex falls back to that repository, skips AGENTS.md, and the launch must carry the block.
  it("a fresh launch whose only trust for its folder is in the folder's own .codex/config.toml carries the block", async () => {
    const cwd = "/repo/sub";
    const fs = mockFs({ "/spec/culture.md": "Team culture.", "/spec/SOP.md": "How work flows here.",
      [`${cwd}/AGENTS.md`]: cultureBlock("Team culture."),
      [`${HOME}/config.toml`]: 'projects = { "/repo" = { trust_level = "untrusted" } }\n',
      [`${cwd}/.codex/config.toml`]: `projects = { "${cwd}" = { trust_level = "trusted" } }\n` }) as CodexAdapterFsOps & { _store: Record<string, string> };
    // The attempt to add the folder's trust to the user config fails (other writes there go through).
    const write = fs.writeFile;
    fs.writeFile = (path: string, content: string) => {
      if (path === `${HOME}/config.toml` && content.includes(cwd)) throw new Error("EACCES: permission denied");
      write(path, content);
    };
    const tmux = mockTmux();
    const adapter = adapterFor(fs, tmux);
    const binding = { ...makeBinding(cwd), guidanceFile: null, guidanceLaunchInstructions: true } as NodeBinding;
    await adapter.project(plan([guidance("culture.md", "/spec/culture.md")]), binding);
    await adapter.deliverStartup([startupFile("SOP.md", "/spec/SOP.md")], binding);
    expect((await adapter.launchHarness(binding, { name: "dev-qa@test-rig" })).ok).toBe(true);
    expect(fs._store[`${HOME}/config.toml`]).not.toContain(cwd);
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes(` -C '${cwd}'`))!;
    const text = instructionsIn(sent);
    expect(text).toContain("How work flows here.");
    expect(text).toContain("Team culture.");
  });

  // The converse: the user config trusts the folder, so Codex enables the project's own layers, and an untrusted entry there
  // overrides the user config's (0.164.0 config loader; the effective config's project entry decides). Codex then skips AGENTS.md,
  // so the launch must carry the block: a project layer can't establish trust, but its untrusted entry still counts.
  it("a fresh launch whose folder the user config trusts but its own .codex/config.toml marks untrusted carries the block", async () => {
    const cwd = "/repo/sub";
    const fs = mockFs({ "/spec/culture.md": "Team culture.", "/spec/SOP.md": "How work flows here.",
      [`${cwd}/AGENTS.md`]: cultureBlock("Team culture."),
      [`${HOME}/config.toml`]: `[projects."/repo"]\ntrust_level = "trusted"\n\n[projects."${cwd}"]\ntrust_level = "trusted"\n`,
      [`${cwd}/.codex/config.toml`]: `projects = { "${cwd}" = { trust_level = "untrusted" } }\n` }) as CodexAdapterFsOps & { _store: Record<string, string> };
    const tmux = mockTmux();
    const adapter = adapterFor(fs, tmux);
    const binding = { ...makeBinding(cwd), guidanceFile: null, guidanceLaunchInstructions: true } as NodeBinding;
    await adapter.project(plan([guidance("culture.md", "/spec/culture.md")]), binding);
    await adapter.deliverStartup([startupFile("SOP.md", "/spec/SOP.md")], binding);
    expect((await adapter.launchHarness(binding, { name: "dev-qa@test-rig" })).ok).toBe(true);
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes(` -C '${cwd}'`))!;
    const text = instructionsIn(sent);
    expect(text).toContain("How work flows here.");
    expect(text).toContain("Team culture.");
  });

  // #4247: a launch wrapper runs after OpenRig's environment and can select another Codex home, whose config OpenRig doesn't
  // read, so a launch through one carries the block even when AGENTS.md holds it as its source reads.
  it("a fresh launch through a launch wrapper carries a block the seat's AGENTS.md holds", async () => {
    const fs = mockFs({ "/spec/culture.md": "Team culture.", "/spec/SOP.md": "How work flows here.",
      "/project/AGENTS.md": `# Ours\n\n${cultureBlock("Team culture.")}` }) as CodexAdapterFsOps & { _store: Record<string, string> };
    const tmux = mockTmux();
    const seatLaunchEnvironment = { command: vi.fn(async (_session: string, cmd: string, target: { launchWrapper?: readonly string[] }) =>
      `${(target.launchWrapper ?? []).map((a) => `'${a}'`).join(" ")} ${cmd}`) } as never;
    const adapter = new CodexRuntimeAdapter({
      tmux, fsOps: fs, codexHome: HOME, listProcesses: () => [], sleep: async () => {}, seatLaunchEnvironment,
      resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.164.0" }),
    });
    const binding = { ...makeBinding(), guidanceFile: null, guidanceLaunchInstructions: true,
      launchWrapper: ["/usr/bin/env", "CODEX_HOME=/other-home"] } as NodeBinding;
    await adapter.project(plan([guidance("culture.md", "/spec/culture.md")]), binding);
    await adapter.deliverStartup([startupFile("SOP.md", "/spec/SOP.md")], binding);
    expect((await adapter.launchHarness(binding, { name: "dev-qa@test-rig" })).ok).toBe(true);
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes(" -C '/project'"))!;
    expect(sent).toContain("'/usr/bin/env' 'CODEX_HOME=/other-home' ");
    const text = instructionsIn(sent);
    expect(text).toContain("How work flows here.");
    expect(text).toContain("Team culture.");
  });

  // A padded profile name is selected trimmed at launch (prepareLaunch), so its config layer is read under that same name: the
  // profile's project_doc_max_bytes keeps the block with the launch.
  it("a padded profile's config layer is read as the launch selects it, so its document setting keeps the block with the launch", async () => {
    const fs = mockFs({ "/spec/culture.md": "Team culture.", "/spec/SOP.md": "How work flows here.",
      "/project/AGENTS.md": `# Ours\n\n${cultureBlock("Team culture.")}`, [`${HOME}/limited.config.toml`]: "project_doc_max_bytes = 16\n" }) as CodexAdapterFsOps & { _store: Record<string, string> };
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux, fsOps: fs, codexHome: HOME, listProcesses: () => [], sleep: async () => {},
      resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.164.0" }),
      verifyProfilePreflight: async (profile) => ({ ok: true, profile }),
    });
    const binding = { ...makeBinding(), guidanceFile: null, guidanceLaunchInstructions: true, codexConfigProfile: " limited " } as NodeBinding;
    await adapter.project(plan([guidance("culture.md", "/spec/culture.md")]), binding);
    await adapter.deliverStartup([startupFile("SOP.md", "/spec/SOP.md")], binding);
    expect((await adapter.launchHarness(binding, { name: "dev-qa@test-rig" })).ok).toBe(true);
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes(" -C '/project'"))!;
    const text = instructionsIn(sent);
    expect(text).toContain("How work flows here.");
    expect(text).toContain("Team culture.");
  });

  // #4247: whether a block still goes with the launch is decided once the startup's refreshes are done. Here culture.md is
  // processed first, and a later #2456 refresh of team.md can grow the file past Codex's 32 KiB.
  const managedBlock = (id: string, body: string) => `<!-- BEGIN OpenRig MANAGED BLOCK: ${id} -->\n${body}\n<!-- END OpenRig MANAGED BLOCK: ${id} -->\n`;
  const bigTeam = "y".repeat(33 * 1024);
  it.each([
    ["team.md before culture.md, team.md refreshed past 32 KiB", true, true, managedBlock("team.md", "Old team.") + managedBlock("culture.md", "Team culture."), bigTeam],
    ["culture.md before team.md, team.md refreshed past 32 KiB", false, true, managedBlock("culture.md", "Team culture.") + managedBlock("team.md", "Old team."), bigTeam],
    ["team.md before culture.md, team.md refreshed and still small", false, false, managedBlock("team.md", "Old team.") + managedBlock("culture.md", "Team culture."), "New team."],
  ])("a fresh launch whose AGENTS.md holds %s: culture.md carried %s, team.md carried %s", async (_case, cultureCarried, teamCarried, agents, team) => {
    const fs = mockFs({ "/spec/culture.md": "Team culture.", "/spec/team.md": team, "/spec/SOP.md": "How work flows here.", "/project/AGENTS.md": agents }) as CodexAdapterFsOps & { _store: Record<string, string> };
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux, fsOps: fs, codexHome: HOME, listProcesses: () => [], sleep: async () => {},
      resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.164.0" }),
      managedBlockRecords: { get: () => undefined, set: () => {} },
    });
    const binding = { ...makeBinding(), guidanceFile: null, guidanceLaunchInstructions: true } as NodeBinding;
    await adapter.project(plan([guidance("culture.md", "/spec/culture.md"), guidance("team.md", "/spec/team.md")]), binding);
    await adapter.deliverStartup([startupFile("SOP.md", "/spec/SOP.md")], binding);
    expect(fs._store["/project/AGENTS.md"]).toContain(team);
    expect((await adapter.launchHarness(binding, { name: "dev-qa@test-rig" })).ok).toBe(true);
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes(" -C '/project'"))!;
    const text = instructionsIn(sent);
    expect(text).toContain("How work flows here.");
    expect(text?.includes("Team culture."), text).toBe(cultureCarried);
    expect(text?.includes(team), "team.md").toBe(teamCarried);
  });

  it("a resume with the choice carries the guidance as developer instructions and leaves the person's tracked AGENTS.md as it is", async () => {
    const own = "# Our repository\n\nRun the tests with make test.\n";
    const fs = mockFs({ "/spec/SOP.md": "How work flows here.", "/project/AGENTS.md": own }) as CodexAdapterFsOps & { _store: Record<string, string> };
    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: fs, codexHome: HOME, listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence,
      sleep: async () => {}, resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.164.0" }) });
    const binding = { ...makeBinding(), guidanceFile: null, guidanceLaunchInstructions: true } as NodeBinding;
    await adapter.project(plan([]), binding);
    await adapter.deliverStartup([{ ...startupFile("SOP.md", "/spec/SOP.md"), appliesOn: ["restore"] },
      { ...startupFile("gone.md", "/spec/gone.md"), required: false }], binding);
    expect(fs._store["/project/AGENTS.md"]).toBe(own);
    expect((await adapter.launchHarness(binding, { name: "dev-qa@test-rig", resumeToken: "sess-456" })).ok).toBe(true);
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes("sess-456"))!;
    // Still a resume of that conversation to the process-lineage readers, which read the codex process's own command line
    // (no shell quotes, and no `env CODEX_HOME=…` prefix).
    expect(codexCommandResumeToken(sent.replace(/^env \S+ /, "").replace(/'/g, ""))).toBe("sess-456");
    expect(sent.indexOf(" resume 'sess-456'")).toBeLessThan(sent.indexOf("developer_instructions="));
    expect(instructionsIn(sent)).toContain("How work flows here.");
    expect(fs._store["/project/AGENTS.md"]).toBe(own);
    // #3039: its record names what the launch sent, once; an optional file it couldn't read isn't in it.
    expect(adapter.launchGuidanceSent("r01-qa")).toEqual(["SOP.md"]);
    expect(adapter.launchGuidanceSent("r01-qa")).toBeUndefined();
  });

  it("a launch without the choice (a resume, a restore, an older Codex) sends no developer instructions and merges into AGENTS.md as before", async () => {
    const fs = mockFs({ "/spec/SOP.md": "How work flows here." }) as CodexAdapterFsOps & { _store: Record<string, string> };
    const tmux = mockTmux();
    const adapter = adapterFor(fs, tmux);
    await adapter.deliverStartup([startupFile("SOP.md", "/spec/SOP.md")], { ...makeBinding(), guidanceFile: null } as NodeBinding);
    expect(fs._store["/project/AGENTS.md"]).toContain("How work flows here.");
    await adapter.launchHarness({ ...makeBinding(), guidanceFile: null } as NodeBinding, { name: "dev-qa@test-rig" });
    const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string).find((call) => call.includes(" -C '/project'"))!;
    expect(sent).not.toContain("developer_instructions");
  });
});

describe("CodexRuntimeAdapter launch_wrapper", () => {
  it.each((["fresh", "fork", "resume", "recovery"] as const).flatMap((kind) => [[kind, false], [kind, true]] as const))("passes launchWrapper through seatCommand for %s (login shell kept: %s) and keeps unconfigured byte-identical", async (kind, loginShell) => {
    const tmux = mockTmux();
    const commandCalls: Array<{ session: string; cmd: string; target: unknown }> = [];
    const seatLaunchEnvironment = {
      command: vi.fn(async (session: string, cmd: string, target: { launchWrapper?: readonly string[] }) => {
        commandCalls.push({ session, cmd, target });
        const prefix = target.launchWrapper?.length ? target.launchWrapper.map((a) => `'${a}'`).join(" ") + " " : "";
        return `/usr/bin/env ${prefix}${cmd}`;
      }),
    } as never;
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      seatLaunchEnvironment,
      resolveGitAddDirs: async () => [],
      listProcesses: () => [],
      sleep: async () => {},
      ...(loginShell ? { codexLoginShell: () => true } : {}),
    });
    vi.spyOn(adapter as any, "dismissSkippableCodexUpdatePrompt").mockResolvedValue(undefined);
    vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
    vi.spyOn(adapter as any, "captureFreshThreadId").mockResolvedValue("fresh-thread");
    vi.spyOn(adapter as any, "captureVerifiedForkId").mockResolvedValue("forked-thread");

    const wrapper = ["codex-wrapper", "--seat", "target-seat", "--"];
    const binding = { ...makeBinding("/project"), launchGeneration: "gen-2", launchWrapper: wrapper } as NodeBinding;

    if (kind === "recovery") {
      const built = await adapter.buildResumeCommand(binding, { name: "r01-qa", resumeToken: "thread-recovery" });
      expect(built).toMatchObject({ ok: true });
      if (built.ok) {
        expect(built.command).toContain("'codex-wrapper' '--seat' 'target-seat' '--' codex ");
      }
    } else {
      const res = await adapter.launchHarness(binding, {
        name: "r01-qa",
        ...(kind === "resume" ? { resumeToken: "thread-resume" } : {}),
        ...(kind === "fork" ? { forkSource: { kind: "native_id", value: "parent-thread" } } : {}),
      });
      expect(res.ok).toBe(true);
      const sent = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]![1] as string;
      expect(sent).toContain("'codex-wrapper' '--seat' 'target-seat' '--' codex ");
    }

    expect(commandCalls).toHaveLength(1);
    // The wrapped command carries the non-login setting exactly once, or none when the login shell is kept.
    expect(commandCalls[0]!.cmd.split(codexNonLoginShellArg).length - 1).toBe(loginShell ? 0 : 1);
    expect(commandCalls[0]!.cmd).not.toContain(loginShell ? "allow_login_shell" : "allow_login_shell=true");
    expect(commandCalls[0]!.target).toEqual({
      codexCwd: "/project",
      nodeId: "n1",
      generation: "gen-2",
      runtime: "codex",
      launchWrapper: wrapper,
    });
    expect("launchShell" in (commandCalls[0]!.target as Record<string, unknown>)).toBe(false);
  });

  it("forwards launchShell from buildResumeCommand to seatCommand and returns ok:false when seatCommand throws under launchShell", async () => {
    const tmux = mockTmux();
    const commandCalls: Array<{ session: string; cmd: string; target: Record<string, unknown> }> = [];
    let shouldThrow = false;
    const seatLaunchEnvironment = {
      command: vi.fn(async (session: string, cmd: string, target: Record<string, unknown>) => {
        commandCalls.push({ session, cmd, target });
        if (shouldThrow) throw new Error("launch_wrapper unavailable; no agent started.");
        return `/usr/bin/env 'codex-wrapper' '--' ${cmd}`;
      }),
    } as never;
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      seatLaunchEnvironment,
      resolveGitAddDirs: async () => [],
      listProcesses: () => [],
      sleep: async () => {},
    });
    const wrapper = ["codex-wrapper", "--"];
    const binding = { ...makeBinding("/project"), launchGeneration: "gen-2", launchWrapper: wrapper } as NodeBinding;

    const okRes = await adapter.buildResumeCommand(binding, { name: "r01-qa", resumeToken: "thread-1", launchShell: "/bin/bash" });
    expect(okRes).toMatchObject({ ok: true });
    expect(commandCalls[0]!.target).toEqual({
      codexCwd: "/project",
      nodeId: "n1",
      generation: "gen-2",
      runtime: "codex",
      launchWrapper: wrapper,
      launchShell: "/bin/bash",
    });

    shouldThrow = true;
    const failRes = await adapter.buildResumeCommand(binding, { name: "r01-qa", resumeToken: "thread-1", launchShell: "fish" });
    expect(failRes).toEqual({
      ok: false,
      error: "launch_wrapper unavailable; no agent started.",
    });
  });

  it("refuses fresh, fork, resume and buildResumeCommand when launchWrapper is selected but seatLaunchEnvironment is absent", async () => {
    const tmux = mockTmux();
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: mockFs(),
      resolveGitAddDirs: async () => [],
      listProcesses: () => [],
      sleep: async () => {},
    });
    const binding = { ...makeBinding("/project"), launchWrapper: ["codex-wrapper", "--"] } as NodeBinding;

    expect(await adapter.launchHarness(binding, { name: "r01-qa" })).toEqual({
      ok: false,
      error: "launch_wrapper support unavailable; no agent started.",
    });
    expect(await adapter.launchHarness(binding, { name: "r01-qa", resumeToken: "thread-1" })).toEqual({
      ok: false,
      error: "launch_wrapper support unavailable; no agent started.",
    });
    expect(await adapter.launchHarness(binding, { name: "r01-qa", forkSource: { kind: "native_id", value: "parent-1" } })).toEqual({
      ok: false,
      error: "launch_wrapper support unavailable; no agent started.",
    });
    expect(await adapter.buildResumeCommand(binding, { name: "r01-qa", resumeToken: "thread-1" })).toEqual({
      ok: false,
      error: "launch_wrapper support unavailable; no agent started.",
    });
    expect(tmux.sendText).not.toHaveBeenCalled();
  });
});
