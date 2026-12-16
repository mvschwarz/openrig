import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { provenCodexResume } from "./helpers/codex-resume-proof.js";
import { closeComposedDaemon } from "./helpers/close-composed-daemon.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";

// mvschwarz/openrig#5016: Codex CLI >= 0.178.0 preserves each thread's workspace roots on resume
// and refuses to start (`Error: Cannot confirm --add-dir in the current workspace before resuming.`)
// when `--add-dir` is passed to `codex resume`. Fresh launches (and resumes on older Codex < 0.178.0)
// still require `--add-dir`.

const WORKSPACE_ROOT = "/team/workspace";
const QUEUE_STATE_ROOT = "/shared/rigs/demo/state/dev";
const GIT_DIR_ROOT = "/repo/.git";
const SEAT_FOLDER_ROOT = "/topology/rigs/demo/seats/dev-impl";
const ALL_ADD_DIRS = [WORKSPACE_ROOT, QUEUE_STATE_ROOT, GIT_DIR_ROOT, SEAT_FOLDER_ROOT];

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-5016-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeFakeCodexBin(binDir: string, version: string): string {
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = nodePath.join(binDir, "codex");
  fs.writeFileSync(
    binPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then',
      `  echo "codex-cli ${version}"`,
      "  exit 0",
      "fi",
      'if [ "$1" = "--help" ]; then',
      '  cat <<\'EOF\'',
      "Codex CLI",
      "",
      "Usage: codex [OPTIONS] [PROMPT]",
      "       codex [OPTIONS] <COMMAND> [ARGS]",
      "",
      "Options:",
      "      --no-daemon      Run without the shared background server",
      "EOF",
      "  exit 0",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return binPath;
}

function createFakeCodexPath(version: string): string {
  const binDir = nodePath.join(tmpDir, `bin-${version}`);
  writeFakeCodexBin(binDir, version);
  return `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`;
}

function makeTmux(panePidOverride?: () => Promise<number | null>): {
  tmux: TmuxAdapter;
  sentCommands: () => string[];
} {
  const sendText = vi.fn(async () => ({ ok: true as const }));
  const tmux = mockShellCommand({
    sendText,
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => "codex"),
    capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.178.0)\n› Ask Codex to do anything"),
    getPanePid: panePidOverride ?? vi.fn(async () => null),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => []),
  } as unknown as TmuxAdapter);
  return {
    tmux,
    sentCommands: () => sendText.mock.calls.map((call) => String((call as unknown[])[1])),
  };
}

function makeFsOps(): CodexAdapterFsOps {
  return {
    readFile: (p: string) => {
      throw new Error(`Not found: ${p}`);
    },
    writeFile: () => {},
    exists: () => false,
    mkdirp: () => {},
    listFiles: () => [],
  };
}

function makeBinding(): NodeBinding {
  return {
    id: "b1",
    nodeId: "n1",
    tmuxSession: "dev-impl@demo",
    tmuxWindow: null,
    tmuxPane: null,
    cmuxWorkspace: null,
    cmuxSurface: null,
    updatedAt: "",
    cwd: "/repo",
    teamPermissionDefault: true,
  };
}

function makeAdapter(codexVersion: string, resumeToken?: string) {
  const proof = resumeToken ? provenCodexResume(resumeToken) : undefined;
  const { tmux, sentCommands } = makeTmux(proof?.getPanePid);
  const adapter = new CodexRuntimeAdapter({
    tmux,
    fsOps: makeFsOps(),
    sleep: async () => {},
    launchPath: createFakeCodexPath(codexVersion),
    listProcesses: proof ? proof.listProcesses : () => [],
    ...(proof ? { readResumeEvidence: proof.readResumeEvidence } : {}),
    resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion }),
    resolveGitAddDirs: async () => [GIT_DIR_ROOT],
    prepareSeatFolder: () => SEAT_FOLDER_ROOT,
    prepareTeamWorkspace: () => [WORKSPACE_ROOT, QUEUE_STATE_ROOT],
  });
  return { adapter, sentCommands };
}

