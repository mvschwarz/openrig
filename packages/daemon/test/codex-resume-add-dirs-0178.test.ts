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
import { resolveCodexGitAddDirs } from "../src/domain/codex-git-add-dirs.js";
import { prepareCodexTeamWorkspace } from "../src/domain/codex-team-workspace.js";
import { codexForkProfileRefusal, codexOmittedRootsWarning, codexRequestedPolicy, inspectCodexThreadSavedRoots } from "../src/domain/codex-thread-roots.js";
import { configuredWorkspaceWrite } from "../src/domain/codex-network-default.js";
import { shellWords as shellWordsOf } from "../src/adapters/shell-quote.js";
import { scanRolloutTail } from "../src/domain/codex-rebuild-permissions.js";
import { buildCodexResumeDisplay } from "../src/domain/native-resume-probe.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { getNodeDetail, getNodeInventory } from "../src/domain/node-inventory.js";
import { observeCodexSandbox, type AppliedLaunchObservation } from "../src/domain/permission-drift.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { RoleMcpReader } from "../src/domain/role-mcp.js";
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

/** Filesystem reads confined to `<home>/*.config.toml`, so a profile file written there is what a launch reads. */
function profileFsOps(home: string): CodexAdapterFsOps {
  const profileFile = (p: string) => nodePath.dirname(p) === home && p.endsWith(".config.toml") && !p.endsWith("/config.toml");
  return {
    ...makeFsOps(),
    exists: (p: string) => profileFile(p) && fs.existsSync(p),
    readFile: (p: string) => {
      if (!profileFile(p)) throw new Error(`Not found: ${p}`);
      return fs.readFileSync(p, "utf8");
    },
  };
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
  const roleMcp: RoleMcpReader = () => ({ args: ["-c", 'mcp_servers.openrig_fixture_tools.command="fixture-server"'], warnings: ["fixture role notice"] });
  it("omits --add-dir on managed resume for Codex 0.178.0", async () => {
    const { adapter, sentCommands } = makeAdapter("0.178.0", "thread-1", { roleMcp });
    const result = await adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      resumeToken: "thread-1",
    });

    expect(result.ok).toBe(true);
    const commands = sentCommands();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("resume 'thread-1'");
    expect(commands[0]).not.toContain("--add-dir");
    expect(commands[0]).toContain('mcp_servers.openrig_fixture_tools.command="fixture-server"');
    expect(result.warnings).toContain("fixture role notice");
  });

  it("omits --add-dir on in-place restart resume command for Codex 0.178.0", async () => {
    const { adapter } = makeAdapter("0.178.0", undefined, { roleMcp });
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
    expect(built.command).toContain('mcp_servers.openrig_fixture_tools.command="fixture-server"');
    expect(built.warnings).toContain("fixture role notice");
  });

  it("still passes --add-dir on fresh launch for Codex 0.178.0", async () => {
    const { adapter, sentCommands } = makeAdapter("0.178.0", undefined, { roleMcp });
    const result = await adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
    });

    expect(result.ok).toBe(true);
    const commands = sentCommands();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('mcp_servers.openrig_fixture_tools.command="fixture-server"');
    for (const dir of ALL_ADD_DIRS) {
      expect(commands[0]).toContain(`--add-dir '${dir}'`);
    }
  });

  it("still passes --add-dir on resume for Codex 0.177.4", async () => {
    const { adapter, sentCommands } = makeAdapter("0.177.4", "thread-1", { roleMcp });
    const result = await adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      resumeToken: "thread-1",
    });

    expect(result.ok).toBe(true);
    const commands = sentCommands();
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("resume 'thread-1'");
    expect(commands[0]).toContain('mcp_servers.openrig_fixture_tools.command="fixture-server"');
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
      roleMcp,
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
    expect(commands[0]).toContain('mcp_servers.openrig_fixture_tools.command="fixture-server"');
    expect(result.warnings).toContain("fixture role notice");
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
    // Red before this change: the 0.178.0 fork dropped the network-on override without reading Codex's answer and without
    // a word, so a forked seat lost network access silently.
    const readNetworkDefault0178 = vi.fn(async () => ({ apply: true as const, elapsedMs: 0 }));
    const v0178 = makeAdapter("0.178.0", undefined, { readNetworkDefault: readNetworkDefault0178, roleMcp });
    const fork0178 = await v0178.adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      forkSource: { kind: "native_id", value: "parent-thread", pendingIdAllowed: true },
    });
    expect(fork0178.ok).toBe(true);
    expect(readNetworkDefault0178).toHaveBeenCalledTimes(1);
    const cmd0178 = v0178.sentCommands()[0]!;
    expect(cmd0178).toContain(" fork 'parent-thread'");
    expect(cmd0178).toContain(" -s workspace-write");
    expect(cmd0178).not.toContain("--add-dir");
    expect(cmd0178).toContain('mcp_servers.openrig_fixture_tools.command="fixture-server"');
    expect(fork0178.warnings).toContain("fixture role notice");
    expect(cmd0178).not.toContain("sandbox_workspace_write.network_access=true");
    if (fork0178.ok) {
      expect(fork0178.warnings).toEqual(expect.arrayContaining([
        expect.stringContaining("refuses -c sandbox_workspace_write.network_access=true on fork, so OpenRig left it out"),
        expect.stringContaining("network_access = true under [sandbox_workspace_write]"),
        expect.stringContaining("refuses --add-dir on fork"),
      ]));
    }

    // Codex's answer that its configuration already turns network on (or sets it) adds nothing, so nothing is dropped.
    const alreadyOn = makeAdapter("0.178.0", undefined, {
      readNetworkDefault: async () => ({ apply: false as const, reason: "network access is already on", elapsedMs: 0 }),
    });
    const forkAlreadyOn = await alreadyOn.adapter.launchHarness(makeBinding(), {
      name: "dev-impl@demo",
      forkSource: { kind: "native_id", value: "parent-thread", pendingIdAllowed: true },
    });
    expect(forkAlreadyOn.ok).toBe(true);
    if (forkAlreadyOn.ok) {
      expect(forkAlreadyOn.warnings?.some((w) => w.includes("network_access=true on fork"))).toBe(false);
    }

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
        expect.stringContaining("They don't include"),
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
        expect.stringContaining(`It has no saved folder list, so Codex restores only its working folder (${worktreeCwd})`),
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
      expect(restored.warnings![0]).toContain(`can't write in ${worktreeGitDir}, ${SEAT_FOLDER_ROOT}.`);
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
        expect.stringContaining("Its saved folder list is empty, so Codex restores no workspace folder, not even its working folder"),
      ]);
      // Red before this change: the note said Codex restores the working folder. Codex 0.179.0 restores an empty saved list
      // as it is: its own settings record then grants write to its temporary folders only, and /status shows "custom
      // permissions", so the working folder is listed first.
      expect(built.warnings![0]).toContain(`can't write in ${cwd}, ${GIT_DIR_ROOT}, ${SEAT_FOLDER_ROOT}.`);
    }

    // A fork keeps only its working folder, whatever the parent saved.
    const forked = await adapter.launchHarness({ ...makeBinding(), cwd }, {
      name: "dev-impl@demo",
      forkSource: { kind: "native_id", value: "thread-empty-roots", pendingIdAllowed: true },
    });
    expect(forked.ok).toBe(true);
    if (forked.ok) {
      expect(forked.warnings?.[0]).toContain(`refuses --add-dir on fork, so OpenRig left it out: the forked seat can write only in its working folder (${cwd})`);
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
        expect.stringContaining("refuses --add-dir on fork"),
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
  it("forks authored and carried workspace-write envelopes on Codex 0.178.0 without their table, naming what the fork gets, while preserving 0.177.4", async () => {
    // Red before this change: the fork compared the request with the parent's turn_context (not what the child gets) and
    // refused the launch on a mismatch, an unreadable parent or any launch wrapper. Now it never refuses for that: it
    // leaves out the overrides Codex refuses and names each one the fork won't have.
    const codexHome = nodePath.join(tmpDir, "fork-env-home");
    const cwd = nodePath.join(tmpDir, "fork-env-cwd");
    fs.mkdirSync(cwd, { recursive: true });
    const authoredPerms = {
      sandbox: "workspace-write" as const,
      approval: "never" as const,
      network_access: true,
      writable_roots: [],
      exclude_tmpdir_env_var: false,
      exclude_slash_tmp: false,
    };
    const configured = (network_access: boolean) => vi.fn(async () => ({
      apply: false as const, reason: "network access is set explicitly in Codex configuration", elapsedMs: 0,
      configuredWorkspaceWrite: { network_access, exclude_tmpdir_env_var: false, exclude_slash_tmp: false },
    }));

    // Codex's configuration gives the fork the same values: no table, no refusal, no envelope note.
    const matching = configured(true);
    const v0178 = makeAdapter("0.178.0", undefined, { codexHome, readNetworkDefault: matching });
    const okAuthored = await v0178.adapter.launchHarness(
      { ...makeBinding(), cwd, codexPermissions: authoredPerms },
      { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-absent", pendingIdAllowed: true } },
    );
    expect(okAuthored.ok).toBe(true);
    expect(matching).toHaveBeenCalledTimes(1);
    const cmdAuthored = v0178.sentCommands()[0]!;
    expect(cmdAuthored).toContain(" -s workspace-write -a never");
    expect(cmdAuthored).toContain(" fork 'parent-absent'");
    expect(cmdAuthored).not.toContain("sandbox_workspace_write.");
    expect(cmdAuthored).not.toContain("--add-dir");
    if (okAuthored.ok) expect(okAuthored.warnings?.some((w) => w.includes("sandbox_workspace_write overrides"))).toBe(false);

    // Configuration that leaves network off: the fork still launches, and the note names the change and the native fix.
    const v0178Off = makeAdapter("0.178.0", undefined, { codexHome, readNetworkDefault: configured(false) });
    const offFork = await v0178Off.adapter.launchHarness(
      { ...makeBinding(), cwd, codexPermissions: { ...authoredPerms, writable_roots: ["/extra/root"] } },
      { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-absent", pendingIdAllowed: true } },
    );
    expect(offFork.ok).toBe(true);
    expect(v0178Off.sentCommands()).toHaveLength(1);
    expect(v0178Off.sentCommands()[0]).not.toContain("sandbox_workspace_write.");
    if (offFork.ok) {
      const note = offFork.warnings?.find((w) => w.includes("sandbox_workspace_write overrides on fork"));
      expect(note).toContain("network_access false instead of true");
      expect(note).toContain('writable_roots [] instead of ["/extra/root"]');
      expect(note).toContain("under [sandbox_workspace_write] in this seat's Codex config.toml");
      expect(note).toContain("Codex doesn't carry extra writable roots into a fork");
    }

    // A carried rebuild envelope gets the same treatment; with no configuration reader the note lists every field left out.
    const carriedEnvelope = { approvalPolicy: "never" as const, sandboxPolicy: {
      type: "workspace-write" as const, writable_roots: [], network_access: false, exclude_tmpdir_env_var: false, exclude_slash_tmp: false } };
    const v0178Carried = makeAdapter("0.178.0", undefined, { codexHome });
    const okCarried = await v0178Carried.adapter.launchHarness(
      { ...makeBinding(), cwd, codexRebuildPermissions: carriedEnvelope },
      { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-absent", pendingIdAllowed: true } },
    );
    expect(okCarried.ok).toBe(true);
    expect(v0178Carried.sentCommands()[0]).not.toContain("sandbox_workspace_write.");
    if (okCarried.ok) {
      expect(okCarried.warnings).toEqual(expect.arrayContaining([expect.stringContaining(
        "left them out (network_access=false, exclude_tmpdir_env_var=false, exclude_slash_tmp=false): the forked seat takes these from Codex's own configuration, which OpenRig couldn't read",
      )]));
    }

    // Older Codex 0.177.4 keeps the existing envelope arguments unchanged.
    const v0177 = makeAdapter("0.177.4", undefined, { codexHome });
    const okOlder = await v0177.adapter.launchHarness(
      { ...makeBinding(), cwd, codexPermissions: authoredPerms },
      { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-absent", pendingIdAllowed: true } },
    );
    expect(okOlder.ok).toBe(true);
    expect(v0177.sentCommands()[0]).toContain("sandbox_workspace_write.network_access=true");
    expect(v0177.sentCommands()[0]).toContain("--add-dir");
  });

  it("treats a stored writable_roots: [] like an omitted one on 0.178.0 resume, and keeps a nonempty list as a replacement", async () => {
    // Red before this change: every envelope row main stored reads back as an explicit writable_roots: [], and the 0.178.0
    // resume sent -c sandbox_workspace_write.writable_roots=[], which replaces the conversation's saved folders with the
    // working folder alone (git dirs, seat folder and pod state lost) on the managed route, the legacy route and restart.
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

    // 1b. A stored writable_roots: [] (every row main wrote) is the seat's own none too: left out, saved roots restored.
    const explicitEmptyRes = await v0178.adapter.launchHarness(
      { ...makeBinding(), cwd, teamPermissionDefault: false, codexPermissions: explicitEmptyPerms },
      { name: "dev-impl@demo", resumeToken: "thread-full" },
    );
    expect(explicitEmptyRes.ok).toBe(true);
    expect(v0178.sentCommands()[1]).not.toContain("sandbox_workspace_write.writable_roots");
    expect(v0178.sentCommands()[1]).toContain("sandbox_workspace_write.network_access=false");
    if (explicitEmptyRes.ok) expect(explicitEmptyRes.warnings).toBeUndefined();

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
        expect.stringContaining('set writable_roots to ["/custom/only"], which replaces the folders conversation thread-full saved'),
      ]);
      expect(explicitRes.warnings![0]).toContain(GIT_DIR_ROOT);
      expect(explicitRes.warnings![0]).toContain(SEAT_FOLDER_ROOT);
    }

    // 3. A carried codexRebuildPermissions with writable_roots: [] on buildResumeCommand leaves the key out too.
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
      expect(carriedEmpty.core).not.toContain("sandbox_workspace_write.writable_roots");
      expect(carriedEmpty.omittedDefaultWritableRoots).toBe(true);
      expect(carriedEmpty.warnings).toBeUndefined();
    }

    // 4. CodexResumeAdapter mirrors all three (omitted -> omit, stored [] -> omit, nonempty -> emit the list).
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
    expect(sentCommands()[1]).not.toContain("sandbox_workspace_write.writable_roots");
    if (legacyExplicitEmpty.ok) expect(legacyExplicitEmpty.warnings).toBeUndefined();

    const legacyExplicit = await resume.resume(
      "dev-impl@demo", "codex_id", "thread-full", cwd, null, undefined, undefined, undefined, undefined, undefined, false, undefined, explicitPerms,
    );
    expect(legacyExplicit.ok).toBe(true);
    expect(sentCommands()[2]).toContain('sandbox_workspace_write.writable_roots=["/custom/only"]');
    if (legacyExplicit.ok) {
      expect(legacyExplicit.warnings).toEqual([
        expect.stringContaining('set writable_roots to ["/custom/only"], which replaces'),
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

  it.each([
    ["finishes normally", false],
    ["times out", true],
  ] as const)("a POSIX version probe ends a background helper it started with its output sent elsewhere when it %s", async (_case, hangs) => {
    if (process.platform === "win32") return;
    const binDir = nodePath.join(tmpDir, `probe-helper-bin-${hangs ? "hang" : "exit"}`);
    fs.mkdirSync(binDir, { recursive: true });
    writeFakeCodexBin(binDir, "0.178.0");
    const pidFile = nodePath.join(binDir, "helper.pid");
    fs.writeFileSync(nodePath.join(binDir, "helper-wrapper"), [
      "#!/bin/sh",
      "sleep 30 </dev/null >/dev/null 2>&1 &",
      `echo "$!" > ${JSON.stringify(pidFile)}`,
      hangs ? "sleep 30 </dev/null >/dev/null 2>&1" : "exec \"$@\"",
    ].join("\n"), { mode: 0o755 });
    const searchPath = `${binDir}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`;
    const probe = await probeCodexVersion({ cwd: tmpDir, launchPath: searchPath, launchWrapper: ["helper-wrapper"], timeoutMs: hangs ? 600 : 10_000 });
    if (hangs) expect(probe.error).toContain("timed out");
    else expect(probe).toEqual({ value: "0.178.0" });
    const helperPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(helperPid) && helperPid > 0).toBe(true);
    // Gone, or a zombie waiting to be reaped. Red before this change, for a normal finish: the helper was still running.
    const deadline = Date.now() + 2000;
    let running = true;
    while (running && Date.now() < deadline) {
      try { process.kill(helperPid, 0); } catch { running = false; break; }
      try {
        const stat = execFileSync("ps", ["-o", "stat=", "-p", String(helperPid)], { encoding: "utf8" }).trim();
        if (!stat || stat.startsWith("Z")) running = false;
      } catch { running = false; }
      if (running) await new Promise((r) => setTimeout(r, 50));
    }
    try { process.kill(helperPid, "SIGKILL"); } catch { /* already gone */ }
    expect(running).toBe(false);
  });

  // Every signal the probe sends its process group goes while its own child still holds the group's id: with no helper left,
  // or after the last one ended, nothing is sent to a group whose id could have been reused.
  it.each([
    ["no helper", 'exec "$@"'],
    ["a helper that already ended", 'true </dev/null >/dev/null 2>&1 &\nwait\nexec "$@"'],
  ] as const)("a POSIX version probe signals its group only while its own child still holds it, with %s", async (_case, body) => {
    if (process.platform === "win32") return;
    const binDir = nodePath.join(tmpDir, `probe-owned-${body.length}`);
    fs.mkdirSync(binDir, { recursive: true });
    writeFakeCodexBin(binDir, "0.178.0");
    fs.writeFileSync(nodePath.join(binDir, "plain-wrapper"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const searchPath = `${binDir}:${nodePath.dirname(process.execPath)}:/usr/bin:/bin`;
    const realKill = process.kill.bind(process);
    const held: boolean[] = [];
    const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (pid < 0) {
        let alive = true;
        try { realKill(-pid, 0); } catch { alive = false; }
        held.push(alive);
      }
      return realKill(pid, signal);
    }) as typeof process.kill);
    try {
      expect(await probeCodexVersion({ cwd: tmpDir, launchPath: searchPath, launchWrapper: ["plain-wrapper"], timeoutMs: 10_000 }))
        .toEqual({ value: "0.178.0" });
    } finally {
      spy.mockRestore();
    }
    // Red before this change: the group was signalled after the probe's own child had exited and been reaped.
    expect(held.length).toBeGreaterThan(0);
    expect(held.every(Boolean)).toBe(true);
  });

  // A relaunch of a running Codex keeps the last-known roots only of a part whose discovery couldn't be read, an empty or partial
  // answer included, and uses a part's current roots when it answered, so a deliberate change still takes effect. The
  // production discovery functions, wired as the daemon wires them; the rollback to 0.177.4 writes every root as --add-dir.
  it.each([
    ["git metadata can't be read (an empty answer)", "git"],
    ["the team workspace is only partly prepared (a partial answer)", "team"],
    ["the workspace root was deliberately changed", "moved"],
  ] as const)("a flagless restart rolling back to 0.177.4 after %s keeps the roots it should", async (_case, change) => {
    if (process.platform === "win32") return;
    const base = nodePath.join(tmpDir, `parts-${change}`);
    const cwd = nodePath.join(base, "repo"), home = nodePath.join(base, "home"), codexHome = nodePath.join(base, "codex-home");
    const lockable = nodePath.join(base, "lockable"), sharedDocs = nodePath.join(base, "shared-docs");
    const gitDir = nodePath.join(cwd, ".git");
    for (const dir of [gitDir, home, lockable]) fs.mkdirSync(dir, { recursive: true });
    const firstWorkspace = nodePath.join(lockable, "work");
    let workspaceRoot = firstWorkspace;
    writeRollout(codexHome, "thread-parts", { cwd, runtime_workspace_roots: [cwd] });
    let currentVersion = "0.178.0";
    const proof = provenCodexResume("thread-parts");
    const { tmux } = makeTmux(proof.getPanePid);
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: makeFsOps(), sleep: async () => {}, codexHome,
      listProcesses: proof.listProcesses, readResumeEvidence: proof.readResumeEvidence,
      detectCodexVersion: async () => ({ value: currentVersion }),
      resolveGitAddDirs: resolveCodexGitAddDirs,
      prepareSeatFolder: () => SEAT_FOLDER_ROOT,
      prepareTeamWorkspace: (session, createDirs, reportUnavailable) =>
        prepareCodexTeamWorkspace(session, workspaceRoot, sharedDocs, home, createDirs, reportUnavailable),
    });
    const binding = { ...makeBinding(), cwd };
    const resumed = await adapter.launchHarness(binding, { name: "dev-impl@demo", resumeToken: "thread-parts" });
    expect(resumed.ok).toBe(true);
    if (change === "git") { fs.rmSync(gitDir, { recursive: true }); fs.writeFileSync(gitDir, `gitdir: ${nodePath.join(base, "missing")}\n`); }
    if (change === "team") { fs.rmSync(firstWorkspace, { recursive: true, force: true }); fs.chmodSync(lockable, 0o500); }
    if (change === "moved") workspaceRoot = nodePath.join(base, "new-work");
    currentVersion = "0.177.4";
    try {
      const rollback = await adapter.buildResumeCommand(binding, { name: "dev-impl@demo", resumeToken: "thread-parts",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] } });
      expect(rollback.ok, JSON.stringify(rollback)).toBe(true);
      if (!rollback.ok) return;
      const words = shellWordsOf(rollback.core);
      const addDirs = words.flatMap((word, index) => (word === "--add-dir" ? [words[index + 1]!] : []));
      // Red before this change, for the empty and the partial answer: that part's last-known root was dropped.
      expect(addDirs).toContain(gitDir);
      if (change === "moved") {
        expect(addDirs).not.toContain(firstWorkspace);
        expect(addDirs).toContain(workspaceRoot);
      } else {
        expect(addDirs).toContain(firstWorkspace);
      }
    } finally {
      fs.chmodSync(lockable, 0o700);
    }
  });

  it("refuses before stopping the predecessor only a fork Codex itself would refuse, and lets an unverifiable one through", async () => {
    // Red before this change: any workspace-write envelope fork with a launch_wrapper was refused here, though Codex would
    // have run it once the refused overrides were left out; and a profile Codex refuses to fork with wasn't caught.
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
      // A profile that sets network: Codex stops such a fork with its own error, so the handover refuses before cutover.
      fs.writeFileSync(nodePath.join(codexHome, "forky.config.toml"), "model = \"m\"\n\n[sandbox_workspace_write]\nnetwork_access = true\n");
      fs.writeFileSync(nodePath.join(codexHome, "plain.config.toml"), "model = \"m\"\n");
      const adapter = new CodexRuntimeAdapter({
        tmux,
        fsOps: profileFsOps(codexHome),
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
        node: { id: "n1", runtime: "codex", cwd, codexConfigProfile: "forky" },
        departingSessionName: "dev-impl@demo",
        forkSource: { kind: "native_id", value: "parent-1", pendingIdAllowed: true },
        onReplacementStarted,
      });

      expect(result).toMatchObject({
        ok: false,
        code: "successor_preflight_failed",
        replacementStarted: false,
      });
      if (!result.ok) {
        expect(result.message).toContain("Codex 0.178.0 won't fork a saved conversation with profile forky, because the profile sets sandbox_workspace_write");
        expect(result.message).toContain('"Cannot verify custom rules or additional directories when forking a saved thread."');
        expect(result.message).toContain("No agent was started.");
      }
      expect(signalPaneProcess).not.toHaveBeenCalled();
      expect(setRemainOnExit).not.toHaveBeenCalled();
      expect(respawnPane).not.toHaveBeenCalled();
      expect(onReplacementStarted).not.toHaveBeenCalled();

      // A read-only launch may keep a profile's sandbox_workspace_write (Codex's own exception); a profile without these
      // keys, and an envelope fork behind a launch wrapper, pass too: Codex would run them.
      const base: NodeBinding = {
        id: "b-fork", nodeId: "n1", tmuxSession: "dev-impl@demo", tmuxWindow: null, tmuxPane: "%1",
        cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd,
      };
      const forkSource = { kind: "native_id" as const, value: "parent-1", pendingIdAllowed: true };
      expect(await adapter.preflightLaunch({ ...base, codexConfigProfile: "forky", codexPermissions: { sandbox: "read-only", approval: "never" } }, { forkSource }))
        .toEqual({ ok: true });
      expect(await adapter.preflightLaunch({ ...base, codexConfigProfile: "plain" }, { forkSource })).toEqual({ ok: true });
      expect(await adapter.preflightLaunch({ ...base, launchWrapper: ["wrap-fork"], codexPermissions: { sandbox: "workspace-write", approval: "never" } }, { forkSource }))
        .toEqual({ ok: true });

      // The same refusal holds for a fork that isn't a handover, before anything is typed.
      const direct = await adapter.launchHarness({ ...base, codexConfigProfile: "forky" }, { name: "dev-impl@demo", forkSource });
      expect(direct.ok).toBe(false);
      if (!direct.ok) expect(direct.error).toContain("won't fork a saved conversation with profile forky");

      // Verified fork preflight passes and carries the checked decision into launch.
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

  it("allows first 0.178.0 in-place restart of legacy workspace-write seat without settings_drift, says which way the empty writable-roots form changes, and rejects real root drift", async () => {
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

      const makeRestart = (runningArgv: string[], codex: CodexRuntimeAdapter = adapter) => new CodexInPlaceRestart({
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
        codex,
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
      const noteOf = (p: unknown) => (p as { settings: { note: string } }).settings.note;
      // The note says which way the empty-roots form changes, and that the folders weren't compared. Red before: it said the
      // restart keeps the running Codex's settings, with no word about writable roots.
      expect(noteOf(plan)).toContain("the running Codex sends writable_roots=[], and the relaunch leaves it out");
      expect(noteOf(plan)).toContain("OpenRig didn't compare them");

      // A row main stored (writable_roots: [] written out) restarts the same way. Red before this change: its relaunch
      // kept writable_roots=[], replacing the conversation's saved folders on 0.178.0.
      const storedFromMain = validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never", writable_roots: [] });
      const mainRowTarget = { ...target, binding: { ...target.binding, codexPermissions: storedFromMain } };
      const mainRowPlan = await makeRestart(legacyArgv).plan(mainRowTarget);
      expect(mainRowPlan, JSON.stringify(mainRowPlan)).toMatchObject({ ok: true });
      const mainRowRelaunch = await adapter.buildResumeCommand(mainRowTarget.binding, {
        name: "dev-impl@demo", resumeToken: "tok-legacy-ww", preview: true,
        running: { networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: [] },
      });
      expect(mainRowRelaunch.ok).toBe(true);
      if (mainRowRelaunch.ok) {
        expect(mainRowRelaunch.core).not.toContain("sandbox_workspace_write.writable_roots");
        expect(mainRowRelaunch.omittedDefaultWritableRoots).toBe(true);
      }

      // A rollback to Codex below 0.178.0: the running Codex, which a 0.178.0 resume started, has no writable_roots, and
      // the relaunch for 0.177.4 sends writable_roots=[]. Red before this change: settings_drift.
      const olderAdapter = new CodexRuntimeAdapter({ tmux, fsOps: makeFsOps(), sleep: async () => {}, codexHome,
        detectCodexVersion: async () => ({ value: "0.177.4" }), resolveGitAddDirs: async () => [GIT_DIR_ROOT],
        prepareSeatFolder: () => SEAT_FOLDER_ROOT, listProcesses: () => [] });
      const resumedArgv = legacyArgv.filter((arg, index, all) =>
        arg !== "sandbox_workspace_write.writable_roots=[]" && all[index + 1] !== "sandbox_workspace_write.writable_roots=[]");
      const rollbackPlan = await makeRestart(resumedArgv, olderAdapter).plan(mainRowTarget);
      expect(rollbackPlan, JSON.stringify(rollbackPlan)).toMatchObject({ ok: true });
      expect(noteOf(rollbackPlan)).toContain("the running Codex leaves writable_roots out");
      expect(noteOf(rollbackPlan)).toContain("the relaunch sends writable_roots=[] in their place");
      // The same form on both sides changes nothing, so the note has no roots sentence.
      const sameFormPlan = await makeRestart(legacyArgv, olderAdapter).plan(mainRowTarget);
      expect(sameFormPlan, JSON.stringify(sameFormPlan)).toMatchObject({ ok: true });
      expect(noteOf(sameFormPlan)).not.toContain("Writable roots are the exception");
      const rollbackRelaunch = await olderAdapter.buildResumeCommand(mainRowTarget.binding, {
        name: "dev-impl@demo", resumeToken: "tok-legacy-ww", preview: true,
        running: { networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: [] },
      });
      expect(rollbackRelaunch.ok).toBe(true);
      if (rollbackRelaunch.ok) {
        expect(rollbackRelaunch.core).toContain("sandbox_workspace_write.writable_roots=[]");
        expect(rollbackRelaunch.envelopeRootsEmpty).toBe(true);
      }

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
      // Red before this change: "(config.toml can hold them)", which read as the profile's table there too.
      expect(preflight.error).toContain("take sandbox_workspace_write out of custom-ww.config.toml (the top level of config.toml, outside any profile, can hold them)");
    }
  });

  it("sends a fork whose selected profile is a [profiles.<name>] table in config.toml, and one that starts no conversation names that table", async () => {
    const codexHome = nodePath.join(tmpDir, "fork-nested-profile-home");
    const cwd = nodePath.join(tmpDir, "fork-nested-profile-cwd");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    const configPath = nodePath.join(codexHome, "config.toml");
    fs.writeFileSync(configPath, "[profiles.nested-ww.sandbox_workspace_write]\nnetwork_access = false\n");
    const realFs = { readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: () => {}, exists: (p: string) => fs.existsSync(p), mkdirp: () => {}, listFiles: () => [] };
    const binding: NodeBinding = { ...makeBinding(), nodeId: "node-nested-profile-fork", cwd, codexConfigProfile: "nested-ww" };
    const forkSource = { kind: "native_id" as const, value: "parent-thread-1", pendingIdAllowed: true };
    // What the fork typed into the pane (a staged launch script), and three panes after it: Codex's refusal printed by this
    // launch, an earlier launch's refusal above this launch's command with something else after it, and no refusal at all.
    const typed = "( . '/tmp/openrig-launch-fork.sh' )";
    const refusal = "Cannot verify custom rules or additional directories when forking a saved thread.";
    const panes = [
      ["this launch's refusal", `$ ${typed}\nOpenAI Codex (v0.178.0)\n${refusal}\n$ `, true],
      ["an earlier launch's refusal above this launch", `$ ( . '/tmp/openrig-launch-earlier.sh' )\n${refusal}\n$ ${typed}\nError: could not read the session\n$ `, false],
      ["no refusal", `$ ${typed}\n$ `, false],
    ] as const;
    for (const [, screen, quoted] of panes) {
      const { tmux, sentCommands } = makeTmux();
      (tmux as unknown as { capturePaneContent: unknown }).capturePaneContent = vi.fn(async () => screen);
      (tmux as unknown as { sendShellCommand: unknown }).sendShellCommand = vi.fn(async (target: string, command: string, _before?: unknown, options?: { onInvocation?: (text: string) => void }) => {
        options?.onInvocation?.(typed);
        const text = await tmux.sendText(target, command);
        return text.ok ? tmux.sendKeys(target, ["Enter"]) : text;
      });
      const { adapter } = makeAdapter("0.178.0", undefined, { tmux, fsOps: realFs, codexHome, detectCodexVersion: async () => ({ value: "0.178.0", raw: "codex-cli 0.178.0" }) });
      // Red before the table change: refused before launch ("won't fork ... nested-ww"), and the advice named nested-ww.config.toml.
      expect(await adapter.preflightLaunch(binding, { forkSource })).toMatchObject({ ok: true });
      const result = await adapter.launchHarness(binding, { name: "dev-impl@demo", forkSource });
      expect(sentCommands().filter((command) => command.includes(" fork 'parent-thread-1'"))).toHaveLength(1);
      const note = (result.ok ? result.warnings : undefined)?.find((w) => w.includes("[profiles.nested-ww] table"));
      expect(note).toContain(`[profiles.nested-ww] table in ${configPath}, which sets sandbox_workspace_write`);
      expect(note).toContain("take sandbox_workspace_write out of that table or fork without that profile");
      expect(note).not.toContain("nested-ww.config.toml");
      // Red before this change, for the earlier launch's refusal: it was quoted as this fork's.
      if (quoted) expect(note).toContain(`Codex 0.178.0 stopped this fork: "${refusal}"`);
      else {
        expect(note).toContain("The fork didn't start a conversation that OpenRig could read");
        expect(note).not.toContain("stopped this fork");
      }
    }
  });

  // A fork's retained roots are committed once its command is dispatched, as a fresh launch's and a resume's
  // are, so a later rollback below 0.178.0 still sends them; a fork whose command wasn't sent commits nothing.
  it("a dispatched fork commits its retained roots, so a rollback below 0.178.0 sends them; a fork that wasn't sent commits nothing", async () => {
    for (const sent of [true, false]) {
      let version = "0.178.0";
      const { tmux, sentCommands } = makeTmux();
      if (!sent) (tmux as unknown as { sendText: unknown }).sendText = vi.fn(async () => ({ ok: false as const, message: "pane gone" }));
      const { adapter } = makeAdapter("0.178.0", undefined, { tmux, detectCodexVersion: async () => ({ value: version }) });
      const fork = await adapter.launchHarness(makeBinding(), { name: "dev-impl@demo", forkSource: { kind: "native_id", value: "parent-thread", pendingIdAllowed: true } });
      expect(fork.ok).toBe(sent);
      if (sent) {
        expect(sentCommands()[0]).toContain(" fork 'parent-thread'");
        expect(sentCommands()[0]).not.toContain("--add-dir");
      }
      version = "0.177.4";
      const rolledBack = await adapter.buildResumeCommand(makeBinding(), { name: "dev-impl@demo", resumeToken: "thread-after-fork",
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] } });
      expect(rolledBack.ok).toBe(true);
      if (!rolledBack.ok) continue;
      // Red before this change, for the dispatched fork: no --add-dir, as if the fork had never left them out.
      if (sent) for (const dir of ALL_ADD_DIRS) expect(rolledBack.core).toContain(`--add-dir '${dir}'`);
      else expect(rolledBack.core).not.toContain("--add-dir");
    }
  });

  // A command buildResumeCommand built and a caller ran itself (the direct-native respawn) commits once that
  // caller reports its dispatch; built and never dispatched, it commits nothing.
  it("a built resume command commits its retained roots once its dispatch is reported, and not before", async () => {
    let version = "0.178.0";
    const { adapter } = makeAdapter("0.178.0", undefined, { detectCodexVersion: async () => ({ value: version }) });
    const running = { networkOverride: false, daemonOptOut: true, nonLoginShell: true, addDirs: [] as string[] };
    const built = await adapter.buildResumeCommand(makeBinding(), { name: "dev-impl@demo", resumeToken: "thread-direct", running });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    version = "0.177.4";
    const beforeDispatch = await adapter.buildResumeCommand(makeBinding(), { name: "dev-impl@demo", resumeToken: "thread-direct", running, preview: true });
    expect(beforeDispatch.ok && beforeDispatch.core).not.toContain("--add-dir");
    adapter.resumeCommandDispatched(built.command);
    const rolledBack = await adapter.buildResumeCommand(makeBinding(), { name: "dev-impl@demo", resumeToken: "thread-direct", running, preview: true });
    expect(rolledBack.ok).toBe(true);
    // Red before this change: there was no way to report it (the direct respawn never committed).
    if (rolledBack.ok) for (const dir of ALL_ADD_DIRS) expect(rolledBack.core).toContain(`--add-dir '${dir}'`);
  });
});

