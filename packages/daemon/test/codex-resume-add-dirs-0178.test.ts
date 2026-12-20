import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { buildProbeEnv, createCodexVersionDetector, probeCodexVersion } from "../src/domain/codex-version.js";
import { inspectCodexThreadSavedPolicy, inspectCodexThreadSavedRoots } from "../src/domain/codex-thread-roots.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { validateCodexMemberPermissions } from "../src/domain/codex-member-permissions.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { CodexInPlaceRestart } from "../src/domain/seat-restart-in-place.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SuccessorSessionLauncher } from "../src/domain/successor-session-launcher.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { provenCodexResume } from "./helpers/codex-resume-proof.js";
import { closeComposedDaemon } from "./helpers/close-composed-daemon.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { createFullTestDb } from "./helpers/test-app.js";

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

function makeAdapter(
  codexVersion: string | undefined,
  resumeToken?: string,
  extra: Partial<ConstructorParameters<typeof CodexRuntimeAdapter>[0]> = {},
) {
  const proof = resumeToken ? provenCodexResume(resumeToken) : undefined;
  const { tmux, sentCommands } = makeTmux(proof?.getPanePid);
  const adapter = new CodexRuntimeAdapter({
    tmux,
    fsOps: makeFsOps(),
    sleep: async () => {},
    launchPath: createFakeCodexPath(codexVersion ?? "unknown"),
    listProcesses: proof ? proof.listProcesses : () => [],
    ...(proof ? { readResumeEvidence: proof.readResumeEvidence } : {}),
    resolveManagedConfigSettings: async () => ({ enabled: false, ...(codexVersion !== undefined ? { codexVersion } : {}) }),
    resolveGitAddDirs: async () => [GIT_DIR_ROOT],
    prepareSeatFolder: () => SEAT_FOLDER_ROOT,
    prepareTeamWorkspace: () => [WORKSPACE_ROOT, QUEUE_STATE_ROOT],
    ...extra,
  });
  return { adapter, sentCommands };
}

function writeRollout(
  codexHome: string,
  threadId: string,
  sessionMetaPayload: Record<string, unknown>,
  opts: { registerSqlite?: boolean; sqliteRoots?: string | null; cwd?: string } = {},
): string {
  const dir = nodePath.join(codexHome, "sessions", "2026", "04", "01");
  fs.mkdirSync(dir, { recursive: true });
  const rolloutPath = nodePath.join(dir, `rollout-2026-04-01T00-00-00-${threadId}.jsonl`);
  fs.writeFileSync(
    rolloutPath,
    JSON.stringify({ type: "session_meta", payload: { id: threadId, ...sessionMetaPayload } }) + "\n",
  );
  if (opts.registerSqlite) {
    const db = new Database(nodePath.join(codexHome, "state_5.sqlite"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT, cwd TEXT, runtime_workspace_roots TEXT)");
      db.prepare("INSERT OR REPLACE INTO threads (id, source, rollout_path, cwd, runtime_workspace_roots) VALUES (?, 'cli', ?, ?, ?)")
        .run(threadId, rolloutPath, opts.cwd ?? null, opts.sqliteRoots ?? null);
    } finally {
      db.close();
    }
  }
  return rolloutPath;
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

  it("omits both --add-dir and network_access=true on fork for Codex 0.178.0 while keeping both on 0.177.4", async () => {
    const readNetworkDefault0178 = vi.fn(async () => ({ apply: true as const, elapsedMs: 0 }));
    const v0178 = makeAdapter("0.178.0", undefined, { readNetworkDefault: readNetworkDefault0178 });
    const fork0178 = await v0178.adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      forkSource: { kind: "native_id", value: "parent-thread", pendingIdAllowed: true },
    });
    expect(fork0178.ok).toBe(true);
    expect(readNetworkDefault0178).not.toHaveBeenCalled();
    const cmd0178 = v0178.sentCommands()[0]!;
    expect(cmd0178).toContain(" fork 'parent-thread'");
    expect(cmd0178).not.toContain("--add-dir");
    expect(cmd0178).not.toContain("sandbox_workspace_write.network_access=true");

    const readNetworkDefault0177 = vi.fn(async () => ({ apply: true as const, elapsedMs: 0 }));
    const v0177 = makeAdapter("0.177.4", undefined, { readNetworkDefault: readNetworkDefault0177 });
    const fork0177 = await v0177.adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      forkSource: { kind: "native_id", value: "parent-thread", pendingIdAllowed: true },
    });
    expect(fork0177.ok).toBe(true);
    expect(readNetworkDefault0177).toHaveBeenCalledTimes(1);
    const cmd0177 = v0177.sentCommands()[0]!;
    expect(cmd0177).toContain(" fork ");
    expect(cmd0177).toContain("sandbox_workspace_write.network_access=true");
    for (const dir of ALL_ADD_DIRS) {
      expect(cmd0177).toContain(`--add-dir '${dir}'`);
    }
  });
});