describe("mvschwarz/openrig#5016: Codex >= 0.178.0 resume must not pass --add-dir", () => {
  it("omits --add-dir on managed resume for Codex 0.178.0", async () => {
    const { adapter, sentCommands } = makeAdapter("0.178.0", "thread-1");
    const result = await adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      resumeToken: "thread-1",
    });

    expect(result.ok).toBe(true);
    const commands = sentCommands();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("resume 'thread-1'");
    expect(commands[0]).not.toContain("--add-dir");
  });

  it("omits --add-dir on in-place restart resume command for Codex 0.178.0", async () => {
    const { adapter } = makeAdapter("0.178.0");
    const built = await adapter.buildResumeCommand(makeBinding(), {
      name: "dev-impl@demo",
      resumeToken: "thread-1",
      running: {
        networkOverride: false,
        daemonOptOut: true,
        nonLoginShell: true,
        addDirs: ALL_ADD_DIRS,
      },
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.core).toContain("resume 'thread-1'");
    expect(built.core).not.toContain("--add-dir");
    expect(built.command).not.toContain("--add-dir");
  });

  it("still passes --add-dir on fresh launch for Codex 0.178.0", async () => {
    const { adapter, sentCommands } = makeAdapter("0.178.0");
    const result = await adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
    });

    expect(result.ok).toBe(true);
    const commands = sentCommands();
    expect(commands).toHaveLength(1);
    for (const dir of ALL_ADD_DIRS) {
      expect(commands[0]).toContain(`--add-dir '${dir}'`);
    }
  });

  it("still passes --add-dir on resume for Codex 0.177.4", async () => {
    const { adapter, sentCommands } = makeAdapter("0.177.4", "thread-1");
    const result = await adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      resumeToken: "thread-1",
    });

    expect(result.ok).toBe(true);
    const commands = sentCommands();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("resume 'thread-1'");
    for (const dir of ALL_ADD_DIRS) {
      expect(commands[0]).toContain(`--add-dir '${dir}'`);
    }
  });

  it("omits --add-dir on CodexResumeAdapter restore for Codex 0.178.0 while still preparing dirs", async () => {
    const prepareTeamWorkspace = vi.fn(() => [WORKSPACE_ROOT, QUEUE_STATE_ROOT]);
    const prepareSeatFolder = vi.fn(() => SEAT_FOLDER_ROOT);
    const resolveGitAddDirs = vi.fn(async () => [GIT_DIR_ROOT]);
    const { tmux, sentCommands } = makeTmux();
    const resume = new CodexResumeAdapter(tmux, {
      codexVersion: async () => "0.178.0",
      prepareTeamWorkspace,
      prepareSeatFolder,
      resolveGitAddDirs,
      pollMs: 1,
      maxWaitMs: 1,
      sleep: async () => {},
      listProcesses: () => [],
    });

    const result = await resume.resume(
      "dev-impl@demo",
      "codex_id",
      "thread-1",
      "/repo",
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );

    expect(result.ok).toBe(true);
    expect(prepareTeamWorkspace).toHaveBeenCalledTimes(1);
    expect(prepareSeatFolder).toHaveBeenCalledTimes(1);
    expect(resolveGitAddDirs).toHaveBeenCalledTimes(1);
    const commands = sentCommands();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("resume 'thread-1'");
    expect(commands[0]).not.toContain("--add-dir");
  });

  it("still passes --add-dir on CodexResumeAdapter restore for Codex 0.177.4", async () => {
    const { tmux, sentCommands } = makeTmux();
    const resume = new CodexResumeAdapter(tmux, {
      codexVersion: async () => "0.177.4",
      prepareTeamWorkspace: () => [WORKSPACE_ROOT, QUEUE_STATE_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      pollMs: 1,
      maxWaitMs: 1,
      sleep: async () => {},
      listProcesses: () => [],
    });

    const result = await resume.resume(
      "dev-impl@demo",
      "codex_id",
      "thread-1",
      "/repo",
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );

    expect(result.ok).toBe(true);
    const commands = sentCommands();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("resume 'thread-1'");
    for (const dir of ALL_ADD_DIRS) {
      expect(commands[0]).toContain(`--add-dir '${dir}'`);
    }
  });
});