describe("mvschwarz/openrig#5016: what Codex 0.178 and later restore, read the way Codex reads it", () => {
  // Fixture shapes follow native Codex 0.178.0 rollouts (an owned-empty-roots resume and a fork child with no
  // additions), rewritten with neutral temporary paths. Each first line is the conversation's own session_meta.
  const SEAT = "worker@demo"; // a member name without a pod, so no pod state root joins the expected roots

  function folders() {
    const ws = nodePath.join(tmpDir, "workspace");
    const a1 = nodePath.join(tmpDir, "a1");
    const a2 = nodePath.join(tmpDir, "a2");
    for (const dir of [ws, a1, a2]) fs.mkdirSync(dir, { recursive: true });
    return { ws, a1, a2, home: nodePath.join(tmpDir, "codex-home") };
  }

  function sessionMeta(id: string, cwd: string, roots?: string[], extra: Record<string, unknown> = {}) {
    return { timestamp: "2026-04-01T00:00:00.000Z", type: "session_meta",
      payload: { id, session_id: id, cwd, ...(roots ? { runtime_workspace_roots: roots } : {}), cli_version: "0.177.4", source: "cli", ...extra } };
  }

  function managedProfile(writable: string[], network: "enabled" | "restricted") {
    return { type: "managed", file_system: { type: "restricted", entries: [
      { path: { type: "special", value: { kind: "root" } }, access: "read" },
      ...writable.map((path) => ({ path: { type: "path", path }, access: "write" })),
    ] }, network };
  }

  function settingsRecord(threadId: string, settings: Record<string, unknown>, at = "2026-04-01T00:01:00.000Z") {
    return { timestamp: at, type: "event_msg", payload: { type: "thread_settings_applied", thread_id: threadId,
      thread_settings: { model: "test-model", model_provider_id: "fixture", approvals_reviewer: "user", ...settings } } };
  }

  const turnContext = (cwd: string, roots: string[]) => ({ timestamp: "2026-04-01T00:00:01.000Z", type: "turn_context", payload: {
    cwd, approval_policy: "untrusted", sandbox_policy: { type: "workspace-write", writable_roots: roots, network_access: true,
      exclude_tmpdir_env_var: false, exclude_slash_tmp: false } } });
  const userMessage = { timestamp: "2026-04-01T00:00:02.000Z", type: "response_item", payload: { type: "message", role: "user",
    content: [{ type: "input_text", text: "Synthetic saved conversation marker." }] } };

  function writeNativeRollout(codexHome: string, threadId: string, lines: unknown[], trailing = "\n"): string {
    const dir = nodePath.join(codexHome, "sessions", "2026", "04", "01");
    fs.mkdirSync(dir, { recursive: true });
    const rolloutPath = nodePath.join(dir, `rollout-2026-04-01T00-00-00-${threadId}.jsonl`);
    fs.writeFileSync(rolloutPath, lines.map((line) => JSON.stringify(line)).join("\n") + trailing);
    return rolloutPath;
  }

  function seatAdapter(version: string, token: string | undefined, home: string, a1: string, a2: string,
    extra: Partial<ConstructorParameters<typeof CodexRuntimeAdapter>[0]> = {}) {
    return makeAdapter(version, token, { codexHome: home, resolveGitAddDirs: async () => [a1], prepareSeatFolder: () => a2,
      prepareTeamWorkspace: undefined, ...extra });
  }

  it("uses the conversation's newest own settings record: an empty one, one without folders, and one that differs from its metadata", async () => {
    // Red before this change: the reader only read a top-level payload.runtime_workspace_roots (in practice the first-line
    // session_meta), walking past every settings record. Each case below reported [workspace, a1, a2] and warned nothing,
    // while Codex 0.178.0 restores [] here (native owned-empty-roots fixture), the working folder only, or [workspace, a1].
    const { ws, a1, a2, home } = folders();
    const meta = sessionMeta("t-empty", ws, [ws, a1, a2]);
    writeNativeRollout(home, "t-empty", [meta, turnContext(ws, [a1, a2]), userMessage,
      settingsRecord("t-empty", { cwd: ws, runtime_workspace_roots: [], approval_policy: "untrusted", permission_profile: managedProfile([ws, a1, a2], "enabled") }),
      settingsRecord("t-empty", { cwd: ws, runtime_workspace_roots: [], approval_policy: "untrusted", permission_profile: managedProfile([], "restricted"),
        active_permission_profile: { id: ":read-only" } }, "2026-04-01T00:02:00.000Z"),
    ]);
    expect(inspectCodexThreadSavedRoots("t-empty", home, ws)).toMatchObject({ state: "explicit", source: "settings", roots: [] });

    const { adapter } = seatAdapter("0.178.0", "t-empty", home, a1, a2);
    const empty = await adapter.launchHarness({ ...makeBinding(), cwd: ws, teamPermissionDefault: false }, { name: SEAT, resumeToken: "t-empty" });
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.warnings).toEqual(expect.arrayContaining([
        expect.stringContaining(`Its saved folder list is empty, so Codex restores no workspace folder, not even its working folder, and the resumed seat can't write in ${ws}, ${a1}, ${a2}.`),
      ]));
    }

    // An own settings record without a folder list means the working folder only; it never falls back to the metadata.
    writeNativeRollout(home, "t-absent", [sessionMeta("t-absent", ws, [ws, a1, a2]), userMessage,
      settingsRecord("t-absent", { cwd: ws, approval_policy: "untrusted", permission_profile: managedProfile([ws], "enabled") })]);
    expect(inspectCodexThreadSavedRoots("t-absent", home, ws)).toMatchObject({ state: "missing_metadata", source: "settings" });
    const absent = await seatAdapter("0.178.0", "t-absent", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, teamPermissionDefault: false }, { name: SEAT, resumeToken: "t-absent" });
    if (absent.ok) expect(absent.warnings).toEqual(expect.arrayContaining([expect.stringContaining("Its saved settings name no folders")]));

    // A record that keeps only part of the metadata's list, with another conversation's newer record after it (ignored).
    writeNativeRollout(home, "t-part", [sessionMeta("t-part", ws, [ws, a1, a2]), userMessage,
      settingsRecord("t-part", { cwd: ws, runtime_workspace_roots: [ws, a1], approval_policy: "untrusted" }),
      settingsRecord("t-other", { cwd: ws, runtime_workspace_roots: [ws, a1, a2], approval_policy: "untrusted" }, "2026-04-01T00:03:00.000Z")]);
    expect(inspectCodexThreadSavedRoots("t-part", home, ws)).toMatchObject({ state: "explicit", source: "settings", roots: [ws, a1] });
    const part = await seatAdapter("0.178.0", "t-part", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, teamPermissionDefault: false }, { name: SEAT, resumeToken: "t-part" });
    expect(part.ok).toBe(true);
    if (part.ok) {
      const note = part.warnings?.find((w) => w.includes("refuses --add-dir on resume"));
      expect(note).toContain(`They don't include ${a2}, so the resumed seat can't write there.`);
      expect(note).not.toContain(a1);
    }

    // With no settings record at all, the first-line metadata's list is what Codex restores, and all of it is covered.
    writeNativeRollout(home, "t-meta", [sessionMeta("t-meta", ws, [ws, a1, a2]), userMessage]);
    expect(inspectCodexThreadSavedRoots("t-meta", home, ws)).toMatchObject({ state: "explicit", source: "session_meta", roots: [ws, a1, a2] });
    const covered = await seatAdapter("0.178.0", "t-meta", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, teamPermissionDefault: false }, { name: SEAT, resumeToken: "t-meta" });
    if (covered.ok) expect(covered.warnings).toBeUndefined();
  });

  it("never reads a fork child's copies of its parent's metadata or settings as its own", async () => {
    // Red before this change: the tail walk stopped at line 2, the parent's session_meta copied into the child, and
    // reported the parent's [workspace, a1, a2] for the child, so resuming a forked seat warned nothing (native fork fixture).
    const { ws, a1, a2, home } = folders();
    const parent = "p-0001";
    const child = "c-0002";
    const copied = [sessionMeta(child, ws, [ws], { forked_from_id: parent, cli_version: "0.178.0" }), sessionMeta(parent, ws, [ws, a1, a2]),
      turnContext(ws, [a1, a2]), userMessage,
      settingsRecord(parent, { cwd: ws, runtime_workspace_roots: [ws, a1, a2], approval_policy: "untrusted", permission_profile: managedProfile([ws, a1, a2], "enabled") }),
      userMessage, { timestamp: "2026-04-01T00:04:00.000Z", type: "event_msg", payload: { type: "turn_aborted" } }];
    writeNativeRollout(home, child, [...copied,
      settingsRecord(child, { cwd: ws, runtime_workspace_roots: [ws], approval_policy: "untrusted", permission_profile: managedProfile([ws], "restricted") }, "2026-04-01T00:05:00.000Z")]);
    expect(inspectCodexThreadSavedRoots(child, home, ws)).toMatchObject({ state: "explicit", source: "settings", roots: [ws] });

    const resumed = await seatAdapter("0.178.0", child, home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, teamPermissionDefault: false }, { name: SEAT, resumeToken: child });
    expect(resumed.ok).toBe(true);
    if (resumed.ok) expect(resumed.warnings).toEqual(expect.arrayContaining([expect.stringContaining(`They don't include ${a1}, ${a2}`)]));

    // Before the child writes a record of its own, only its own first line counts, never the copied parent records.
    const childHome = nodePath.join(tmpDir, "child-home");
    writeNativeRollout(childHome, child, copied);
    expect(inspectCodexThreadSavedRoots(child, childHome, ws)).toMatchObject({ state: "explicit", source: "session_meta", roots: [ws] });
  });

  it("re-points the saved working folder at the resume's -C, and never lists the working folder as missing", async () => {
    // Red before this change: the saved working folder wasn't re-pointed, so a moved seat read [old, a1] as restored, and an
    // empty saved list listed the working folder itself as a folder the seat couldn't write.
    const { ws, a1, a2, home } = folders();
    const oldWs = nodePath.join(tmpDir, "old-workspace");
    writeNativeRollout(home, "t-moved", [sessionMeta("t-moved", oldWs, [oldWs, a1]), userMessage,
      settingsRecord("t-moved", { cwd: oldWs, runtime_workspace_roots: [oldWs, a1, oldWs], approval_policy: "untrusted" })]);
    expect(inspectCodexThreadSavedRoots("t-moved", home, ws)).toMatchObject({ state: "explicit", roots: [ws, a1] });

    const moved = await seatAdapter("0.178.0", "t-moved", home, a1, a2, { prepareTeamWorkspace: () => [oldWs, ws] }).adapter.launchHarness(
      { ...makeBinding(), cwd: ws }, { name: SEAT, resumeToken: "t-moved" });
    expect(moved.ok).toBe(true);
    if (moved.ok) {
      const note = moved.warnings?.find((w) => w.includes("refuses --add-dir on resume"));
      expect(note).toContain(`They don't include ${oldWs}, ${a2}, so the resumed seat can't write there.`);
      expect(note).not.toContain(`${ws},`);
    }
  });

  it("names a resume's permission arguments that replace a different saved choice, and removes none of them", async () => {
    // Red before this change: nothing compared them, so a resume silently replaced a conversation's own read-only or
    // approval choice with the seat's flags (the native read-only-overridden control).
    const { ws, a1, a2, home } = folders();
    writeNativeRollout(home, "t-ro", [sessionMeta("t-ro", ws, [ws]), userMessage,
      settingsRecord("t-ro", { cwd: ws, runtime_workspace_roots: [ws, a1, a2], approval_policy: "untrusted",
        permission_profile: managedProfile([], "restricted"), active_permission_profile: { id: ":read-only" } })]);

    // The plain floor with Codex's network-on default: sandbox and network differ; approval isn't sent, so isn't compared.
    const floor = seatAdapter("0.178.0", "t-ro", home, a1, a2, { readNetworkDefault: async () => ({ apply: true as const, elapsedMs: 0 }) });
    const floorResume = await floor.adapter.launchHarness({ ...makeBinding(), cwd: ws, teamPermissionDefault: false }, { name: SEAT, resumeToken: "t-ro" });
    expect(floorResume.ok).toBe(true);
    expect(floor.sentCommands()[0]).toContain(" -s workspace-write");
    expect(floor.sentCommands()[0]).toContain("sandbox_workspace_write.network_access=true");
    if (floorResume.ok) {
      expect(floorResume.warnings).toEqual([
        "Codex 0.178.0 resumes conversation t-ro with this seat's permissions, which replace the ones it last ran with: sandbox workspace-write (it last ran with read-only); network on (it last ran with off). To keep the conversation's own choice, set the seat's permissions to match (rig seat set-permissions).",
      ]);
    }

    // An envelope: approval is sent, and differs.
    const envelope = await seatAdapter("0.178.0", "t-ro", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, codexPermissions: { sandbox: "read-only", approval: "never" } }, { name: SEAT, resumeToken: "t-ro" });
    if (envelope.ok) {
      expect(envelope.warnings).toEqual([expect.stringContaining("approval never (it last ran with untrusted)")]);
      expect(envelope.warnings![0]).not.toContain("sandbox read-only (");
    }

    // A matching saved choice, and a conversation without its own settings record, get no note.
    writeNativeRollout(home, "t-same", [sessionMeta("t-same", ws, [ws]), userMessage,
      settingsRecord("t-same", { cwd: ws, runtime_workspace_roots: [ws, a1, a2], approval_policy: "never", permission_profile: managedProfile([ws], "enabled") })]);
    const same = await seatAdapter("0.178.0", "t-same", home, a1, a2).adapter.launchHarness({ ...makeBinding(), cwd: ws,
      codexPermissions: validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never", network_access: true }) }, { name: SEAT, resumeToken: "t-same" });
    if (same.ok) expect(same.warnings).toBeUndefined();

    // Full access: Codex records it as a disabled sandbox; the same choice gets no note, a saved read-only one does.
    writeNativeRollout(home, "t-full", [sessionMeta("t-full", ws, [ws]), userMessage,
      settingsRecord("t-full", { cwd: ws, runtime_workspace_roots: [ws, a1, a2], approval_policy: "never", permission_profile: { type: "disabled" } })]);
    const full = seatAdapter("0.178.0", "t-full", home, a1, a2);
    const fullResume = await full.adapter.launchHarness({ ...makeBinding(), cwd: ws, launchPosture: "full_bypass" }, { name: SEAT, resumeToken: "t-full" });
    expect(full.sentCommands()[0]).toContain(" -s danger-full-access -a never");
    expect(full.sentCommands()[0]).not.toContain("--add-dir");
    if (fullResume.ok) expect(fullResume.warnings).toBeUndefined();
    // Full access writes anywhere, so an empty saved folder list isn't named as folders it can't write.
    writeNativeRollout(home, "t-full-empty", [sessionMeta("t-full-empty", ws, [ws]), userMessage,
      settingsRecord("t-full-empty", { cwd: ws, runtime_workspace_roots: [], approval_policy: "never", permission_profile: { type: "disabled" } })]);
    const fullEmpty = await seatAdapter("0.178.0", "t-full-empty", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, launchPosture: "full_bypass" }, { name: SEAT, resumeToken: "t-full-empty" });
    if (fullEmpty.ok) expect(fullEmpty.warnings).toBeUndefined();
    const fullOverRo = await seatAdapter("0.178.0", "t-ro", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, launchPosture: "full_bypass" }, { name: SEAT, resumeToken: "t-ro" });
    if (fullOverRo.ok) expect(fullOverRo.warnings).toEqual([expect.stringContaining("sandbox danger-full-access (it last ran with read-only); approval never (it last ran with untrusted)")]);

    // The legacy restore route compares the same way.
    const { tmux, sentCommands } = makeTmux();
    const restore = new CodexResumeAdapter(tmux, { codexHome: home, codexVersion: async () => "0.178.0",
      resolveGitAddDirs: async () => [a1], prepareSeatFolder: () => a2, pollMs: 1, maxWaitMs: 1, sleep: async () => {}, listProcesses: () => [] });
    const legacy = await restore.resume(SEAT, "codex_id", "t-ro", ws, null, undefined, undefined, undefined, undefined, undefined, false, undefined,
      { sandbox: "read-only", approval: "never" });
    expect(sentCommands()[0]).toContain(" -s read-only -a never");
    if (legacy.ok) expect(legacy.warnings).toEqual([expect.stringContaining("approval never (it last ran with untrusted)")]);
  });

  it("resumes and forks read-only and filesystem envelopes on 0.178.0 without --add-dir or a refusal", async () => {
    // Red before this change: these weren't covered on 0.178.0; a filesystem fork's path through the new fork rules was unchecked.
    const { ws, a1, a2, home } = folders();
    writeNativeRollout(home, "t-env", [sessionMeta("t-env", ws, [ws]), userMessage]);
    const readOnly = { sandbox: "read-only" as const, approval: "on-request" as const };
    const ro = seatAdapter("0.178.0", "t-env", home, a1, a2);
    const roResume = await ro.adapter.launchHarness({ ...makeBinding(), cwd: ws, codexPermissions: readOnly }, { name: SEAT, resumeToken: "t-env" });
    expect(roResume.ok).toBe(true);
    expect(ro.sentCommands()[0]).toContain(" -s read-only -a on-request");
    expect(ro.sentCommands()[0]).not.toContain("--add-dir");
    if (roResume.ok) expect(roResume.warnings).toBeUndefined();
    const roFork = await ro.adapter.launchHarness({ ...makeBinding(), cwd: ws, codexPermissions: readOnly },
      { name: SEAT, forkSource: { kind: "native_id", value: "t-env", pendingIdAllowed: true } });
    expect(roFork.ok).toBe(true);
    expect(ro.sentCommands()[1]).toContain(" -s read-only -a on-request");
    expect(ro.sentCommands()[1]).toContain(" fork 't-env'");

    const filesystem = validateCodexMemberPermissions({ filesystem: { ":root": "read", ":workspace_roots": "write" }, approval: "never", network_access: true });
    const fsSeat = seatAdapter("0.178.0", undefined, home, a1, a2, { verifyFilesystemPolicy: async () => ({ ok: true as const, verified: true as const }) });
    const fsFork = await fsSeat.adapter.launchHarness({ ...makeBinding(), cwd: ws, codexPermissions: filesystem },
      { name: SEAT, forkSource: { kind: "native_id", value: "t-env", pendingIdAllowed: true } });
    expect(fsFork.ok).toBe(true);
    const fsCmd = fsSeat.sentCommands()[0]!;
    expect(fsCmd).toContain(`default_permissions="openrig-seat"`);
    expect(fsCmd).toContain("network={enabled=true}");
    expect(fsCmd).not.toContain("--add-dir");
    expect(fsCmd).not.toContain("sandbox_workspace_write.");
    if (fsFork.ok) expect((fsFork.warnings ?? []).some((w) => w.includes("refuses"))).toBe(false);
    expect(codexRequestedPolicy(fsCmd)).toEqual({ sandbox: "permissions:openrig-seat", approval: "never", network: true });
  });

  it("reads 0.179.0 like 0.178.0 and names a prerelease, keeping --add-dir for a 0.178.0 prerelease before alpha.7", async () => {
    // Red before this change: 0.178.0-alpha.3 left --add-dir out. Codex 0.178.0-alpha.1 and alpha.4 accept --add-dir on
    // resume and, with it left out, restore none of the saved folders; alpha.7 refuses it.
    const cases: Array<[string, boolean, string | undefined]> = [
      ["0.179.0", false, undefined],
      ["0.178.0-alpha.3", true, "Codex 0.178.0-alpha.3 is a prerelease that OpenRig treats as older than 0.178.0, so it kept --add-dir on resume."],
      ["0.178.0-alpha.7", false, "Codex 0.178.0-alpha.7 is a prerelease, so OpenRig treated it as 0.178 and left out --add-dir on resume."],
      ["0.180.0-alpha.8", false, "Codex 0.180.0-alpha.8 is a prerelease, so OpenRig treated it as 0.180 and left out --add-dir on resume."],
      ["0.177.5-alpha.1", true, "Codex 0.177.5-alpha.1 is a prerelease that OpenRig treats as older than 0.178.0, so it kept --add-dir on resume."],
    ];
    for (const [version, keeps, note] of cases) {
      const { adapter, sentCommands } = makeAdapter(version, "thread-1");
      const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@demo", resumeToken: "thread-1" });
      expect(result.ok).toBe(true);
      expect(sentCommands()[0]!.includes("--add-dir")).toBe(keeps);
      const warnings = result.ok ? result.warnings ?? [] : [];
      if (note) expect(warnings[0]).toContain(note);
      else expect(warnings.some((w) => w.includes("prerelease"))).toBe(false);
    }
  });

  it("doesn't count a legacy resume that Codex draws and then refuses", async () => {
    // Red before this change: Codex 0.178.0 and later draw their header and composer for about half a second, then print
    // "Cannot confirm --add-dir in the current workspace before resuming." and exit. The first poll saw the composer and
    // the restore reported the seat resumed while the pane was back at its shell.
    const { tmux } = makeTmux();
    let captures = 0;
    vi.mocked(tmux.capturePaneContent).mockImplementation(async () => ++captures === 1
      ? "OpenAI Codex (v0.178.0)\n› Ask Codex to do anything"
      : "$ /bin/sh launch.sh\nError: Cannot confirm --add-dir in the current workspace before resuming.\n$ ");
    vi.mocked(tmux.getPaneCommand).mockImplementation(async () => captures <= 1 ? "codex" : "bash");
    const restore = new CodexResumeAdapter(tmux, { codexVersion: async () => "0.178.0", pollMs: 1, maxWaitMs: 1,
      sleep: async () => {}, listProcesses: () => [] });
    const result = await restore.resume("dev-impl@demo", "codex_id", "thread-1", "/repo");
    expect(result.ok).toBe(false);
  });

  it("resumes codex_last on 0.178.0 with --last, and says it can't check what --last restores", async () => {
    // Red before this change: not covered; --last is never replaced by an id, nor an id by --last.
    const { tmux, sentCommands } = makeTmux();
    const restore = new CodexResumeAdapter(tmux, { codexVersion: async () => "0.178.0", resolveGitAddDirs: async () => [GIT_DIR_ROOT],
      prepareSeatFolder: () => SEAT_FOLDER_ROOT, pollMs: 1, maxWaitMs: 1, sleep: async () => {}, listProcesses: () => [] });
    const result = await restore.resume("dev-impl@demo", "codex_last", null, "/repo");
    expect(sentCommands()[0]).toContain(" resume --last");
    expect(sentCommands()[0]).not.toContain("--add-dir");
    if (result.ok) {
      expect(result.warnings).toEqual([
        `Codex 0.178.0 refuses --add-dir on resume, so OpenRig left it out; Codex restores the folders the latest conversation (--last) saved instead. OpenRig couldn't check which ones (Codex itself picks the conversation --last resumes), so the resumed seat may not be able to write in ${GIT_DIR_ROOT}, ${SEAT_FOLDER_ROOT}.`,
      ]);
    }
  });

  it("prints the recovery command in the same resume form the managed resume runs", async () => {
    // Red before this change: the printed command kept -c sandbox_workspace_write.writable_roots=[] for an envelope whose
    // executed 0.178.0 resume left it out, so running the printed command replaced the conversation's saved folders.
    const storedFromMain = validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never", writable_roots: [] });
    const omitted = validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never" });
    const listed = validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never", writable_roots: ["/work/a"] });
    const tableOf = (command: string) => shellWordsOf(command).filter((word) => word.startsWith("sandbox_workspace_write."));
    for (const permissions of [storedFromMain, omitted, listed]) {
      const display = buildCodexResumeDisplay("tok-1", { codexPermissions: permissions }).command;
      const built = await makeAdapter("0.178.0").adapter.buildResumeCommand({ ...makeBinding(), codexPermissions: permissions }, {
        name: "dev-impl@demo", resumeToken: "tok-1", preview: true,
        running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: [] },
      });
      expect(built.ok).toBe(true);
      if (built.ok) expect(tableOf(display)).toEqual(tableOf(built.core));
      expect(display.includes("writable_roots")).toBe(permissions === listed);
    }
  });

  it("reads a rollout from its end in chunks without splitting a record, skipping a last line still being written", () => {
    // Red before this change: the reader looked only at the last 1 MiB and fell back to the first line beyond it.
    const { ws, a1, home } = folders();
    const record = settingsRecord("t-big", { cwd: ws, runtime_workspace_roots: [ws, a1], approval_policy: "untrusted" });
    const head = [sessionMeta("t-big", ws, [ws]), userMessage].map((line) => JSON.stringify(line)).join("\n") + "\n";
    const filler = (length: number) => JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "y".repeat(Math.max(0, length - 80)) } }).padEnd(length - 1, " ") + "\n";
    const recordLine = JSON.stringify(record) + "\n";
    // The 1 MiB chunk boundary from the end falls inside the record line.
    const before = head + filler(1536 * 1024);
    const after = filler(1024 * 1024 - Math.floor(recordLine.length / 2));
    const rolloutPath = writeNativeRollout(home, "t-big", [], "");
    fs.writeFileSync(rolloutPath, before + recordLine + after);
    expect(inspectCodexThreadSavedRoots("t-big", home, ws)).toMatchObject({ state: "explicit", source: "settings", roots: [ws, a1] });

    // A newer record a running Codex is still writing (no newline yet) is skipped, not read as unreadable.
    fs.appendFileSync(rolloutPath, JSON.stringify(settingsRecord("t-big", { cwd: ws, runtime_workspace_roots: [ws] })).slice(0, 120));
    const seen: boolean[] = [];
    const scan = scanRolloutTail(rolloutPath, "t-big", '"thread_settings_applied"', 8 * 1024 * 1024, (line, terminated) => {
      seen.push(terminated);
      return terminated ? JSON.parse(line).payload.thread_settings.runtime_workspace_roots as string[] : undefined;
    });
    expect(seen).toEqual([false, true]);
    expect(scan?.found).toEqual([ws, a1]);
    expect(inspectCodexThreadSavedRoots("t-big", home, ws)).toMatchObject({ state: "explicit", roots: [ws, a1] });

    // A bound that stops short of the record says so: it never reports the first line's list as what Codex restores.
    const bounded = scanRolloutTail(rolloutPath, "t-big", '"thread_settings_applied"', 512 * 1024, () => undefined);
    expect(bounded).toMatchObject({ found: undefined, reachedStart: false });
    // A malformed complete record is unreadable, not skipped in favour of an older one.
    fs.appendFileSync(rolloutPath, "\n" + '{"type":"event_msg","payload":{"type":"thread_settings_applied","thread_id":"t-big"\n');
    expect(inspectCodexThreadSavedRoots("t-big", home, ws)).toMatchObject({ state: "unavailable" });
  });

  it("a rollout whose first line names no thread is unavailable, and a record starting exactly at the scan bound is read", () => {
    const { ws, a1, home } = folders();
    // A first line that isn't this thread's session_meta (no id) fails closed, whatever follows.
    const noId = writeNativeRollout(home, "t-no-id", [], "");
    fs.writeFileSync(noId, JSON.stringify({ type: "event_msg", payload: { cwd: ws } }) + "\n"
      + JSON.stringify(settingsRecord("t-no-id", { cwd: ws, runtime_workspace_roots: [ws, a1] })) + "\n");
    expect(inspectCodexThreadSavedRoots("t-no-id", home, ws)).toMatchObject({ state: "unavailable" });

    // The newest record begins exactly at the bound, right after a newline: it's whole, so it's read.
    // Red before this change: the reader skipped it, so the bounded read found nothing.
    const bound = 1024 * 1024;
    const recordLine = JSON.stringify(settingsRecord("t-edge", { cwd: ws, runtime_workspace_roots: [ws, a1] })) + "\n";
    const rolloutPath = writeNativeRollout(home, "t-edge", [], "");
    fs.writeFileSync(rolloutPath, JSON.stringify(sessionMeta("t-edge", ws, [ws])) + "\n" + "z".repeat(4096) + "\n"
      + recordLine + "y".repeat(bound - recordLine.length - 1) + "\n");
    const scan = scanRolloutTail(rolloutPath, "t-edge", '"thread_settings_applied"', bound, (line, terminated) =>
      terminated ? JSON.parse(line).payload.thread_settings.runtime_workspace_roots as string[] : undefined);
    expect(scan).toMatchObject({ found: [ws, a1], reachedStart: false });
    // One byte less and the record is cut by the bound: never read.
    expect(scanRolloutTail(rolloutPath, "t-edge", '"thread_settings_applied"', bound - 1, () => "seen")).toMatchObject({ found: undefined, reachedStart: false });
  });

  it("names Codex's own fork refusals for a profile, and reads the configured workspace-write values a fork gets", () => {
    const refusal = (profileConfig: Record<string, unknown>, launchArgs: string) =>
      codexForkProfileRefusal({ codexVersion: "0.178.0", profile: "p", profileConfig, launchArgs });
    expect(refusal({ network: { enabled: true } }, " -p 'p'")).toContain("because the profile sets network");
    expect(refusal({ sandbox_workspace_write: { network_access: true } }, " -p 'p' -s read-only -a never")).toBeUndefined();
    expect(refusal({ permissions: { mine: {} } }, ` -p 'p' -a never -c 'default_permissions="openrig-seat"'`))
      .toContain('"Cannot verify local permission rules when forking."');
    expect(refusal({ permissions: { mine: {} }, default_permissions: ":workspace" }, " -p 'p'")).toBeUndefined();
    expect(refusal({ model: "m" }, " -p 'p'")).toBeUndefined();

    expect(configuredWorkspaceWrite({ config: { sandbox_workspace_write: { network_access: true } } }, { requirements: null }))
      .toEqual({ network_access: true, exclude_tmpdir_env_var: false, exclude_slash_tmp: false });
    expect(configuredWorkspaceWrite({ config: {} }, { requirements: null }))
      .toEqual({ network_access: false, exclude_tmpdir_env_var: false, exclude_slash_tmp: false });
    expect(configuredWorkspaceWrite({ config: {} }, { requirements: { network: { enabled: false } } })).toBeUndefined();
  });

  it("names the working folder when a saved folder list that isn't empty leaves it out", () => {
    // Red before this change: only an empty saved list counted the working folder as lost, so with every other expected
    // folder covered this returned no warning. Codex restores a saved list exactly as it is and adds the working folder
    // only when there is no list (core config/mod.rs at rust-v0.178.0).
    const saved = { state: "explicit" as const, source: "settings" as const, cwd: "/example/workspace", roots: ["/example/extra"] };
    const base = { codexVersion: "0.178.0", threadId: "t-roots", cwd: "/example/workspace", expectedRoots: ["/example/workspace", "/example/extra"] };
    const warning = codexOmittedRootsWarning({ ...base, saved });
    expect(warning).toContain("/example/workspace");
    expect(warning).toContain("They don't include its working folder (/example/workspace), so the resumed seat can't write there");
    // Full access and read-only seats are asked with no expected folders, and get no warning.
    expect(codexOmittedRootsWarning({ ...base, expectedRoots: [], saved })).toBeUndefined();
    // A saved list with the working folder, and a writable_roots list that replaces the saved one (Codex adds the working
    // folder to it), are unchanged.
    expect(codexOmittedRootsWarning({ ...base, saved: { ...saved, roots: ["/example/workspace", "/example/extra"] } })).toBeUndefined();
    expect(codexOmittedRootsWarning({ ...base, saved, replacedBy: ["/example/extra"] })).toBeUndefined();
  });

  it("names every folder a seat's writable_roots replaces, saved ones OpenRig doesn't expect included, and how to keep them", () => {
    // Red before this change (#4925): with writable_roots set, the note compared only OpenRig's expected folders with the
    // list, so a folder the conversation saved that OpenRig doesn't expect went unnamed (Codex 0.179.0 dropped all four
    // saved extra folders and the note named three), and it named no way to keep them on the same conversation.
    const base = { codexVersion: "0.179.0", threadId: "t-replaced", cwd: "/example/workspace",
      expectedRoots: ["/example/state", "/example/workspace/.git", "/example/seat"] };
    const saved = { state: "explicit" as const, source: "settings" as const, cwd: "/example/workspace",
      roots: ["/example/workspace", "/example/state", "/example/workspace/.git", "/example/seat", "/example/shared"] };
    const replacedBy = ["/example/newroot"];
    const replaced = `Codex 0.179.0 refuses --add-dir on resume, so OpenRig left it out. This seat's codex_permissions set writable_roots to ["/example/newroot"], which replaces the folders conversation t-replaced saved`;
    const keep = "To keep them on this same conversation, add them to writable_roots in this seat's codex_permissions (rig seat set-permissions --codex-permissions), then stop the seat with rig seat stop and launch it with rig launch (for a seat outside a pod, with --snapshot-id), which resumes this conversation with that list in place of the saved one.";

    // The four saved folders, each once, and never the working folder (Codex adds it to a writable_roots list).
    expect(codexOmittedRootsWarning({ ...base, saved, replacedBy }))
      .toBe(`${replaced}, so the resumed seat can't write in /example/state, /example/workspace/.git, /example/seat, /example/shared. ${keep}`);
    // A saved folder the list keeps isn't named.
    expect(codexOmittedRootsWarning({ ...base, saved, replacedBy: ["/example/newroot", "/example/shared"] }))
      .toContain("so the resumed seat can't write in /example/state, /example/workspace/.git, /example/seat. To keep them");
    // With no saved list Codex would restore the working folder alone, so only OpenRig's expected folders are lost.
    expect(codexOmittedRootsWarning({ ...base, saved: { state: "missing_metadata", source: "settings", cwd: "/example/workspace" }, replacedBy }))
      .toBe(`${replaced}, so the resumed seat can't write in /example/state, /example/workspace/.git, /example/seat. ${keep}`);

    // A saved list OpenRig couldn't read: the expected folders the list leaves out are named, and the note says there may
    // be others rather than claiming the list is complete, even when the list holds every expected folder.
    const unread = { state: "unavailable" as const, reason: "its saved record wasn't found" };
    expect(codexOmittedRootsWarning({ ...base, saved: unread, replacedBy }))
      .toBe(`${replaced}. OpenRig couldn't check which ones (its saved record wasn't found), so the resumed seat can't write in /example/state, /example/workspace/.git, /example/seat, and may not be able to write in other folders it saved. ${keep}`);
    expect(codexOmittedRootsWarning({ ...base, saved: unread, replacedBy: [...base.expectedRoots] }))
      .toContain("OpenRig couldn't check which ones (its saved record wasn't found), so the resumed seat may not be able to write in some of them. To keep them");

    // Control: a list that holds every saved and expected folder, with or without the working folder, loses nothing.
    expect(codexOmittedRootsWarning({ ...base, saved, replacedBy: [...saved.roots] })).toBeUndefined();
    expect(codexOmittedRootsWarning({ ...base, saved, replacedBy: saved.roots.slice(1) })).toBeUndefined();
  });

  it("doesn't name a replaced folder the working folder or a listed root still covers, except where Codex keeps it read-only", () => {
    // Red before this change (#4925 review): exact paths were compared, so a saved subfolder of the working folder or of a
    // listed root was called unwritable. Codex writes anywhere below a writable root except the folders it keeps read-only
    // there, unless the list names them (codex-rs protocol permissions.rs default_read_only_subpaths_for_writable_root, at
    // rust-v0.179.0). None of these /example folders exist, so only the rules that don't depend on the disk apply here:
    // .git always, and .codex in the working folder; the next test covers the rest with real folders.
    const base = { codexVersion: "0.179.0", threadId: "t-covered", cwd: "/example/workspace", expectedRoots: ["/example/state"] };
    const savedWith = (...roots: string[]) => ({ state: "explicit" as const, source: "settings" as const, cwd: "/example/workspace",
      roots: ["/example/workspace", ...roots] });
    const lostOnly = (folders: string) => `which replaces the folders conversation t-covered saved, so the resumed seat can't write in ${folders}. To keep them`;

    // An ordinary subfolder of the working folder, and one of a listed root, are still writable.
    expect(codexOmittedRootsWarning({ ...base, saved: savedWith("/example/workspace/src"), replacedBy: ["/example/state", "/example/newroot"] }))
      .toBeUndefined();
    expect(codexOmittedRootsWarning({ ...base, saved: savedWith("/example/shared/child"), replacedBy: ["/example/state", "/example/shared"] }))
      .toBeUndefined();
    // Control: a folder outside every retained root is named, and so is a sibling whose name only starts like a listed root.
    expect(codexOmittedRootsWarning({ ...base, saved: savedWith("/example/outside", "/example/shared-other"), replacedBy: ["/example/state", "/example/shared"] }))
      .toContain(lostOnly("/example/outside, /example/shared-other"));
    // The working folder's .git is still named, and so is a folder inside it.
    expect(codexOmittedRootsWarning({ ...base, saved: savedWith("/example/workspace/.git"), replacedBy: ["/example/state"] }))
      .toContain(lostOnly("/example/workspace/.git"));
    expect(codexOmittedRootsWarning({ ...base, saved: savedWith("/example/workspace/.git/worktrees/one"), replacedBy: ["/example/state", "/example/shared"] }))
      .toContain(lostOnly("/example/workspace/.git/worktrees/one"));
    // Deeper down, Codex doesn't protect the name, so a nested repository's .git stays writable and isn't named.
    expect(codexOmittedRootsWarning({ ...base, saved: savedWith("/example/workspace/sub/.git"), replacedBy: ["/example/state"] }))
      .toBeUndefined();
    // Named in the list itself, a .git folder is writable.
    expect(codexOmittedRootsWarning({ ...base, saved: savedWith("/example/workspace/.git"), replacedBy: ["/example/state", "/example/workspace/.git"] }))
      .toBeUndefined();
    // The same holds for OpenRig's expected folders when the saved list couldn't be read: none is called unwritable.
    expect(codexOmittedRootsWarning({ ...base, expectedRoots: ["/example/workspace/build"], saved: { state: "unavailable", reason: "its saved record wasn't found" }, replacedBy: ["/example/newroot"] }))
      .toContain("so the resumed seat may not be able to write in some of them. To keep them");
  });

  it("reads what Codex keeps read-only inside a kept root from the disk: a .git file's gitdir, and .agents, .aws and .codex", () => {
    // Red before this change (#4925 review, round 2): a .git file's gitdir folder was counted as covered, and .agents, .aws
    // and .codex under a listed root were named whether or not they exist. Codex reads both from the disk (codex-rs
    // protocol/src/permissions.rs default_read_only_subpaths_for_writable_root and its gitdir reader, at rust-v0.179.0).
    const project = nodePath.join(tmpDir, "project");
    const shared = nodePath.join(tmpDir, "shared");
    const metadata = nodePath.join(project, "repo-metadata");
    for (const dir of [project, shared, metadata]) fs.mkdirSync(dir, { recursive: true });
    const elsewhere = nodePath.join(tmpDir, "elsewhere");
    const warn = (folder: string, replacedBy: string[]) => codexOmittedRootsWarning({ codexVersion: "0.179.0", threadId: "t-disk",
      cwd: project, expectedRoots: [], saved: { state: "explicit", source: "settings", cwd: project, roots: [project, folder] }, replacedBy });
    const named = (folder: string) => `so the resumed seat can't write in ${folder}. To keep them`;

    // 1. The folder the working folder's .git file points to, by an absolute or a relative gitdir, stays read-only.
    expect(warn(metadata, [elsewhere])).toBeUndefined();
    fs.writeFileSync(nodePath.join(project, ".git"), `gitdir: ${metadata}\n`);
    expect(warn(metadata, [elsewhere])).toContain(named(metadata));
    fs.writeFileSync(nodePath.join(project, ".git"), "gitdir: repo-metadata\n");
    expect(warn(metadata, [elsewhere])).toContain(named(metadata));

    // 2-3. .agents and .aws under a listed root: writable while they don't exist, read-only once they're folders.
    for (const name of [".agents", ".aws"]) {
      const folder = nodePath.join(shared, name);
      expect(warn(folder, [shared])).toBeUndefined();
      fs.mkdirSync(folder);
      expect(warn(folder, [shared])).toContain(named(folder));
    }

    // 4. .codex: read-only in the working folder even when it doesn't exist; under a listed root only once it's a folder.
    expect(warn(nodePath.join(project, ".codex"), [elsewhere])).toContain(named(nodePath.join(project, ".codex")));
    const sharedCodex = nodePath.join(shared, ".codex");
    expect(warn(sharedCodex, [shared])).toBeUndefined();
    fs.mkdirSync(sharedCodex);
    expect(warn(sharedCodex, [shared])).toContain(named(sharedCodex));

    // An ordinary subfolder of either root is still covered with all of these present.
    expect(warn(nodePath.join(project, "src"), [elsewhere])).toBeUndefined();
    expect(warn(nodePath.join(shared, "child"), [shared])).toBeUndefined();
  });

  /** A working folder whose .git file points into a second kept root, shared (#4925 review, round 3). */
  const crossRootGitdir = () => {
    const project = nodePath.join(tmpDir, "project");
    const shared = nodePath.join(tmpDir, "shared");
    const sharedMetadata = nodePath.join(shared, "repo-metadata");
    for (const dir of [project, sharedMetadata]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(nodePath.join(project, ".git"), `gitdir: ${sharedMetadata}\n`);
    const warn = (folder: string, replacedBy: string[]) => codexOmittedRootsWarning({ codexVersion: "0.179.0", threadId: "t-cross",
      cwd: project, expectedRoots: [], saved: { state: "explicit", source: "settings", cwd: project, roots: [project, folder] }, replacedBy });
    const named = (folder: string) => `so the resumed seat can't write in ${folder}. To keep them`;
    return { project, shared, sharedMetadata, elsewhere: nodePath.join(tmpDir, "elsewhere"), warn, named };
  };

  it("follows Codex for a gitdir under another kept root: that folder is named unless it's listed itself", () => {
    // Red before this change: a gitdir under a different kept root was counted as covered by that root. Codex collects every
    // kept root's gitdir and carves it out of each broader root (codex-rs protocol/src/permissions.rs :1824-1875 and
    // :1994-2052, at rust-v0.179.0).
    const { shared, sharedMetadata, warn, named } = crossRootGitdir();
    expect(warn(sharedMetadata, [shared])).toContain(named(sharedMetadata));
    expect(warn(sharedMetadata, [shared, sharedMetadata])).toBeUndefined();
    expect(warn(nodePath.join(shared, "child"), [shared])).toBeUndefined();
  });

  it("follows Codex for a .git file it can't read: no gitdir, and the root still covers its ordinary folders", () => {
    // Red before this change: a .git file that couldn't be read made its root cover nothing, so an ordinary subfolder was
    // called unwritable. Codex reads that error as naming no gitdir (permissions.rs :3096-3106, :3147-3148, :2812-2818).
    const { project, shared, sharedMetadata, elsewhere, warn, named } = crossRootGitdir();
    const realRead = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (nodePath.basename(String(args[0])) === ".git") throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return realRead(...args);
    }) as typeof fs.readFileSync);
    expect(warn(nodePath.join(project, "src"), [elsewhere])).toBeUndefined();
    expect(warn(nodePath.join(project, ".git"), [elsewhere])).toContain(named(nodePath.join(project, ".git")));
    expect(warn(sharedMetadata, [shared])).toBeUndefined();
  });

  it("warns a workspace-write resume whose saved folders leave out its working folder, and not a full-access or read-only one", async () => {
    // Red before this change: the saved list [a1] covered the seat's git folder, so the managed and the restore resume
    // named only its seat folder (a2), never the working folder, which Codex doesn't add back to a saved list.
    const { ws, a1, a2, home } = folders();
    writeNativeRollout(home, "t-nocwd", [sessionMeta("t-nocwd", ws, [ws, a1, a2]), userMessage,
      settingsRecord("t-nocwd", { cwd: ws, runtime_workspace_roots: [a1] })]);
    expect(inspectCodexThreadSavedRoots("t-nocwd", home, ws)).toMatchObject({ state: "explicit", source: "settings", roots: [a1] });
    const lostCwd = `They don't include its working folder (${ws}) or ${a2}, so the resumed seat can't write there`;

    const floor = await seatAdapter("0.178.0", "t-nocwd", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, teamPermissionDefault: false }, { name: SEAT, resumeToken: "t-nocwd" });
    expect(floor.ok).toBe(true);
    if (floor.ok) expect(floor.warnings).toEqual([expect.stringContaining(lostCwd)]);

    const { tmux } = makeTmux();
    const restore = new CodexResumeAdapter(tmux, { codexHome: home, codexVersion: async () => "0.178.0",
      resolveGitAddDirs: async () => [a1], prepareSeatFolder: () => a2, pollMs: 1, maxWaitMs: 1, sleep: async () => {}, listProcesses: () => [] });
    const restored = await restore.resume(SEAT, "codex_id", "t-nocwd", ws);
    if (restored.ok) expect(restored.warnings).toEqual([expect.stringContaining(lostCwd)]);

    const full = await seatAdapter("0.178.0", "t-nocwd", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, launchPosture: "full_bypass" }, { name: SEAT, resumeToken: "t-nocwd" });
    expect(full.ok).toBe(true);
    if (full.ok) expect(full.warnings).toBeUndefined();
    const readOnly = await seatAdapter("0.178.0", "t-nocwd", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, codexPermissions: { sandbox: "read-only", approval: "on-request" } }, { name: SEAT, resumeToken: "t-nocwd" });
    expect(readOnly.ok).toBe(true);
    if (readOnly.ok) expect(readOnly.warnings).toBeUndefined();
  });

  it("names a saved folder OpenRig doesn't expect when the seat's writable_roots replaces the saved folders, on both resume routes", async () => {
    // Red before this change (#4925): both routes named only OpenRig's expected folders (a1, a2), never the saved extra
    // folder the list also replaces, and no way to keep them on the same conversation.
    const { ws, a1, a2, home } = folders();
    const extra = nodePath.join(tmpDir, "extra");
    const newRoot = nodePath.join(tmpDir, "newroot");
    for (const dir of [extra, newRoot]) fs.mkdirSync(dir, { recursive: true });
    writeNativeRollout(home, "t-replaced", [sessionMeta("t-replaced", ws, [ws, a1, a2, extra]), userMessage,
      settingsRecord("t-replaced", { cwd: ws, runtime_workspace_roots: [ws, a1, a2, extra] })]);
    const perms = validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never", network_access: false,
      writable_roots: [newRoot], exclude_tmpdir_env_var: false, exclude_slash_tmp: false });
    const lost = `which replaces the folders conversation t-replaced saved, so the resumed seat can't write in ${a1}, ${a2}, ${extra}. To keep them on this same conversation, add them to writable_roots in this seat's codex_permissions`;

    const managed = await seatAdapter("0.178.0", "t-replaced", home, a1, a2).adapter.launchHarness(
      { ...makeBinding(), cwd: ws, codexPermissions: perms }, { name: SEAT, resumeToken: "t-replaced" });
    expect(managed.ok).toBe(true);
    if (managed.ok) expect(managed.warnings).toEqual([expect.stringContaining(lost)]);

    const { tmux } = makeTmux();
    const restore = new CodexResumeAdapter(tmux, { codexHome: home, codexVersion: async () => "0.178.0",
      resolveGitAddDirs: async () => [a1], prepareSeatFolder: () => a2, pollMs: 1, maxWaitMs: 1, sleep: async () => {}, listProcesses: () => [] });
    const restored = await restore.resume(SEAT, "codex_id", "t-replaced", ws, null, undefined, undefined, undefined, undefined, undefined, false, undefined, perms);
    expect(restored.ok).toBe(true);
    if (restored.ok) expect(restored.warnings).toEqual([expect.stringContaining(lost)]);
  });
});