describe("mvschwarz/openrig#5016: seat-scoped Codex version resolution (PATH, CODEX_HOME, launch_wrapper)", () => {
  function setupSeatLaunchEnv(opts: { seatBinDir: string; openrigHome: string; codexHome?: string }) {
    fs.mkdirSync(opts.openrigHome, { recursive: true });
    const cliPath = nodePath.join(tmpDir, "fake-rig");
    fs.writeFileSync(cliPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const tmux = mockShellCommand({
      getPaneCommand: vi.fn(async () => "bash"),
      getSessionEnv: vi.fn(async (session: string, key: string) => (
        key === "OPENRIG_NODE_ID" ? (session === "dev-b@demo" ? "n-b" : "n-a")
          : key === "OPENRIG_SESSION_NAME" ? session
          : key === "OPENRIG_RUNTIME" ? "codex"
          : "gen-1"
      )),
      sendText: vi.fn(async () => ({ ok: true as const })),
      sendKeys: vi.fn(async () => ({ ok: true as const })),
      hasSession: vi.fn(async () => true),
      capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.178.0)\n› Ask Codex to do anything"),
      getPanePid: vi.fn(async () => null),
    } as unknown as TmuxAdapter);
    const env = new SeatLaunchEnvironment(
      tmux,
      {
        PATH: `${opts.seatBinDir}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`,
        OPENRIG_HOME: opts.openrigHome,
        ...(opts.codexHome ? { CODEX_HOME: opts.codexHome } : {}),
      },
      tmpDir,
      cliPath,
      opts.codexHome,
    );
    return { env, tmux };
  }

  it("resolves version from the seat's PATH, CODEX_HOME, and launchWrapper rather than daemon env", async () => {
    const daemonBin = nodePath.join(tmpDir, "daemon-bin");
    const seatBin = nodePath.join(tmpDir, "seat-bin");
    const seatHomeA = nodePath.join(tmpDir, "seat-home-a");
    const seatHomeB = nodePath.join(tmpDir, "seat-home-b");
    const cwd = nodePath.join(tmpDir, "seat-cwd");
    for (const dir of [daemonBin, seatBin, seatHomeA, seatHomeB, cwd]) fs.mkdirSync(dir, { recursive: true });

    // Daemon PATH has 0.177.4; seat PATH binary answers 0.178.0 only for seatHomeA (or when WRAPPER_VER=0.178.0).
    writeFakeCodexBin(daemonBin, "0.177.4");
    vi.stubEnv("PATH", `${daemonBin}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`);
    const seatCodex = nodePath.join(seatBin, "codex");
    fs.writeFileSync(
      seatCodex,
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then',
        `  if [ "$CODEX_HOME" = "${seatHomeA}" ] || [ "$WRAPPER_VER" = "0.178.0" ]; then`,
        '    echo "codex-cli 0.178.0"',
        "  else",
        '    echo "codex-cli 0.177.4"',
        "  fi",
        "  exit 0",
        "fi",
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    const wrapperScript = nodePath.join(seatBin, "ver-wrapper");
    fs.writeFileSync(
      wrapperScript,
      [
        "#!/bin/sh",
        "export WRAPPER_VER=0.178.0",
        'exec "$@"',
      ].join("\n"),
      { mode: 0o755 },
    );

    const { env, tmux } = setupSeatLaunchEnv({ seatBinDir: seatBin, openrigHome: nodePath.join(tmpDir, "openrig") });
    const detectCodexVersion = createCodexVersionDetector({ seatLaunchEnvironment: env });

    // 1. CODEX_HOME distinguishes seat A (0.178.0) vs seat B (0.177.4) on the same binary.
    const proof = provenCodexResume("thread-1");
    const adapter = new CodexRuntimeAdapter({
      tmux: makeTmux(proof.getPanePid).tmux,
      fsOps: makeFsOps(),
      sleep: async () => {},
      seatLaunchEnvironment: env,
      detectCodexVersion,
      seatHome: (nodeId) => (nodeId === "n-a" ? seatHomeA : seatHomeB),
      listProcesses: proof.listProcesses,
      readResumeEvidence: proof.readResumeEvidence,
      resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
    });

    const seatABuilt = await adapter.buildResumeCommand(
      { ...makeBinding(), tmuxSession: "dev-a@demo", nodeId: "n-a", cwd },
      { name: "dev-a@demo", resumeToken: "thread-1", running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: ALL_ADD_DIRS } },
    );
    expect(seatABuilt.ok).toBe(true);
    if (seatABuilt.ok) expect(seatABuilt.core).not.toContain("--add-dir");

    const seatBBuilt = await adapter.buildResumeCommand(
      { ...makeBinding(), tmuxSession: "dev-b@demo", nodeId: "n-b", cwd },
      { name: "dev-b@demo", resumeToken: "thread-1", running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: ALL_ADD_DIRS } },
    );
    expect(seatBBuilt.ok).toBe(true);
    if (seatBBuilt.ok) expect(seatBBuilt.core).toContain("--add-dir");

    // 2. launch_wrapper selects 0.178.0 even on seatHomeB (where unwrapped is 0.177.4).
    const wrappedBuilt = await adapter.buildResumeCommand(
      { ...makeBinding(), tmuxSession: "dev-b@demo", nodeId: "n-b", cwd, launchWrapper: ["ver-wrapper"] },
      { name: "dev-b@demo", resumeToken: "thread-1", running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: ALL_ADD_DIRS }, launchShell: "bash" },
    );
    expect(wrappedBuilt.ok).toBe(true);
    if (wrappedBuilt.ok) expect(wrappedBuilt.core).not.toContain("--add-dir");

    // 3. CodexResumeAdapter also uses seat CODEX_HOME and launchWrapper to resolve version.
    const { tmux: resumeTmux, sentCommands: resumeSent } = makeTmux();
    const resume = new CodexResumeAdapter(resumeTmux, {
      seatLaunchEnvironment: env,
      codexVersion: (seat) => detectCodexVersion(seat ?? {}),
      resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      pollMs: 1,
      maxWaitMs: 1,
      sleep: async () => {},
      listProcesses: () => [],
    });
    const wrappedResume = await resume.resume(
      "dev-b@demo",
      "codex_id",
      "thread-1",
      cwd,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      seatHomeB,
      undefined,
      undefined,
      ["ver-wrapper"],
    );
    expect(wrappedResume.ok).toBe(true);
    expect(resumeSent()[0]).not.toContain("--add-dir");

    // 4. CodexResumeAdapter looks up seatLaunchEnvironment.accountHome(nodeId, "codex") when accountHome is omitted.
    const accountHome = nodePath.join(tmpDir, "account-home");
    writeRollout(accountHome, "thread-acc", { cwd, runtime_workspace_roots: [cwd] });
    const envWithAccount = new SeatLaunchEnvironment(
      tmux,
      {
        PATH: `${seatBin}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`,
        OPENRIG_HOME: nodePath.join(tmpDir, "openrig"),
      },
      tmpDir,
      nodePath.join(tmpDir, "fake-rig"),
      undefined,
      "posix",
      (nodeId, runtime) => (nodeId === "n-a" && runtime === "codex" ? accountHome : undefined),
    );
    const seenHomes: Array<string | undefined> = [];
    const { tmux: accTmux, sentCommands: accSent } = makeTmux();
    const accResume = new CodexResumeAdapter(accTmux, {
      seatLaunchEnvironment: envWithAccount,
      codexHome: seatHomeB,
      codexVersion: async (seat) => {
        seenHomes.push(seat?.codexHome);
        return "0.178.0";
      },
      resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      pollMs: 1,
      maxWaitMs: 1,
      sleep: async () => {},
      listProcesses: () => [],
    });
    const accResumed = await accResume.resume(
      "dev-a@demo",
      "codex_id",
      "thread-acc",
      cwd,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "n-a",
    );
    expect(accResumed.ok).toBe(true);
    expect(seenHomes).toEqual([accountHome]);
    expect(accSent()[0]).not.toContain("--add-dir");
    if (accResumed.ok) {
      // Missing GIT_DIR_ROOT & SEAT_FOLDER_ROOT read from accountHome's rollout (not unavailable).
      expect(accResumed.warnings).toEqual([
        expect.stringContaining("saved runtime_workspace_roots does not include"),
      ]);
      expect(accResumed.warnings![0]).toContain(GIT_DIR_ROOT);
      expect(accResumed.warnings![0]).toContain(SEAT_FOLDER_ROOT);
    }

    // 5. codexProbeContext() returns "linux" for posix launchPlatform regardless of host process.platform,
    //    and buildProbeEnv scrubs daemon credentials + deletes mixed-case Path on Windows.
    expect(envWithAccount.codexProbeContext().platform).toBe("linux");

    vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "proc-auth-secret");
    vi.stubEnv("OPENRIG_ACTIVITY_HOOK_TOKEN", "proc-hook-secret");
    const scrubbedEnv = buildProbeEnv(
      {
        PATH: "/seat/bin",
        Path: "C:\\stale\\bin",
        HOME: "/seat/home",
        OPENRIG_AUTH_BEARER_TOKEN: "base-auth-secret",
        OPENRIG_TERMINAL_BEARER_TOKEN: "base-term-secret",
        OPENRIG_ACTIVITY_HOOK_TOKEN: "base-hook-secret",
        SLACK_BOT_TOKEN: "xoxb-secret",
      },
      "C:\\seat\\bin",
      accountHome,
      "win32",
    );
    expect(scrubbedEnv.OPENRIG_AUTH_BEARER_TOKEN).toBeUndefined();
    expect(scrubbedEnv.OPENRIG_TERMINAL_BEARER_TOKEN).toBeUndefined();
    expect(scrubbedEnv.OPENRIG_ACTIVITY_HOOK_TOKEN).toBeUndefined();
    expect(scrubbedEnv.SLACK_BOT_TOKEN).toBeUndefined();
    expect(scrubbedEnv.Path).toBeUndefined();
    expect(scrubbedEnv.PATH).toBe("C:\\seat\\bin");
    expect(scrubbedEnv.CODEX_HOME).toBe(accountHome);
    expect(scrubbedEnv.HOME).toBe("/seat/home");

    // Verify spawned codex --version / launchWrapper never receives daemon credentials from process.env or baseEnv.
    const leakedFile = nodePath.join(tmpDir, "probed-env.txt");
    const envCheckBin = nodePath.join(tmpDir, "env-check-bin");
    fs.mkdirSync(envCheckBin, { recursive: true });
    fs.writeFileSync(
      nodePath.join(envCheckBin, "codex"),
      [
        "#!/bin/sh",
        `printf 'AUTH=%s\\nTERM=%s\\nHOOK=%s\\nSLACK=%s\\n' "$OPENRIG_AUTH_BEARER_TOKEN" "$OPENRIG_TERMINAL_BEARER_TOKEN" "$OPENRIG_ACTIVITY_HOOK_TOKEN" "$SLACK_BOT_TOKEN" > ${JSON.stringify(leakedFile)}`,
        'echo "codex-cli 0.178.0"',
      ].join("\n"),
      { mode: 0o755 },
    );
    const { tmux: credTmux } = setupSeatLaunchEnv({ seatBinDir: envCheckBin, openrigHome: nodePath.join(tmpDir, "openrig-cred") });
    const credDetector = createCodexVersionDetector({
      seatLaunchEnvironment: new SeatLaunchEnvironment(
        credTmux,
        {
          PATH: `${envCheckBin}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`,
          OPENRIG_HOME: nodePath.join(tmpDir, "openrig-cred"),
          OPENRIG_AUTH_BEARER_TOKEN: "launch-auth-secret",
          OPENRIG_TERMINAL_BEARER_TOKEN: "launch-term-secret",
          OPENRIG_ACTIVITY_HOOK_TOKEN: "launch-hook-secret",
          SLACK_BOT_TOKEN: "launch-slack-secret",
        },
        tmpDir,
      ),
    });
    const credProbe = await credDetector({ cwd });
    expect(credProbe).toEqual({ value: "0.178.0" });
    expect(fs.readFileSync(leakedFile, "utf8")).toBe("AUTH=\nTERM=\nHOOK=\nSLACK=\n");
  });
});

