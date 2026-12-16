import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { provenCodexResume } from "./helpers/codex-resume-proof.js";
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
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createFakeCodexPath(version: string): string {
  const binDir = nodePath.join(tmpDir, `bin-${version}`);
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