describe("mvschwarz/openrig#5016: daemon startup refreshes cached Codex version before resume", () => {
  async function startDaemonWithCodex(version: string, dbPath: string) {
    const home = nodePath.join(tmpDir, "home");
    const codexHome = nodePath.join(tmpDir, "codex-home");
    const binDir = nodePath.join(tmpDir, "bin");
    const cwd = nodePath.join(tmpDir, "repo");
    const openrigHome = nodePath.join(tmpDir, "instance");
    for (const dir of [home, codexHome, binDir, cwd, openrigHome]) fs.mkdirSync(dir, { recursive: true });
    writeFakeCodexBin(binDir, version);

    vi.resetModules();
    vi.spyOn(os, "homedir").mockReturnValue(home);
    vi.stubEnv("PATH", `${binDir}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`);
    vi.stubEnv("HOME", home);
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("OPENRIG_HOME", openrigHome);
    vi.stubEnv("OPENRIG_DB", dbPath);
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    vi.stubEnv("OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED", "false");
    vi.stubEnv("OPENRIG_URL", undefined);
    vi.stubEnv("OPENRIG_PORT", undefined);

    const { createDaemon } = await import("../src/startup.js");
    const daemon = await createDaemon({ dbPath });
    return { daemon, binDir, cwd };
  }

  function spyResumeTmux(codexResume: CodexResumeAdapter) {
    const sent: string[] = [];
    const tmux = (codexResume as unknown as { tmux: TmuxAdapter }).tmux;
    vi.spyOn(tmux, "getSessionEnv").mockResolvedValue(undefined);
    vi.spyOn(tmux, "sendShellCommand").mockImplementation(async (_target: string, command: string) => {
      sent.push(command);
      return { ok: true };
    });
    vi.spyOn(codexResume as unknown as { verifyResume: () => Promise<{ ok: true }> }, "verifyResume").mockResolvedValue({ ok: true });
    return sent;
  }

  it("refreshes a stale 0.177.4 runtime_verifications row when Codex was upgraded to 0.178.0 before daemon restart", async () => {
    const dbPath = nodePath.join(tmpDir, "instance.sqlite");
    const first = await startDaemonWithCodex("0.177.4", dbPath);
    try {
      first.daemon.db.prepare(
        "INSERT INTO runtime_verifications (id, runtime, version, capabilities_json, verified_at, status, error) VALUES ('rv-1', 'codex', '0.177.4', NULL, '2026-01-01T00:00:00.000Z', 'verified', NULL)",
      ).run();
    } finally {
      await closeComposedDaemon(first.daemon);
    }

    // Upgrade Codex to 0.178.0 without running bootstrap VERIFY_RUNTIMES; restart daemon on the same DB.
    const second = await startDaemonWithCodex("0.178.0", dbPath);
    try {
      const codexResume = (second.daemon.deps.restoreOrchestrator as unknown as { codexResume: CodexResumeAdapter }).codexResume;
      const sent = spyResumeTmux(codexResume);
      const resumed = await codexResume.resume(
        "dev-impl@demo",
        "codex_id",
        "thread-1",
        second.cwd,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );
      expect(resumed.ok).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("resume 'thread-1'");
      expect(sent[0]).not.toContain("--add-dir");

      const codexAdapter = second.daemon.deps.runtimeAdapters!.codex as CodexRuntimeAdapter;
      const built = await codexAdapter.buildResumeCommand(
        { ...makeBinding(), cwd: second.cwd },
        {
          name: "dev-impl@demo",
          resumeToken: "thread-1",
          running: {
            networkOverride: false,
            daemonOptOut: true,
            nonLoginShell: true,
            addDirs: ALL_ADD_DIRS,
          },
          preview: true,
        },
      );
      expect(built.ok).toBe(true);
      if (built.ok) expect(built.command).not.toContain("--add-dir");

      const row = second.daemon.db.prepare("SELECT version FROM runtime_verifications WHERE runtime = 'codex'").get() as { version: string | null } | undefined;
      expect(row?.version).toBe("0.178.0");
    } finally {
      await closeComposedDaemon(second.daemon);
    }
  }, 60000);

  it("picks up an in-place Codex upgrade from 0.177.4 to 0.178.0 across repeated resumes in one daemon", async () => {
    const dbPath = nodePath.join(tmpDir, "live-upgrade.sqlite");
    const { daemon, binDir, cwd } = await startDaemonWithCodex("0.177.4", dbPath);
    try {
      const codexResume = (daemon.deps.restoreOrchestrator as unknown as { codexResume: CodexResumeAdapter }).codexResume;
      const sent = spyResumeTmux(codexResume);

      const beforeUpgrade = await codexResume.resume(
        "dev-impl@demo",
        "codex_id",
        "thread-1",
        cwd,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );
      expect(beforeUpgrade.ok).toBe(true);
      expect(sent[0]).toContain("--add-dir");

      // Upgrade the Codex binary while the daemon stays running (populates runtime_verifications = 0.177.4 earlier).
      writeFakeCodexBin(binDir, "0.178.0");

      const afterUpgrade = await codexResume.resume(
        "dev-impl@demo",
        "codex_id",
        "thread-1",
        cwd,
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );
      expect(afterUpgrade.ok).toBe(true);
      expect(sent[1]).toContain("resume 'thread-1'");
      expect(sent[1]).not.toContain("--add-dir");
    } finally {
      await closeComposedDaemon(daemon);
    }
  }, 60000);
});