describe("mvschwarz/openrig#5016: saved thread root comparison and unknown-version warnings", () => {
  it("reports no missing-roots warning when saved runtime_workspace_roots covers all expected roots", async () => {
    const codexHome = nodePath.join(tmpDir, "codex-home");
    const cwd = nodePath.join(tmpDir, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    writeRollout(codexHome, "thread-1", {
      cwd,
      runtime_workspace_roots: [cwd, ...ALL_ADD_DIRS],
    });

    const { adapter, sentCommands } = makeAdapter("0.178.0", "thread-1", { codexHome });
    const result = await adapter.launchHarness({ ...makeBinding(), cwd }, {
      name: "dev-impl@demo",
      resumeToken: "thread-1",
    });
    expect(result.ok).toBe(true);
    expect(sentCommands()[0]).not.toContain("--add-dir");
    if (result.ok) expect(result.warnings).toBeUndefined();
  });

  it("treats missing root metadata as falling back to cwd and reports omitted roots (seat folder, linked worktree git dir)", async () => {
    const codexHome = nodePath.join(tmpDir, "codex-home");
    const worktreeCwd = nodePath.join(tmpDir, "worktree");
    const worktreeGitDir = nodePath.join(tmpDir, "main-repo/.git/worktrees/wt1");
    const commonGitDir = nodePath.join(tmpDir, "main-repo/.git");
    fs.mkdirSync(worktreeCwd, { recursive: true });
    // Missing runtime_workspace_roots metadata -> Codex 0.178.0 falls back to [worktreeCwd].
    writeRollout(codexHome, "thread-missing-meta", { cwd: worktreeCwd }, { registerSqlite: true, cwd: worktreeCwd });

    const { adapter } = makeAdapter("0.178.0", "thread-missing-meta", {
      codexHome,
      resolveGitAddDirs: async () => [worktreeGitDir, commonGitDir],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      prepareTeamWorkspace: undefined,
    });
    const result = await adapter.launchHarness({ ...makeBinding(), cwd: worktreeCwd, teamPermissionDefault: false }, {
      name: "dev-impl@demo",
      resumeToken: "thread-missing-meta",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.warnings).toEqual([
        expect.stringContaining("falls back to"),
      ]);
      expect(result.warnings![0]).toContain(worktreeGitDir);
      expect(result.warnings![0]).toContain(commonGitDir);
      expect(result.warnings![0]).toContain(SEAT_FOLDER_ROOT);
    }

    // Even when cwd itself is in expectedRoots, missing metadata covers cwd and reports only the omitted roots.
    const { tmux, sentCommands } = makeTmux();
    const resume = new CodexResumeAdapter(tmux, {
      codexHome,
      codexVersion: async () => "0.178.0",
      resolveGitAddDirs: async () => [worktreeGitDir],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      prepareTeamWorkspace: () => [worktreeCwd],
      pollMs: 1,
      maxWaitMs: 1,
      sleep: async () => {},
      listProcesses: () => [],
    });
    const restored = await resume.resume(
      "dev-impl@demo",
      "codex_id",
      "thread-missing-meta",
      worktreeCwd,
      null,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(restored.ok).toBe(true);
    expect(sentCommands()[0]).not.toContain("--add-dir");
    if (restored.ok) {
      expect(restored.warnings).toHaveLength(1);
      expect(restored.warnings![0]).toContain(worktreeGitDir);
      expect(restored.warnings![0]).toContain(SEAT_FOLDER_ROOT);
      expect(restored.warnings![0]).not.toContain(`: ${worktreeCwd},`);
    }
  });

  it("treats an explicitly empty saved runtime_workspace_roots ([]) as empty and reports all expected roots", async () => {
    const codexHome = nodePath.join(tmpDir, "codex-home");
    const cwd = nodePath.join(tmpDir, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    writeRollout(codexHome, "thread-empty-roots", {
      cwd,
      runtime_workspace_roots: [],
    });

    const { adapter } = makeAdapter("0.178.0", "thread-empty-roots", {
      codexHome,
      resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      prepareTeamWorkspace: () => [cwd],
    });
    const built = await adapter.buildResumeCommand({ ...makeBinding(), cwd }, {
      name: "dev-impl@demo",
      resumeToken: "thread-empty-roots",
      running: {
        networkOverride: false,
        daemonOptOut: true,
        nonLoginShell: true,
        addDirs: [cwd, GIT_DIR_ROOT, SEAT_FOLDER_ROOT],
      },
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.core).not.toContain("--add-dir");
      expect(built.warnings).toEqual([
        expect.stringContaining("empty saved runtime_workspace_roots list ([])"),
      ]);
      expect(built.warnings![0]).toContain(cwd);
      expect(built.warnings![0]).toContain(GIT_DIR_ROOT);
      expect(built.warnings![0]).toContain(SEAT_FOLDER_ROOT);
    }

    // Fork also compares expected roots against parent thread's saved roots.
    const forked = await adapter.launchHarness({ ...makeBinding(), cwd }, {
      name: "dev-impl@demo",
      forkSource: { kind: "native_id", value: "thread-empty-roots", pendingIdAllowed: true },
    });
    expect(forked.ok).toBe(true);
    if (forked.ok) {
      expect(forked.warnings?.[0]).toContain("empty saved runtime_workspace_roots list ([])");
      expect(forked.warnings?.[0]).toContain(SEAT_FOLDER_ROOT);
    }
  });

  it("warns on resume naming the unknown version when version cannot be read and --add-dir is kept", async () => {
    const missing = makeAdapter(undefined, "thread-1");
    const resumedMissing = await missing.adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      resumeToken: "thread-1",
    });
    expect(resumedMissing.ok).toBe(true);
    expect(missing.sentCommands()[0]).toContain("--add-dir");
    if (resumedMissing.ok) {
      expect(resumedMissing.warnings).toEqual([expect.stringMatching(/unknown.*--add-dir.*0\.178\.0/i)]);
    }

    const unparseable = makeAdapter("dev-nightly", "thread-1");
    const builtUnparseable = await unparseable.adapter.buildResumeCommand(makeBinding(), {
      name: "dev-impl@demo",
      resumeToken: "thread-1",
      running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: ALL_ADD_DIRS },
    });
    expect(builtUnparseable.ok).toBe(true);
    if (builtUnparseable.ok) {
      expect(builtUnparseable.core).toContain("--add-dir");
      expect(builtUnparseable.warnings).toEqual([expect.stringContaining("dev-nightly")]);
    }

    const { tmux, sentCommands } = makeTmux();
    const restore = new CodexResumeAdapter(tmux, {
      codexVersion: async () => { throw new Error("codex --version failed"); },
      resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      pollMs: 1,
      maxWaitMs: 1,
      sleep: async () => {},
      listProcesses: () => [],
    });
    const restored = await restore.resume("dev-impl@demo", "codex_id", "thread-1", "/repo");
    expect(restored.ok).toBe(true);
    expect(sentCommands()[0]).toContain("--add-dir");
    if (restored.ok) {
      expect(restored.warnings).toEqual([expect.stringContaining("codex --version failed")]);
    }

    // No warning when resume keeps no --add-dir.
    const noDirs = makeAdapter(undefined, "thread-1", {
      resolveGitAddDirs: async () => [],
      prepareSeatFolder: undefined,
      prepareTeamWorkspace: undefined,
    });
    const builtNoDirs = await noDirs.adapter.buildResumeCommand(makeBinding(), {
      name: "dev-impl@demo",
      resumeToken: "thread-1",
      running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: [] },
    });
    expect(builtNoDirs.ok).toBe(true);
    if (builtNoDirs.ok) expect(builtNoDirs.warnings).toBeUndefined();
  });

  it("preserves unknown-version and omitted-roots warnings when codex fork fails to capture a threadId", async () => {
    const unknownFork = makeAdapter(undefined, undefined, {
      readNetworkDefault: async () => ({ apply: true, elapsedMs: 0 }),
      readinessSettings: { resolveOne: () => ({ value: 0.01 }) as never },
    });
    const failedUnknownFork = await unknownFork.adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      forkSource: { kind: "native_id", value: "parent-thread" },
    });
    expect(failedUnknownFork.ok).toBe(false);
    if (!failedUnknownFork.ok) {
      expect(failedUnknownFork.forkIdentityPending).toBe(true);
      expect(failedUnknownFork.warnings).toEqual([
        expect.stringMatching(/unknown.*fork kept --add-dir and -c sandbox_workspace_write\.network_access=true.*0\.178\.0/i),
      ]);
    }
    const unknownForkCmd = unknownFork.sentCommands()[0]!;
    expect(unknownForkCmd).toContain(" fork ");
    expect(unknownForkCmd).toContain("'parent-thread'");
    expect(unknownForkCmd).toContain("--add-dir");
    expect(unknownForkCmd).toContain("sandbox_workspace_write.network_access=true");

    // Same failure path on 0.178.0 with empty saved roots must also retain the omitted-roots warning.
    const codexHome = nodePath.join(tmpDir, "fork-empty-roots-home");
    const cwd = nodePath.join(tmpDir, "fork-repo");
    fs.mkdirSync(cwd, { recursive: true });
    writeRollout(codexHome, "parent-empty-roots", { cwd, runtime_workspace_roots: [] });
    const emptyRootsFork = makeAdapter("0.178.0", undefined, {
      codexHome,
      readinessSettings: { resolveOne: () => ({ value: 0.01 }) as never },
    });
    const failedEmptyFork = await emptyRootsFork.adapter.launchHarness({ ...makeBinding(), cwd }, {
      name: "dev-impl@demo",
      forkSource: { kind: "native_id", value: "parent-empty-roots" },
    });
    expect(failedEmptyFork.ok).toBe(false);
    if (!failedEmptyFork.ok) {
      expect(failedEmptyFork.forkIdentityPending).toBe(true);
      expect(failedEmptyFork.warnings).toEqual([
        expect.stringContaining("empty saved runtime_workspace_roots list ([])"),
      ]);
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

  it("uses the seat binary version over a stale 0.177.4 runtime_verifications row without probing on hooks-settings reads", async () => {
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
    const versionCallsFile = nodePath.join(tmpDir, "version-calls.log");
    fs.writeFileSync(
      nodePath.join(second.binDir, "codex"),
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then',
        `  echo "called" >> ${JSON.stringify(versionCallsFile)}`,
        '  echo "codex-cli 0.178.0"',
        "  exit 0",
        "fi",
        'if [ "$1" = "--help" ]; then',
        '  echo "Usage: codex [OPTIONS]"',
        '  echo "      --no-daemon"',
        "  exit 0",
        "fi",
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    try {
      const codexAdapter = second.daemon.deps.runtimeAdapters!.codex as CodexRuntimeAdapter;
      // Hooks-settings read (ensureManagedConfig) reuses runtime_verifications without spawning codex --version.
      await codexAdapter.ensureManagedConfig();
      expect(fs.existsSync(versionCallsFile)).toBe(false);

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
      expect(fs.readFileSync(versionCallsFile, "utf8").trim().split("\n")).toHaveLength(1);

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
      expect(fs.readFileSync(versionCallsFile, "utf8").trim().split("\n")).toHaveLength(2);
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

      // If codex --version later fails / returns unparseable output, resume keeps --add-dir and warns naming the unknown version.
      fs.writeFileSync(
        nodePath.join(binDir, "codex"),
        [
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then',
          '  echo "codex-cli unknown-build"',
          "  exit 0",
          "fi",
          'if [ "$1" = "--help" ]; then',
          '  echo "Usage: codex [OPTIONS]"',
          '  echo "      --no-daemon"',
          "  exit 0",
          "fi",
          "exit 0",
        ].join("\n"),
        { mode: 0o755 },
      );
      const unknownResumed = await codexResume.resume(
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
      expect(unknownResumed.ok).toBe(true);
      expect(sent[2]).toContain("--add-dir");
      if (unknownResumed.ok) {
        expect(unknownResumed.warnings).toEqual(
          expect.arrayContaining([expect.stringContaining("codex-cli unknown-build")]),
        );
      }
    } finally {
      await closeComposedDaemon(daemon);
    }
  }, 60000);
});

describe("mvschwarz/openrig#5052: review remediation regression tests", () => {
  function writeRolloutWithTurnContext(
    codexHome: string,
    threadId: string,
    sessionMetaPayload: Record<string, unknown>,
    turnContextPayload: Record<string, unknown> | null,
  ): string {
    const rolloutPath = writeRollout(codexHome, threadId, sessionMetaPayload);
    if (turnContextPayload !== null) {
      fs.appendFileSync(
        rolloutPath,
        JSON.stringify({ timestamp: "2026-04-01T00:00:05.000Z", type: "turn_context", payload: turnContextPayload }) + "\n",
      );
    }
    return rolloutPath;
  }

  it("handles authored and carried workspace-write envelopes on Codex 0.178.0 forks while preserving 0.177.4", async () => {
    const codexHome = nodePath.join(tmpDir, "fork-env-home");
    const cwd = nodePath.join(tmpDir, "fork-env-cwd");
    fs.mkdirSync(cwd, { recursive: true });
    const matchingPolicy = {
      type: "workspace-write",
      writable_roots: [],
      network_access: false,
      exclude_tmpdir_env_var: false,
      exclude_slash_tmp: false,
    };
    writeRolloutWithTurnContext(
      codexHome,
      "parent-match",
      { cwd, runtime_workspace_roots: [cwd, GIT_DIR_ROOT, SEAT_FOLDER_ROOT, QUEUE_STATE_ROOT] },
      { cwd, approval_policy: "never", sandbox_policy: matchingPolicy },
    );
    writeRolloutWithTurnContext(
      codexHome,
      "parent-mismatch",
      { cwd, runtime_workspace_roots: [cwd] },
      { cwd, approval_policy: "never", sandbox_policy: { ...matchingPolicy, network_access: true } },
    );

    const authoredPerms = {
      sandbox: "workspace-write" as const,
      approval: "never" as const,
      network_access: false,
      writable_roots: [],
      exclude_tmpdir_env_var: false,
      exclude_slash_tmp: false,
    };
    const v0178 = makeAdapter("0.178.0", undefined, { codexHome });

    // Matching saved policy omits -c sandbox_workspace_write.* on 0.178.0 fork.
    const okAuthored = await v0178.adapter.launchHarness(
      { ...makeBinding(), cwd, codexPermissions: authoredPerms },
      { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-match", pendingIdAllowed: true } },
    );
    expect(okAuthored.ok).toBe(true);
    const cmdAuthored = v0178.sentCommands()[0]!;
    expect(cmdAuthored).toContain(" -s workspace-write -a never");
    expect(cmdAuthored).toContain(" fork 'parent-match'");
    expect(cmdAuthored).not.toContain("sandbox_workspace_write.");
    expect(cmdAuthored).not.toContain("--add-dir");

    // Handover carrying codexRebuildPermissions also omits sandbox_workspace_write.* when saved policy matches.
    const carriedEnvelope = { approvalPolicy: "never" as const, sandboxPolicy: matchingPolicy };
    const v0178Carried = makeAdapter("0.178.0", undefined, { codexHome });
    const okCarried = await v0178Carried.adapter.launchHarness(
      { ...makeBinding(), cwd, codexRebuildPermissions: carriedEnvelope },
      { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-match", pendingIdAllowed: true } },
    );
    expect(okCarried.ok).toBe(true);
    expect(v0178Carried.sentCommands()[0]).not.toContain("sandbox_workspace_write.");

    // Mismatched saved policy refuses before dispatch without sending anything to tmux.
    const v0178Mismatch = makeAdapter("0.178.0", undefined, { codexHome });
    const refused = await v0178Mismatch.adapter.launchHarness(
      { ...makeBinding(), cwd, codexPermissions: authoredPerms },
      { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-mismatch", pendingIdAllowed: true } },
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("network_access");
    expect(v0178Mismatch.sentCommands()).toHaveLength(0);

    // Unreadable/missing parent thread policy also refuses before dispatch.
    const refusedMissing = await v0178Mismatch.adapter.launchHarness(
      { ...makeBinding(), cwd, codexRebuildPermissions: carriedEnvelope },
      { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-absent", pendingIdAllowed: true } },
    );
    expect(refusedMissing.ok).toBe(false);
    expect(v0178Mismatch.sentCommands()).toHaveLength(0);

    // Older Codex 0.177.4 keeps the existing envelope arguments unchanged.
    const v0177 = makeAdapter("0.177.4", undefined, { codexHome });
    const okOlder = await v0177.adapter.launchHarness(
      { ...makeBinding(), cwd, codexPermissions: authoredPerms },
      { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-mismatch", pendingIdAllowed: true } },
    );
    expect(okOlder.ok).toBe(true);
    expect(v0177.sentCommands()[0]).toContain("sandbox_workspace_write.network_access=false");
    expect(v0177.sentCommands()[0]).toContain("--add-dir");
  });

  it("accounts for writable_roots overrides on 0.178.0 resume while distinguishing omitted vs explicit empty list", async () => {
    vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", "/shared");
    const codexHome = nodePath.join(tmpDir, "resume-roots-home");
    const cwd = nodePath.join(tmpDir, "resume-roots-cwd");
    fs.mkdirSync(cwd, { recursive: true });
    writeRollout(codexHome, "thread-full", {
      cwd,
      runtime_workspace_roots: [cwd, GIT_DIR_ROOT, SEAT_FOLDER_ROOT, QUEUE_STATE_ROOT],
    });

    const omittedRootsPerms = validateCodexMemberPermissions({
      sandbox: "workspace-write",
      approval: "never",
      network_access: false,
      exclude_tmpdir_env_var: false,
      exclude_slash_tmp: false,
    });
    const explicitEmptyPerms = validateCodexMemberPermissions({
      sandbox: "workspace-write",
      approval: "never",
      network_access: false,
      writable_roots: [],
      exclude_tmpdir_env_var: false,
      exclude_slash_tmp: false,
    });

    // 1. Authored workspace-write with omitted writable_roots inherits saved roots instead of replacing with [].
    const v0178 = makeAdapter("0.178.0", "thread-full", {
      codexHome,
    });
    const inherited = await v0178.adapter.launchHarness(
      { ...makeBinding(), cwd, teamPermissionDefault: false, codexPermissions: omittedRootsPerms },
      { name: "dev-impl@demo", resumeToken: "thread-full" },
    );
    expect(inherited.ok).toBe(true);
    expect(v0178.sentCommands()[0]).not.toContain("sandbox_workspace_write.writable_roots");
    expect(v0178.sentCommands()[0]).toContain("sandbox_workspace_write.network_access=false");
    if (inherited.ok) expect(inherited.warnings).toBeUndefined();

    // 1b. Explicitly authored writable_roots: [] emits [] and warns that saved roots are replaced.
    const explicitEmptyRes = await v0178.adapter.launchHarness(
      { ...makeBinding(), cwd, teamPermissionDefault: false, codexPermissions: explicitEmptyPerms },
      { name: "dev-impl@demo", resumeToken: "thread-full" },
    );
    expect(explicitEmptyRes.ok).toBe(true);
    expect(v0178.sentCommands()[1]).toContain("sandbox_workspace_write.writable_roots=[]");
    if (explicitEmptyRes.ok) {
      expect(explicitEmptyRes.warnings).toEqual([
        expect.stringContaining("sandbox_workspace_write.writable_roots=[]"),
      ]);
      expect(explicitEmptyRes.warnings![0]).toContain(GIT_DIR_ROOT);
      expect(explicitEmptyRes.warnings![0]).toContain(SEAT_FOLDER_ROOT);
    }

    // 2. Authored non-empty writable_roots emits the explicit override and warns using that list, not rollout roots.
    const explicitPerms = validateCodexMemberPermissions({
      sandbox: "workspace-write",
      approval: "never",
      network_access: false,
      writable_roots: ["/custom/only"],
      exclude_tmpdir_env_var: false,
      exclude_slash_tmp: false,
    });
    const explicitRes = await v0178.adapter.launchHarness(
      { ...makeBinding(), cwd, codexPermissions: explicitPerms },
      { name: "dev-impl@demo", resumeToken: "thread-full" },
    );
    expect(explicitRes.ok).toBe(true);
    expect(v0178.sentCommands()[2]).toContain('sandbox_workspace_write.writable_roots=["/custom/only"]');
    if (explicitRes.ok) {
      expect(explicitRes.warnings).toEqual([
        expect.stringContaining('sandbox_workspace_write.writable_roots=["/custom/only"]'),
      ]);
      expect(explicitRes.warnings![0]).toContain(GIT_DIR_ROOT);
      expect(explicitRes.warnings![0]).toContain(SEAT_FOLDER_ROOT);
    }

    // 3. Carried codexRebuildPermissions with writable_roots: [] on buildResumeCommand warns using [] even if rollout has roots.
    const carriedEmpty = await v0178.adapter.buildResumeCommand(
      {
        ...makeBinding(),
        cwd,
        codexRebuildPermissions: {
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "workspace-write",
            writable_roots: [],
            network_access: false,
            exclude_tmpdir_env_var: false,
            exclude_slash_tmp: false,
          },
        },
      },
      {
        name: "dev-impl@demo",
        resumeToken: "thread-full",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [GIT_DIR_ROOT] },
      },
    );
    expect(carriedEmpty.ok).toBe(true);
    if (carriedEmpty.ok) {
      expect(carriedEmpty.core).toContain("sandbox_workspace_write.writable_roots=[]");
      expect(carriedEmpty.warnings).toEqual([
        expect.stringContaining("sandbox_workspace_write.writable_roots=[]"),
      ]);
      expect(carriedEmpty.warnings![0]).toContain(GIT_DIR_ROOT);
    }

    // 4. CodexResumeAdapter mirrors all three behaviors (omitted -> omit, explicit [] -> emit [], nonempty -> emit list).
    const { tmux, sentCommands } = makeTmux();
    const resume = new CodexResumeAdapter(tmux, {
      codexHome,
      codexVersion: async () => "0.178.0",
      resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      pollMs: 1,
      maxWaitMs: 1,
      sleep: async () => {},
      listProcesses: () => [],
    });
    const legacyInherited = await resume.resume(
      "dev-impl@demo", "codex_id", "thread-full", cwd, null, undefined, undefined, undefined, undefined, undefined, false, undefined, omittedRootsPerms,
    );
    expect(legacyInherited.ok).toBe(true);
    expect(sentCommands()[0]).not.toContain("sandbox_workspace_write.writable_roots");
    if (legacyInherited.ok) expect(legacyInherited.warnings).toBeUndefined();

    const legacyExplicitEmpty = await resume.resume(
      "dev-impl@demo", "codex_id", "thread-full", cwd, null, undefined, undefined, undefined, undefined, undefined, false, undefined, explicitEmptyPerms,
    );
    expect(legacyExplicitEmpty.ok).toBe(true);
    expect(sentCommands()[1]).toContain("sandbox_workspace_write.writable_roots=[]");
    if (legacyExplicitEmpty.ok) {
      expect(legacyExplicitEmpty.warnings).toEqual([
        expect.stringContaining("sandbox_workspace_write.writable_roots=[]"),
      ]);
      expect(legacyExplicitEmpty.warnings![0]).toContain(GIT_DIR_ROOT);
    }

    const legacyExplicit = await resume.resume(
      "dev-impl@demo", "codex_id", "thread-full", cwd, null, undefined, undefined, undefined, undefined, undefined, false, undefined, explicitPerms,
    );
    expect(legacyExplicit.ok).toBe(true);
    expect(sentCommands()[2]).toContain('sandbox_workspace_write.writable_roots=["/custom/only"]');
    if (legacyExplicit.ok) {
      expect(legacyExplicit.warnings).toEqual([
        expect.stringContaining('sandbox_workspace_write.writable_roots=["/custom/only"]'),
      ]);
      expect(legacyExplicit.warnings![0]).toContain(GIT_DIR_ROOT);
    }
  });

  it("retains expected policy roots after flagless 0.178.0 restarts and re-emits them only when prior 0.178.0 omission is recorded", async () => {
    const codexHome = nodePath.join(tmpDir, "restart-roots-home");
    const cwd = nodePath.join(tmpDir, "restart-roots-cwd");
    fs.mkdirSync(cwd, { recursive: true });
    writeRollout(codexHome, "thread-missing", { cwd, runtime_workspace_roots: [cwd] });

    // 1. A pre-0.178.0 flagless process with no prior 0.178.0 omission keeps running.addDirs = [] (no injected --add-dir).
    const pre0178Only = makeAdapter("0.177.4", "thread-missing", {
      codexHome,
      prepareTeamWorkspace: () => [WORKSPACE_ROOT, QUEUE_STATE_ROOT],
    });
    const pre0178Restart = await pre0178Only.adapter.buildResumeCommand(
      { ...makeBinding(), cwd },
      {
        name: "dev-impl@demo",
        resumeToken: "thread-missing",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] },
      },
    );
    expect(pre0178Restart.ok).toBe(true);
    if (pre0178Restart.ok) {
      expect(pre0178Restart.core).not.toContain("--add-dir");
    }

    // 2. On the same adapter, a 0.178.0 flagless restart records retained roots and rollback to 0.177.4 re-emits them.
    let currentVersion = "0.178.0";
    const rolling = makeAdapter("0.178.0", "thread-missing", {
      codexHome,
      prepareTeamWorkspace: () => [WORKSPACE_ROOT, QUEUE_STATE_ROOT],
      detectCodexVersion: async () => ({ value: currentVersion }),
    });
    const secondRestart = await rolling.adapter.buildResumeCommand(
      { ...makeBinding(), cwd },
      {
        name: "dev-impl@demo",
        resumeToken: "thread-missing",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] },
      },
    );
    expect(secondRestart.ok).toBe(true);
    if (secondRestart.ok) {
      expect(secondRestart.core).not.toContain("--add-dir");
      expect(secondRestart.warnings).toHaveLength(1);
      expect(secondRestart.warnings![0]).toContain(GIT_DIR_ROOT);
      expect(secondRestart.warnings![0]).toContain(SEAT_FOLDER_ROOT);
      expect(secondRestart.warnings![0]).toContain(WORKSPACE_ROOT);
      await rolling.adapter.sendResumeCommand("dev-impl@demo", secondRestart.command, "thread-missing");
    }

    currentVersion = "0.177.4";
    const rolledBack = await rolling.adapter.buildResumeCommand(
      { ...makeBinding(), cwd },
      {
        name: "dev-impl@demo",
        resumeToken: "thread-missing",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] },
      },
    );
    expect(rolledBack.ok).toBe(true);
    if (rolledBack.ok) {
      for (const dir of ALL_ADD_DIRS) expect(rolledBack.core).toContain(`--add-dir '${dir}'`);
    }
  });

  it("reports saved roots as unverified when launch_wrapper can replace CODEX_HOME", async () => {
    const configuredHome = nodePath.join(tmpDir, "configured-home");
    const wrapperHome = nodePath.join(tmpDir, "wrapper-home");
    const binDir = nodePath.join(tmpDir, "wrapper-bin");
    const cwd = nodePath.join(tmpDir, "wrapper-cwd");
    const openrigHome = nodePath.join(tmpDir, "wrapper-openrig");
    for (const dir of [configuredHome, wrapperHome, binDir, cwd, openrigHome]) fs.mkdirSync(dir, { recursive: true });

    // Configured home has all expected roots, while wrapper sets CODEX_HOME to wrapperHome.
    writeRollout(configuredHome, "thread-wrap", { cwd, runtime_workspace_roots: [cwd, ...ALL_ADD_DIRS] });
    writeRollout(wrapperHome, "thread-wrap", { cwd, runtime_workspace_roots: [cwd] });
    writeFakeCodexBin(binDir, "0.178.0");
    fs.writeFileSync(
      nodePath.join(binDir, "home-swap"),
      `#!/bin/sh\nexport CODEX_HOME=${JSON.stringify(wrapperHome)}\nexec "$@"\n`,
      { mode: 0o755 },
    );

    const cliPath = nodePath.join(tmpDir, "wrapper-fake-rig");
    fs.writeFileSync(cliPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const envTmux = mockShellCommand({
      getPaneCommand: vi.fn(async () => "bash"),
      getSessionEnv: vi.fn(async (session: string, key: string) => (
        key === "OPENRIG_NODE_ID" ? "n1"
          : key === "OPENRIG_SESSION_NAME" ? session
          : key === "OPENRIG_RUNTIME" ? "codex"
          : "gen-1"
      )),
      sendText: vi.fn(async () => ({ ok: true as const })),
      sendKeys: vi.fn(async () => ({ ok: true as const })),
      hasSession: vi.fn(async () => true),
      capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.178.0)\n› Ask Codex to do anything"),
      getPanePid: vi.fn(async () => null),
    } as unknown as TmuxAdapter);
    const env = new SeatLaunchEnvironment(
      envTmux,
      { PATH: `${binDir}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`, OPENRIG_HOME: openrigHome, CODEX_HOME: configuredHome },
      tmpDir,
      cliPath,
      configuredHome,
    );
    const detector = createCodexVersionDetector({ seatLaunchEnvironment: env });

    const adapter = new CodexRuntimeAdapter({
      tmux: makeTmux().tmux,
      fsOps: makeFsOps(),
      sleep: async () => {},
      codexHome: configuredHome,
      seatLaunchEnvironment: env,
      detectCodexVersion: detector,
      resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      prepareTeamWorkspace: () => [WORKSPACE_ROOT, QUEUE_STATE_ROOT],
    });
    const built = await adapter.buildResumeCommand(
      { ...makeBinding(), cwd, launchWrapper: ["home-swap"] },
      {
        name: "dev-impl@demo",
        resumeToken: "thread-wrap",
        running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: ALL_ADD_DIRS },
        launchShell: "bash",
      },
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.warnings).toEqual([expect.stringContaining("launch_wrapper may change the effective CODEX_HOME")]);
    }

    const { tmux: resumeTmux } = makeTmux();
    const resume = new CodexResumeAdapter(resumeTmux, {
      codexHome: configuredHome,
      seatLaunchEnvironment: env,
      codexVersion: (seat) => detector(seat ?? {}),
      resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      pollMs: 1,
      maxWaitMs: 1,
      sleep: async () => {},
      listProcesses: () => [],
    });
    const resumed = await resume.resume(
      "dev-impl@demo", "codex_id", "thread-wrap", cwd, null, undefined, undefined, undefined, undefined, undefined, false, undefined, undefined, undefined, ["home-swap"],
    );
    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      expect(resumed.warnings).toEqual([expect.stringContaining("launch_wrapper may change the effective CODEX_HOME")]);
    }
  });

  it("returns unavailable rather than cwd fallback when rollout cannot be parsed alongside a DB row", () => {
    const codexHome = nodePath.join(tmpDir, "oversized-rollout-home");
    const cwd = nodePath.join(tmpDir, "oversized-cwd");
    fs.mkdirSync(cwd, { recursive: true });
    const rolloutPath = writeRollout(codexHome, "thread-big-meta", { cwd }, { registerSqlite: true, cwd });
    // Overwrite with a > 1 MiB first JSONL record so the 1 MiB head read fails to parse.
    const bigPad = "x".repeat(1024 * 1024 + 64);
    fs.writeFileSync(
      rolloutPath,
      JSON.stringify({ type: "session_meta", payload: { id: "thread-big-meta", cwd, pad: bigPad } }) + "\n",
    );

    const saved = inspectCodexThreadSavedRoots("thread-big-meta", codexHome, cwd);
    expect(saved.state).toBe("unavailable");
  });

  it("parses the codex version line rather than wrapper output, scrubs provider keys, and kills timed-out POSIX descendants", async () => {
    const binDir = nodePath.join(tmpDir, "probe-bin");
    fs.mkdirSync(binDir, { recursive: true });
    writeFakeCodexBin(binDir, "0.177.4");

    // 1. Wrapper printing its own version before codex-cli 0.177.4 must resolve 0.177.4 (not 2.4.0).
    fs.writeFileSync(
      nodePath.join(binDir, "banner-wrapper"),
      "#!/bin/sh\necho 'wrapper 2.4.0'\nexec \"$@\"\n",
      { mode: 0o755 },
    );
    const searchPath = `${binDir}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`;
    const bannerProbe = await probeCodexVersion({
      cwd: tmpDir,
      launchPath: searchPath,
      launchWrapper: ["banner-wrapper"],
    });
    expect(bannerProbe).toEqual({ value: "0.177.4" });

    // Wrapper printing a version without any codex version line must be treated as unknown.
    fs.writeFileSync(
      nodePath.join(binDir, "no-codex-ver"),
      "#!/bin/sh\necho 'wrapper 2.4.0'\nexit 0\n",
      { mode: 0o755 },
    );
    const unknownProbe = await probeCodexVersion({
      cwd: tmpDir,
      launchPath: searchPath,
      launchWrapper: ["no-codex-ver"],
    });
    expect(unknownProbe.value).toBeUndefined();
    expect(unknownProbe.rawValue).toBe("wrapper 2.4.0");

    // 2. Daemon provider credentials (OPENAI_API_KEY, CODEX_API_KEY, etc.) are scrubbed from probe env.
    vi.stubEnv("OPENAI_API_KEY", "sk-daemon-secret");
    vi.stubEnv("CODEX_API_KEY", "codex-daemon-secret");
    const scrubbed = buildProbeEnv(
      { OPENAI_API_KEY: "sk-base", CODEX_ACCESS_TOKEN: "tok-base", PATH: searchPath },
      searchPath,
      tmpDir,
    );
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.CODEX_API_KEY).toBeUndefined();
    expect(scrubbed.CODEX_ACCESS_TOKEN).toBeUndefined();

    // 3. Timed-out POSIX wrapper kills its descendant process group.
    if (process.platform !== "win32") {
      const pidFile = nodePath.join(tmpDir, "descendant.pid");
      fs.writeFileSync(
        nodePath.join(binDir, "hang-wrapper"),
        [
          "#!/bin/sh",
          "sleep 30 &",
          `echo "$!" > ${JSON.stringify(pidFile)}`,
          "wait",
        ].join("\n"),
        { mode: 0o755 },
      );
      const timedOut = await probeCodexVersion({
        cwd: tmpDir,
        launchPath: searchPath,
        launchWrapper: ["hang-wrapper"],
        timeoutMs: 600,
      });
      expect(timedOut.value).toBeUndefined();
      expect(timedOut.error).toContain("timed out");
      const descendantPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);
      // Poll until the descendant exits or becomes a zombie (Z) so unreaped killed processes do not flake.
      const deadline = Date.now() + 2000;
      let stillRunning = true;
      while (Date.now() < deadline) {
        try {
          process.kill(descendantPid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            stillRunning = false;
            break;
          }
        }
        try {
          const stat = execFileSync("ps", ["-o", "stat=", "-p", String(descendantPid)], { encoding: "utf8" }).trim();
          if (!stat || stat.startsWith("Z")) {
            stillRunning = false;
            break;
          }
        } catch {
          stillRunning = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(stillRunning).toBe(false);
    }
  });

  it("refuses incompatible or launch_wrapper fork handovers in pre-cutover preflight before stopping predecessor", async () => {
    const codexHome = nodePath.join(tmpDir, "fork-preflight-home");
    const cwd = nodePath.join(tmpDir, "fork-preflight-cwd");
    const binDir = nodePath.join(tmpDir, "fork-preflight-bin");
    const openrigHome = nodePath.join(tmpDir, "fork-preflight-openrig");
    for (const dir of [codexHome, cwd, binDir, openrigHome]) fs.mkdirSync(dir, { recursive: true });
    writeFakeCodexBin(binDir, "0.178.0");
    fs.writeFileSync(nodePath.join(binDir, "wrap-fork"), "#!/bin/sh\nexec \"$@\"\n", { mode: 0o755 });
    const cliPath = nodePath.join(tmpDir, "fork-preflight-rig");
    fs.writeFileSync(cliPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const db = createFullTestDb();
    try {
      const discoveryRepo = new DiscoveryRepository(db);
      const signalPaneProcess = vi.fn(async () => ({ ok: true as const }));
      const respawnPane = vi.fn(async () => ({ ok: true as const }));
      const setRemainOnExit = vi.fn(async () => ({ ok: true as const }));
      const tmux = mockShellCommand({
        listPanes: vi.fn(async () => [{ id: "%1", active: true }]),
        getPaneCommand: vi.fn(async () => "bash"),
        getSessionEnv: vi.fn(async () => null),
        setSessionEnv: vi.fn(async () => ({ ok: true as const })),
        unsetSessionEnv: vi.fn(async () => ({ ok: true as const })),
        signalPaneProcess,
        setRemainOnExit,
        respawnPane,
        isPaneDead: vi.fn(async () => true),
        getDefaultShell: vi.fn(async () => "/bin/sh"),
        sendText: vi.fn(async () => ({ ok: true as const })),
        sendKeys: vi.fn(async () => ({ ok: true as const })),
        hasSession: vi.fn(async () => true),
        capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.178.0)\n› Ask Codex to do anything"),
        getPanePid: vi.fn(async () => null),
      } as unknown as TmuxAdapter);

      const env = new SeatLaunchEnvironment(
        tmux,
        { PATH: `${binDir}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`, OPENRIG_HOME: openrigHome, CODEX_HOME: codexHome },
        tmpDir,
        cliPath,
        codexHome,
      );
      const adapter = new CodexRuntimeAdapter({
        tmux,
        fsOps: makeFsOps(),
        sleep: async () => {},
        codexHome,
        seatLaunchEnvironment: env,
        detectCodexVersion: async () => ({ value: "0.178.0" }),
        resolveGitAddDirs: async () => [GIT_DIR_ROOT],
        prepareSeatFolder: () => SEAT_FOLDER_ROOT,
        listProcesses: () => [],
      });
      const launcher = new SuccessorSessionLauncher(tmux, discoveryRepo, {
        runtimeAdapters: { codex: adapter },
        exitPollMs: 1,
        exitTimeoutMs: 5,
        sleep: async () => {},
      });

      const onReplacementStarted = vi.fn();
      const result = await launcher.createSuccessor({
        node: {
          id: "n1",
          runtime: "codex",
          cwd,
          launchWrapper: ["wrap-fork"],
          codexPermissions: { sandbox: "workspace-write", approval: "never" },
        },
        departingSessionName: "dev-impl@demo",
        forkSource: { kind: "native_id", value: "parent-1", pendingIdAllowed: true },
        onReplacementStarted,
      });

      expect(result).toMatchObject({
        ok: false,
        code: "successor_preflight_failed",
        replacementStarted: false,
      });
      if (!result.ok) expect(result.message).toContain("launch_wrapper");
      expect(signalPaneProcess).not.toHaveBeenCalled();
      expect(setRemainOnExit).not.toHaveBeenCalled();
      expect(respawnPane).not.toHaveBeenCalled();
      expect(onReplacementStarted).not.toHaveBeenCalled();

      // Verified fork preflight passes and carries the checked decision into launch.
      writeRolloutWithTurnContext(
        codexHome,
        "parent-match",
        { cwd, runtime_workspace_roots: [cwd, GIT_DIR_ROOT, SEAT_FOLDER_ROOT] },
        {
          cwd,
          approval_policy: "never",
          sandbox_policy: {
            type: "workspace-write",
            writable_roots: [],
            network_access: false,
            exclude_tmpdir_env_var: false,
            exclude_slash_tmp: false,
          },
        },
      );
      const checkedBinding: NodeBinding = {
        id: "b-fork",
        nodeId: "n1",
        tmuxSession: "dev-impl@demo",
        tmuxWindow: null,
        tmuxPane: "%1",
        cmuxWorkspace: null,
        cmuxSurface: null,
        updatedAt: "",
        cwd,
        codexPermissions: { sandbox: "workspace-write", approval: "never" },
      };
      const preflightOk = await adapter.preflightLaunch(checkedBinding, {
        forkSource: { kind: "native_id", value: "parent-match", pendingIdAllowed: true },
      });
      expect(preflightOk).toEqual({ ok: true });
      const launchedAfterPreflight = await adapter.launchHarness(checkedBinding, {
        name: "dev-impl@demo",
        forkSource: { kind: "native_id", value: "parent-match", pendingIdAllowed: true },
      });
      expect(launchedAfterPreflight.ok).toBe(true);
    } finally {
      db.close();
    }
  });

  it("allows first 0.178.0 in-place restart of legacy workspace-write seat without settings_drift while rejecting real root drift", async () => {
    const codexHome = nodePath.join(tmpDir, "restart-legacy-ww-home");
    const cwd = nodePath.join(tmpDir, "restart-legacy-ww-cwd");
    fs.mkdirSync(cwd, { recursive: true });
    writeRollout(codexHome, "tok-legacy-ww", { cwd, runtime_workspace_roots: [cwd, GIT_DIR_ROOT] });

    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const registry = new SessionRegistry(db);
      const eventBus = new EventBus(db);
      const rig = rigRepo.createRig("demo", cwd, {});
      const perms = validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never" });
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd, codexPermissions: perms });
      const session = registry.registerSession(node.id, "dev-impl@demo");
      registry.updateResumeToken(session.id, "codex_id", "tok-legacy-ww", "hook");

      const { tmux } = makeTmux();
      const adapter = new CodexRuntimeAdapter({
        tmux,
        fsOps: makeFsOps(),
        sleep: async () => {},
        codexHome,
        detectCodexVersion: async () => ({ value: "0.178.0" }),
        resolveGitAddDirs: async () => [GIT_DIR_ROOT],
        prepareSeatFolder: () => SEAT_FOLDER_ROOT,
        listProcesses: () => [],
      });

      const makeRestart = (runningArgv: string[]) => new CodexInPlaceRestart({
        db,
        sessionRegistry: registry,
        eventBus,
        tmux: mockShellCommand({
          listPanes: vi.fn(async () => [{ id: "%1", active: true }]),
          getSessionEnv: vi.fn(async () => null),
          getPanePid: vi.fn(async () => 100),
          getPaneCommand: vi.fn(async () => "codex"),
          getPaneLocalOption: vi.fn(async () => "off"),
          capturePaneHistory: vi.fn(async () => ""),
          capturePaneHistoryParts: vi.fn(async () => ({ history: "", visible: "" })),
        } as unknown as TmuxAdapter) as never,
        codex: adapter,
        listProcesses: () => [
          { pid: 100, ppid: 1, pgid: 100, tpgid: 200, command: "-zsh", executableName: "zsh", startedAt: "Mon Oct 12 21:00:00 2026" },
          { pid: 200, ppid: 100, pgid: 200, tpgid: 200, command: runningArgv.join(" "), argv: runningArgv, executableName: "codex", startedAt: "Mon Oct 12 21:00:00 2026" },
        ],
        io: {
          readProcess: async (pid) => ({ cwd, exe: pid === 100 ? "/bin/zsh" : "/usr/bin/codex", env: { CODEX_HOME: codexHome } }),
          readThreadId: async () => "tok-legacy-ww",
          readThreadEvidence: async () => ({ thread: "tok-legacy-ww", fullyReadable: true }),
          readCredentialStore: () => null,
          statAuthFile: () => null,
          findRollout: () => null,
          readRolloutTail: () => null,
        },
      });

      const target = {
        seat: { rigId: rig.id, rigName: "demo", logicalId: "dev.impl", nodeId: node.id },
        sessionId: session.id,
        sessionName: "dev-impl@demo",
        saved: { model: null, effort: null, codexConfigProfile: null },
        binding: {
          id: "b1",
          nodeId: node.id,
          tmuxSession: "dev-impl@demo",
          tmuxWindow: null,
          tmuxPane: "%1",
          cmuxWorkspace: null,
          cmuxSurface: null,
          updatedAt: "",
          cwd,
          codexPermissions: perms,
        },
      };

      const legacyArgv = [
        "codex",
        "-s", "workspace-write",
        "-a", "never",
        "-c", "sandbox_workspace_write.writable_roots=[]",
        "-c", "sandbox_workspace_write.network_access=false",
        "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=false",
        "-c", "sandbox_workspace_write.exclude_slash_tmp=false",
        "-c", "check_for_update_on_startup=false",
        "resume", "tok-legacy-ww",
        "-C", cwd,
      ];
      const plan = await makeRestart(legacyArgv).plan(target);
      expect(plan, JSON.stringify(plan)).toMatchObject({ ok: true });

      // Non-empty running writable_roots must still refuse as drift.
      const customArgv = legacyArgv.map((arg) =>
        arg === "sandbox_workspace_write.writable_roots=[]" ? 'sandbox_workspace_write.writable_roots=["/custom/root"]' : arg,
      );
      const driftPlan = await makeRestart(customArgv).plan(target);
      expect(driftPlan).toMatchObject({
        ok: false,
        code: "settings_drift",
        detail: { differs: ["config sandbox_workspace_write.writable_roots"] },
      });
    } finally {
      db.close();
    }
  });

  it("clears retained roots on fresh launch or deliberate empty policy and reuses them only on discovery failure", async () => {
    const codexHome = nodePath.join(tmpDir, "clear-retained-home");
    const cwd = nodePath.join(tmpDir, "clear-retained-cwd");
    fs.mkdirSync(cwd, { recursive: true });
    writeRollout(codexHome, "thread-clear", { cwd, runtime_workspace_roots: [cwd] });

    let currentVersion = "0.178.0";
    let failGitDiscovery = false;
    const proof = provenCodexResume("thread-clear");
    const { tmux } = makeTmux(proof.getPanePid);
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: makeFsOps(),
      sleep: async () => {},
      codexHome,
      listProcesses: proof.listProcesses,
      readResumeEvidence: proof.readResumeEvidence,
      detectCodexVersion: async () => ({ value: currentVersion }),
      resolveGitAddDirs: async () => {
        if (failGitDiscovery) throw new Error("git probe failed");
        return [GIT_DIR_ROOT];
      },
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      prepareTeamWorkspace: () => [WORKSPACE_ROOT, QUEUE_STATE_ROOT],
    });

    // 1. Resume on 0.178.0 populates retainedExpectedAddDirs for seat n1.
    const resumed = await adapter.launchHarness(
      { ...makeBinding(), cwd },
      { name: "dev-impl@demo", resumeToken: "thread-clear" },
    );
    expect(resumed.ok).toBe(true);

    // 2. When policy discovery throws during a flagless restart, retained roots are reused (warning names GIT_DIR_ROOT).
    failGitDiscovery = true;
    const failedDiscoveryRestart = await adapter.buildResumeCommand(
      { ...makeBinding(), cwd },
      {
        name: "dev-impl@demo",
        resumeToken: "thread-clear",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] },
      },
    );
    expect(failedDiscoveryRestart.ok).toBe(true);
    if (failedDiscoveryRestart.ok) {
      expect(failedDiscoveryRestart.warnings).toHaveLength(1);
      expect(failedDiscoveryRestart.warnings![0]).toContain(GIT_DIR_ROOT);
      expect(failedDiscoveryRestart.warnings![0]).toContain(WORKSPACE_ROOT);
    }
    failGitDiscovery = false;

    // 3. Deliberate empty policy (read-only) must NOT reuse stale retained roots on 0.178.0 or 0.177.4 rollback.
    const readOnlyPerms = { sandbox: "read-only" as const, approval: "on-request" as const };
    const ro0178 = await adapter.buildResumeCommand(
      { ...makeBinding(), cwd, codexPermissions: readOnlyPerms },
      {
        name: "dev-impl@demo",
        resumeToken: "thread-clear",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] },
      },
    );
    expect(ro0178.ok).toBe(true);
    if (ro0178.ok) {
      expect(ro0178.warnings).toBeUndefined();
      expect(ro0178.core).not.toContain("--add-dir");
    }

    await adapter.launchHarness({ ...makeBinding(), cwd }, { name: "dev-impl@demo", resumeToken: "thread-clear" });
    currentVersion = "0.177.4";
    const roRollback = await adapter.buildResumeCommand(
      { ...makeBinding(), cwd, codexPermissions: readOnlyPerms },
      {
        name: "dev-impl@demo",
        resumeToken: "thread-clear",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] },
      },
    );
    expect(roRollback.ok).toBe(true);
    if (roRollback.ok) {
      expect(roRollback.core).not.toContain("--add-dir");
    }

    // 4. Re-seed retained roots, then run a fresh launch: fresh launch clears retained roots so a 0.177.4 restart stays flagless.
    currentVersion = "0.178.0";
    await adapter.launchHarness({ ...makeBinding(), cwd }, { name: "dev-impl@demo", resumeToken: "thread-clear" });
    await adapter.launchHarness({ ...makeBinding(), cwd }, { name: "dev-impl@demo" });

    currentVersion = "0.177.4";
    const afterFreshRollback = await adapter.buildResumeCommand(
      { ...makeBinding(), cwd },
      {
        name: "dev-impl@demo",
        resumeToken: "thread-clear",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] },
      },
    );
    expect(afterFreshRollback.ok).toBe(true);
    if (afterFreshRollback.ok) {
      expect(afterFreshRollback.core).not.toContain("--add-dir");
    }
  });

  it("fails closed in inspectCodexThreadSavedPolicy on > 2 MiB rollouts without tail turn_context or malformed turn_context JSON", () => {
    const codexHome = nodePath.join(tmpDir, "policy-fail-closed-home");
    const cwd = nodePath.join(tmpDir, "policy-fail-closed-cwd");
    fs.mkdirSync(cwd, { recursive: true });
    const validPolicy = {
      cwd,
      approval_policy: "never",
      sandbox_policy: {
        type: "workspace-write",
        writable_roots: [],
        network_access: false,
        exclude_tmpdir_env_var: false,
        exclude_slash_tmp: false,
      },
    };

    // 1. > 2 MiB rollout with turn_context only in head (outside 1 MiB tail) must fail closed, not fall back across unscanned middle.
    const bigRolloutPath = writeRolloutWithTurnContext(codexHome, "thread-big-gap", { cwd }, validPolicy);
    const fillerLine = JSON.stringify({ type: "event_msg", payload: { text: "y".repeat(4096) } }) + "\n";
    const fillerChunk = fillerLine.repeat(Math.ceil((2 * 1024 * 1024 + 64 * 1024) / fillerLine.length));
    fs.appendFileSync(bigRolloutPath, fillerChunk);
    expect(inspectCodexThreadSavedPolicy("thread-big-gap", codexHome)).toMatchObject({ state: "unavailable" });

    // 2. Rollout <= 2 MiB with valid turn_context in head still resolves cleanly with no gap.
    const mediumRolloutPath = writeRolloutWithTurnContext(codexHome, "thread-medium-ok", { cwd }, validPolicy);
    const mediumChunk = fillerLine.repeat(Math.ceil((1200 * 1024) / fillerLine.length));
    fs.appendFileSync(mediumRolloutPath, mediumChunk);
    expect(inspectCodexThreadSavedPolicy("thread-medium-ok", codexHome)).toMatchObject({
      state: "observed",
      envelope: { approvalPolicy: "never", sandboxPolicy: validPolicy.sandbox_policy },
    });

    // 3. Malformed newer turn_context JSON line must fail closed instead of falling back to an older valid turn_context.
    const corruptRolloutPath = writeRolloutWithTurnContext(codexHome, "thread-corrupt-tc", { cwd }, validPolicy);
    fs.appendFileSync(corruptRolloutPath, '{"timestamp":"2026-04-01T00:00:10.000Z","type":"turn_context","payload":{\n');
    expect(inspectCodexThreadSavedPolicy("thread-corrupt-tc", codexHome)).toMatchObject({ state: "unavailable" });

    // 4. Rollout whose first line lacks session_meta.payload.id must fail closed.
    const noIdSessionsDir = nodePath.join(codexHome, "sessions", "2026", "04", "01");
    fs.mkdirSync(noIdSessionsDir, { recursive: true });
    const noIdPath = nodePath.join(noIdSessionsDir, "rollout-2026-04-01T00-00-00-thread-no-meta-id.jsonl");
    fs.writeFileSync(
      noIdPath,
      JSON.stringify({ timestamp: "2026-04-01T00:00:00.000Z", type: "event_msg", payload: { cwd } }) + "\n"
        + JSON.stringify({ timestamp: "2026-04-01T00:00:01.000Z", type: "turn_context", payload: validPolicy }) + "\n",
    );
    expect(inspectCodexThreadSavedPolicy("thread-no-meta-id", codexHome)).toMatchObject({ state: "unavailable" });

    // 5. > 2 MiB rollout whose latest turn_context starts at an exact newline boundary 1 MiB from EOF is preserved.
    const exactTailPath = writeRolloutWithTurnContext(codexHome, "thread-exact-tail", { cwd }, validPolicy);
    const tcLine = JSON.stringify({ timestamp: "2026-04-01T00:00:02.000Z", type: "turn_context", payload: validPolicy }) + "\n";
    const padCount = (1024 * 1024) - Buffer.byteLength(tcLine, "utf8");
    const tailPadding = "x".repeat(padCount);
    const headBytes = fs.statSync(exactTailPath).size;
    const prefixNeeded = (1024 * 1024 + 1024) - headBytes;
    const preLine = "a".repeat(Math.max(1, prefixNeeded - 1)) + "\n";
    fs.appendFileSync(exactTailPath, preLine + tcLine + tailPadding);
    expect(inspectCodexThreadSavedPolicy("thread-exact-tail", codexHome)).toMatchObject({
      state: "observed",
      envelope: { approvalPolicy: "never", sandboxPolicy: validPolicy.sandbox_policy },
    });
  });

  it("refuses named profiles containing sandbox_workspace_write during fork preflight on Codex >= 0.178.0", async () => {
    const codexHome = nodePath.join(tmpDir, "fork-profile-home");
    const cwd = nodePath.join(tmpDir, "fork-profile-cwd");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(
      nodePath.join(codexHome, "custom-ww.config.toml"),
      "[sandbox_workspace_write]\nnetwork_access = false\n",
    );
    const adapter = new CodexRuntimeAdapter({
      tmux: mockShellCommand({}) as unknown as TmuxAdapter,
      fsOps: {
        readFile: (p: string) => fs.readFileSync(p, "utf8"),
        writeFile: () => {},
        exists: (p: string) => fs.existsSync(p),
        mkdirp: () => {},
        listFiles: () => [],
      },
      codexHome,
      detectCodexVersion: async () => ({ value: "0.178.0", raw: "codex-cli 0.178.0" }),
      resolveGitAddDirs: async () => [],
    });
    const binding: NodeBinding = {
      nodeId: "node-profile-fork",
      runtime: "codex",
      cwd,
      tmuxSession: "dev@demo",
      codexConfigProfile: "custom-ww",
    };
    const preflight = await adapter.preflightLaunch(binding, {
      forkSource: { kind: "native_id", value: "parent-thread-1" },
    });
    expect(preflight.ok).toBe(false);
    if (!preflight.ok) {
      expect(preflight.error).toContain("custom-ww");
      expect(preflight.error).toContain("sandbox_workspace_write");
    }
  });
});