describe("mvschwarz/openrig#5016: the printed recovery command repeats the seat's launch choices", () => {
  // Loaded inside the tests that use them, so the rest of this file still runs against a build without them.
  const notesApi = () => import("../src/domain/native-resume-probe.js");
  const UPDATE_OFF = "'-c' 'check_for_update_on_startup=false'";
  const REVIEWER = "-c 'approvals_reviewer=\"user\"'";
  const NETWORK_ON = "-c 'sandbox_workspace_write.network_access=true'";
  const tableOf = (command: string) => shellWordsOf(command).filter((word) => word.startsWith("sandbox_workspace_write."));

  it("keeps the running plain floor's network choice", async () => {
    // Red before this change: the printed command had no network argument, so for a plain floor running with
    // -c sandbox_workspace_write.network_access=true it left network access to Codex's configuration, which can keep it off.
    const built = await makeAdapter("0.178.0").adapter.buildResumeCommand(makeBinding(), {
      name: "dev-impl@demo", resumeToken: "tok-network", preview: true,
      running: { networkOverride: true, daemonOptOut: false, nonLoginShell: true, addDirs: [] },
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.core).toContain("sandbox_workspace_write.network_access=true");
    // The printed command reads the choice from the launch facts recorded for the seat: here the relaunch's own.
    const display = buildCodexResumeDisplay("tok-network", { resolvedPosture: "floor", recordedLaunch: built.appliedLaunch });
    expect(display.command).toContain("sandbox_workspace_write.network_access=true");
  });

  it("keeps an older selected Codex's explicit empty writable_roots", async () => {
    // Red before this change: the printed command always took the Codex 0.178.0 form and left writable_roots out, while the
    // managed resume on 0.177.4 sends writable_roots=[]; there the printed command took writable_roots from Codex's
    // configuration instead.
    const permissions = validateCodexMemberPermissions({
      sandbox: "workspace-write", approval: "never", network_access: true, writable_roots: [],
    });
    const built = await makeAdapter("0.177.4").adapter.buildResumeCommand({ ...makeBinding(), codexPermissions: permissions }, {
      name: "dev-impl@demo", resumeToken: "tok-older", preview: true,
      running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: [] },
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(tableOf(built.core)).toContain("sandbox_workspace_write.writable_roots=[]");
    // The printed command reads the version from the launch facts recorded for the seat: here the relaunch's own.
    const display = buildCodexResumeDisplay("tok-older", { codexPermissions: permissions, recordedLaunch: built.appliedLaunch });
    expect(tableOf(display.command)).toEqual(tableOf(built.core));
  });

  it("records the plain floor's network decision and the Codex version with a launch, and prints the decision", async () => {
    // Red before this change: a launch recorded neither, so the printed command for a plain floor launched with network
    // access on left it to Codex's configuration, and nothing said the command was unverified for network.
    const { codexResumeDisplayNotes, CODEX_NETWORK_CHOICE_NOT_RECORDED } = await notesApi();
    const launch = async (apply: boolean) => {
      const { adapter, sentCommands } = makeAdapter("0.178.0", undefined, { readNetworkDefault: async () => (apply
        ? { apply: true as const, elapsedMs: 0 }
        : { apply: false as const, reason: "network access is set explicitly in Codex configuration", elapsedMs: 0 }) });
      const result = await adapter.launchHarness(makeBinding(), { name: "dev-impl@demo" });
      expect(result.ok).toBe(true);
      return { facts: (result as { appliedLaunch?: AppliedLaunchObservation }).appliedLaunch!, command: sentCommands()[0]! };
    };
    const on = await launch(true);
    expect(on.command).toContain("sandbox_workspace_write.network_access=true");
    expect(on.facts).toMatchObject({ value: "workspace-write", networkOverride: true, codexVersion: "0.178.0" });
    const off = await launch(false);
    expect(off.command).not.toContain("network_access");
    expect(off.facts).toMatchObject({ value: "workspace-write", networkOverride: false, codexVersion: "0.178.0" });

    // The restore route records the same facts.
    const restored = await new CodexResumeAdapter(makeTmux().tmux, { codexHome: nodePath.join(tmpDir, "codex-home"),
      codexVersion: async () => "0.178.0", readNetworkDefault: async () => ({ apply: true as const, elapsedMs: 0 }),
      maxWaitMs: 0, sleep: async () => {}, listProcesses: () => [] }).resume("dev-impl@demo", "codex_id", "thread-1", "/repo");
    expect(restored.ok).toBe(true);
    expect((restored as { appliedLaunch?: AppliedLaunchObservation }).appliedLaunch)
      .toMatchObject({ value: "workspace-write", networkOverride: true, codexVersion: "0.178.0" });

    const floor = (recordedLaunch: AppliedLaunchObservation) => ({ resolvedPosture: "floor" as const, recordedLaunch });
    expect(buildCodexResumeDisplay("tok-on", floor(on.facts)).command).toBe(`codex -s workspace-write ${UPDATE_OFF} ${REVIEWER} ${NETWORK_ON} resume 'tok-on'`);
    expect(codexResumeDisplayNotes(floor(on.facts))).toEqual([]);
    // A recorded decision against it is kept too: the command leaves network access to Codex's configuration, as the launch
    // did, with no note.
    expect(buildCodexResumeDisplay("tok-off", floor(off.facts)).command).toBe(`codex -s workspace-write ${UPDATE_OFF} ${REVIEWER} resume 'tok-off'`);
    expect(codexResumeDisplayNotes(floor(off.facts))).toEqual([]);
    // No recorded decision (a launch recorded before decisions were kept): the command doesn't guess, and the note says so.
    const unrecorded = floor(observeCodexSandbox("-s workspace-write"));
    expect(buildCodexResumeDisplay("tok-unrecorded", unrecorded).command).toBe(`codex -s workspace-write ${UPDATE_OFF} ${REVIEWER} resume 'tok-unrecorded'`);
    expect(codexResumeDisplayNotes(unrecorded)).toEqual([CODEX_NETWORK_CHOICE_NOT_RECORDED]);
    expect(codexResumeDisplayNotes({ resolvedPosture: "floor" })).toEqual([CODEX_NETWORK_CHOICE_NOT_RECORDED]);
    // Full access and a named profile aren't the plain floor: neither the argument nor the note.
    expect(buildCodexResumeDisplay("tok-full", { resolvedPosture: "full_bypass", recordedLaunch: on.facts }).command).not.toContain("network_access");
    expect(codexResumeDisplayNotes({ resolvedPosture: "full_bypass" })).toEqual([]);
    expect(buildCodexResumeDisplay("tok-profile", { codexConfigProfile: "locked", resolvedPosture: "floor", recordedLaunch: on.facts }).command)
      .not.toContain("network_access");
    expect(codexResumeDisplayNotes({ codexConfigProfile: "locked", resolvedPosture: "floor" })).toEqual([]);
  });

  it("prints the writable_roots form of the recorded Codex version, and says so when none was recorded", async () => {
    // Red before this change: the printed command ignored the version and always left an empty writable_roots out.
    const { codexResumeDisplayNotes, CODEX_RESUME_VERSION_NOT_RECORDED } = await notesApi();
    const emptyRoots = validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never" });
    const listed = validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never", writable_roots: ["/work/a"] });
    const recorded = (codexVersion?: string): AppliedLaunchObservation => ({ runtime: "codex", axis: "sandbox", state: "observed",
      value: "workspace-write", approvalPolicy: "never", reason: "emitted_launch_arguments", ...(codexVersion ? { codexVersion } : {}) });
    const command = (permissions: typeof emptyRoots, recordedLaunch: AppliedLaunchObservation) =>
      buildCodexResumeDisplay("tok-form", { codexPermissions: permissions, recordedLaunch }).command;
    expect(tableOf(command(emptyRoots, recorded("0.177.4")))).toContain("sandbox_workspace_write.writable_roots=[]");
    // The same version gate as the managed resume: a 0.178.0 prerelease before alpha.7 keeps the older form.
    expect(tableOf(command(emptyRoots, recorded("0.178.0-alpha.3")))).toContain("sandbox_workspace_write.writable_roots=[]");
    expect(command(emptyRoots, recorded("0.178.0"))).not.toContain("writable_roots");
    expect(command(emptyRoots, recorded())).not.toContain("writable_roots");
    expect(codexResumeDisplayNotes({ codexPermissions: emptyRoots, recordedLaunch: recorded("0.177.4") })).toEqual([]);
    expect(codexResumeDisplayNotes({ codexPermissions: emptyRoots, recordedLaunch: recorded() })).toEqual([CODEX_RESUME_VERSION_NOT_RECORDED]);
    expect(codexResumeDisplayNotes({ codexPermissions: emptyRoots })).toEqual([CODEX_RESUME_VERSION_NOT_RECORDED]);
    // A list of its own and a read-only envelope print the same on every version, so they need no note.
    expect(command(listed, recorded("0.177.4"))).toBe(command(listed, recorded("0.178.0")));
    expect(codexResumeDisplayNotes({ codexPermissions: listed })).toEqual([]);
    expect(codexResumeDisplayNotes({ codexPermissions: { sandbox: "read-only", approval: "never" } })).toEqual([]);
  });

  it("rig ps and the node detail print the recorded network choice, and say when none was recorded", async () => {
    // Red before this change: the launch-fact record had no network decision or version, and the printed command never
    // carried the network argument.
    const { CODEX_NETWORK_CHOICE_NOT_RECORDED } = await notesApi();
    const db = createFullTestDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-2", "test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-2", "rig-2", "dev", "Dev");
      db.prepare(
        "INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, pod_id, agent_ref, profile, resolved_spec_name, resolved_spec_version, resolved_spec_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("node-codex", "rig-2", "dev.impl", "codex", "/workspace/app", "pod-2", "local:agents/impl", "default", "impl", "1.0.0", "hash");
      const registry = new SessionRegistry(db);
      const store = new AppliedLaunchObservationStore(db);
      const sessionId = registry.registerSession("node-codex", "dev-impl@test-rig").id;
      registry.updateResumeToken(sessionId, "codex_id", "sess-456", "hook");
      const generation = registry.currentOccupantTenure("node-codex")!.generationUuid;
      const printed = (facts: AppliedLaunchObservation) => {
        expect(store.recordGeneration(generation, facts)).toBe(true);
        return {
          stored: store.readCurrent("node-codex")!,
          resumeCommand: getNodeInventory(db, "rig-2").find((entry) => entry.logicalId === "dev.impl")!.resumeCommand,
          guidance: getNodeDetail(db, "rig-2", "dev.impl")!.recoveryGuidance!,
        };
      };
      const plainFloor = observeCodexSandbox("-s workspace-write");

      const on = printed({ ...plainFloor, networkOverride: true, codexVersion: "0.178.0" });
      expect(on.stored).toMatchObject({ networkOverride: true, codexVersion: "0.178.0" });
      expect(on.resumeCommand).toBe(`codex -s workspace-write ${UPDATE_OFF} ${REVIEWER} ${NETWORK_ON} resume 'sess-456'`);
      expect(on.guidance.commands[0]).toBe(on.resumeCommand);
      expect(on.guidance.notes).not.toContain(CODEX_NETWORK_CHOICE_NOT_RECORDED);

      const off = printed({ ...plainFloor, networkOverride: false });
      expect(off.stored).toMatchObject({ networkOverride: false });
      expect(off.stored).not.toHaveProperty("codexVersion");
      expect(off.resumeCommand).toBe(`codex -s workspace-write ${UPDATE_OFF} ${REVIEWER} resume 'sess-456'`);
      expect(off.guidance.notes).not.toContain(CODEX_NETWORK_CHOICE_NOT_RECORDED);

      const unrecorded = printed(plainFloor);
      expect(unrecorded.stored).not.toHaveProperty("networkOverride");
      expect(unrecorded.resumeCommand).toBe(`codex -s workspace-write ${UPDATE_OFF} ${REVIEWER} resume 'sess-456'`);
      expect(unrecorded.guidance.notes).toContain(CODEX_NETWORK_CHOICE_NOT_RECORDED);
    } finally {
      db.close();
    }
  });
});
