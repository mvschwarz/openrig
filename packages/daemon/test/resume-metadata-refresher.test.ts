import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { describe, it, expect, vi } from "vitest";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { deriveResumeToken } from "../src/domain/resume-token-capture.js";
import { observeClaudePaneStartedAt } from "../src/domain/native-process-lineage.js";
import { seedCodexThreads } from "./helpers/codex-state.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

function mockTmux(overrides?: Partial<TmuxAdapter>): TmuxAdapter {
  return {
    getPanePid: vi.fn(async () => null),
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => []),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPaneCommand: vi.fn(async () => null),
    capturePaneContent: vi.fn(async () => null),
    ...overrides,
  } as unknown as TmuxAdapter;
}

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

describe("ResumeMetadataRefresher", () => {
  it("shares snapshot observations across Claude seats while retaining two samples per proof", async () => {
    const stamp = vi.fn();
    const sessionRegistry = { markResumeProbeResult: stamp } as unknown as SessionRegistry;
    const start = "Sun Oct 11 12:00:00 2026";
    const later = "Sun Oct 11 12:01:00 2026";
    const tmux = mockTmux({ getPanePid: vi.fn(async (name: string) => Number(name)) });
    const rows = [10, 20, 30].flatMap(pid => [
      { pid, ppid: 1, pgid: pid, tpgid: pid + 1, executableName: "bash", command: "bash", startedAt: start },
      { pid: pid + 1, ppid: pid, pgid: pid + 1, tpgid: pid + 1, executableName: "claude", command: "claude", startedAt: pid === 30 ? later : start },
    ]);
    const list = vi.fn(async () => rows);
    const refresher = new ResumeMetadataRefresher({ sessionRegistry, tmuxAdapter: tmux,
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "token", sampled_at: new Date(Date.parse(start) + 1000).toISOString() } }) },
      claudeStartedAtForPass: pass => name => observeClaudePaneStartedAt({ target: name, tmux, listProcesses: pass.lister(list) }),
    });
    const seats = [10, 20, 30].map(pid => ({ sessionId: String(pid), sessionName: String(pid), runtime: "claude-code", resumeType: "claude_id", resumeToken: "token" }));
    await refresher.refresh(seats, { fillNullOnly: true });
    expect(stamp).toHaveBeenCalledTimes(2);
    expect(stamp).not.toHaveBeenCalledWith("30", "resumable");
    expect(list).toHaveBeenCalledTimes(4);
    await refresher.refresh(seats, { fillNullOnly: true });
    expect(list).toHaveBeenCalledTimes(8);
  });

  // A Claude seat's matching sample is stamped as before. A seat with an unproven launch waiting
  // is settled only through a fresh read of the pane's Claude process and its session id, which carries the pid; a seat
  // with nothing waiting takes no extra read.
  it("settles a waiting Claude seat through the pid-bearing session-id read, and reads nothing extra for one not waiting", async () => {
    const stamp = vi.fn();
    const proven = vi.fn();
    const sessionRegistry = { markResumeProbeResult: stamp } as unknown as SessionRegistry;
    const start = "Sun Oct 11 12:00:00 2026";
    const tmux = mockTmux({ getPanePid: vi.fn(async (name: string) => Number(name)) });
    const rows = [10, 30].flatMap(pid => [
      { pid, ppid: 1, pgid: pid, tpgid: pid + 1, executableName: "bash", command: "bash", startedAt: start },
      { pid: pid + 1, ppid: pid, pgid: pid + 1, tpgid: pid + 1, executableName: "claude", command: "claude", startedAt: start },
    ]);
    const list = vi.fn(async () => rows);
    const refresher = new ResumeMetadataRefresher({ sessionRegistry, tmuxAdapter: tmux, onResumeProven: proven,
      resumeProofWanted: (sessionId) => sessionId === "10",
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "token", sampled_at: new Date(Date.parse(start) + 1000).toISOString() } }) },
      claudeStartedAtForPass: pass => name => observeClaudePaneStartedAt({ target: name, tmux, listProcesses: pass.lister(list) }),
    });
    const capture = vi.spyOn(refresher, "captureClaudeSessionId").mockImplementation(async (name, opts) => {
      Object.assign(opts!.seen!, { pid: Number(name) + 1, startedAt: start });
      return "token";
    });
    const seats = [10, 30].map(pid => ({ sessionId: String(pid), sessionName: String(pid), runtime: "claude-code", resumeType: "claude_id", resumeToken: "token" }));
    await refresher.refresh(seats, { fillNullOnly: true });
    expect(stamp).toHaveBeenCalledTimes(2);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(proven).toHaveBeenCalledTimes(1);
    expect(proven).toHaveBeenCalledWith("10", { pid: 11, startedAt: start, token: "token" });
  });

  it("PERF FIX 2 — the periodic snapshot refresh is SINGLE-ATTEMPT per codex seat: no x8 retry burst under failing discovery", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false),
      updateResumeToken: vi.fn(),
      markResumeProbeResult: vi.fn(),
    } as unknown as SessionRegistry;
    let panePidCalls = 0;
    let sleeps = 0;
    const tmux = mockTmux({ getPanePid: vi.fn(async () => { panePidCalls += 1; return 900; }) });
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: tmux,
      // pane exists but NO codex descendant → discovery FAILS every attempt (the burst trigger).
      listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }],
      readCodexThreadIdByPid: () => undefined,
      sleep: async () => { sleeps += 1; },
    });

    await refresher.refresh(
      [{ sessionId: "s1", sessionName: "codex@r", runtime: "codex", resumeType: null, resumeToken: null }],
      { fillNullOnly: true },
    );

    // The 5m periodic snapshot path (fillNullOnly) is SINGLE-ATTEMPT per codex seat: ONE pane probe,
    // ZERO retry sleeps even when discovery fails — NOT the pre-fix x8 burst (8 probes + 7 sleeps).
    // OPR.0.5.3.10 mini-req 2. A regression to the 8-attempt loop on the recurring tick flips these.
    expect(panePidCalls).toBe(1);
    expect(sleeps).toBe(0);
  });

  it("refreshes missing Codex resume token from the live child process", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false),
      updateResumeToken: vi.fn(),
    } as unknown as SessionRegistry;
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 901 ? "019d45c3-e909-7152-b52e-34edab4070ed" : undefined,
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: "dev-qa@demo-rig",
        runtime: "codex",
        resumeType: null,
        resumeToken: null,
      },
    ]);

    expect(sessionRegistry.updateResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("refreshes missing Codex resume token from a nested wrapper -> vendor codex process tree", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false),
      updateResumeToken: vi.fn(),
    } as unknown as SessionRegistry;
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "node /opt/homebrew/bin/codex -s workspace-write -C /project" },
        { pid: 902, ppid: 901, command: "/opt/homebrew/lib/node_modules/@openai/codex/vendor/codex/codex -s workspace-write -C /project" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 902 ? "019d45c3-e909-7152-b52e-34edab4070ed" : undefined,
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: "dev-qa@demo-rig",
        runtime: "codex",
        resumeType: null,
        resumeToken: null,
      },
    ]);

    expect(sessionRegistry.updateResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("refreshes missing Codex resume token from the child process home directory", async () => {
    const tempRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "rigged-codex-refresh-"));
    const actualHome = nodePath.join(tempRoot, "actual-home");
    createCodexLogsDb(actualHome, 901, "019d45c3-e909-7152-b52e-34edab4070ed");

    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false),
      updateResumeToken: vi.fn(),
    } as unknown as SessionRegistry;
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      resolveHomeDirByPid: (pid) => pid === 901 ? actualHome : undefined,
      homeDir: "/wrong-home",
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: "dev-qa@demo-rig",
        runtime: "codex",
        resumeType: null,
        resumeToken: null,
      },
    ]);

    expect(sessionRegistry.updateResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("refreshes missing Codex resume token from the current versioned logs database", async () => {
    const tempRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "rigged-codex-refresh-"));
    const actualHome = nodePath.join(tempRoot, "actual-home");
    createCodexLogsDb(actualHome, 901, "019d45c3-e909-7152-b52e-34edab4070ed", "logs_2.sqlite");

    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false),
      updateResumeToken: vi.fn(),
    } as unknown as SessionRegistry;
    const tmux = mockTmux({
      getPanePid: vi.fn(async () => 900),
    });
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      resolveHomeDirByPid: (pid) => pid === 901 ? actualHome : undefined,
      homeDir: "/wrong-home",
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: "dev-qa@demo-rig",
        runtime: "codex",
        resumeType: null,
        resumeToken: null,
      },
    ]);

    expect(sessionRegistry.updateResumeToken).toHaveBeenCalledWith(
      "sess-1",
      "codex_id",
      "019d45c3-e909-7152-b52e-34edab4070ed",
      "scrape"
    );
  });

  it("skips sessions that already have a resume token", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false),
      updateResumeToken: vi.fn(),
      clearResumeToken: vi.fn(),
    } as unknown as SessionRegistry;
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: "dev-qa@demo-rig",
        runtime: "codex",
        resumeType: "codex_id",
        resumeToken: "existing-token",
      },
    ]);

    expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.6.02 S1 EXCLUSION — the ephemeral native-resume PROBE session
  // (`rigged-refresh-*`) is NOT a real operator/agent seat, so it must NEVER
  // receive the tmux option defaults. The refresher is deliberately not wired
  // with the shared applier; this pins that the refresh path calls no tmux
  // option-setter across a run (mouse/status/set-clipboard/copy-command).
  it("EXCLUSION: the probe/refresh path never applies tmux option defaults", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false),
      updateResumeToken: vi.fn(),
      clearResumeToken: vi.fn(),
      markResumeProbeResult: vi.fn(),
    } as unknown as SessionRegistry;
    const setSessionOption = vi.fn(async () => ({ ok: true as const }));
    const setServerOption = vi.fn(async () => ({ ok: true as const }));
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux({ setSessionOption, setServerOption } as Partial<TmuxAdapter>),
      // deterministic probe verdict so we exercise the refresh path without a
      // brittle live native-probe; the exclusion is about option-setters.
      probeClaudeResume: async () => "not_resumable" as const,
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: "dev-design@demo-rig",
        runtime: "claude-code",
        resumeType: "claude_native",
        resumeToken: "abc-123",
      },
    ]);

    expect(setSessionOption).not.toHaveBeenCalled();
    expect(setServerOption).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.20 FR-6 §2.1b — the default (teardown/legacy) validate path now MARKS
  // STALE instead of clearing: a present-but-not-resumable token stays in the ledger.
  it("marks a not-resumable Claude token STALE without clearing it (FR-6 §2.1b)", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false),
      updateResumeToken: vi.fn(),
      clearResumeToken: vi.fn(),
      markResumeProbeResult: vi.fn(),
    } as unknown as SessionRegistry;
    const probeClaudeResume = vi.fn(async () => "not_resumable" as const);
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      probeClaudeResume,
      sleep: async () => {},
    });

    await refresher.refresh([
      {
        sessionId: "sess-1",
        sessionName: "dev-design@demo-rig",
        runtime: "claude-code",
        resumeType: "claude_id",
        resumeToken: "abc-123",
        cwd: "/repo",
      },
    ]);

    expect(probeClaudeResume).toHaveBeenCalledWith("dev-design@demo-rig", "abc-123", "/repo");
    expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-1", "not_resumable");
    expect(sessionRegistry.clearResumeToken).not.toHaveBeenCalled(); // token SURVIVES for FR-6 to surface
    expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
  });

  it("stamps a resumable Claude token verified via the validate path (FR-6 §2.1b)", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false),
      updateResumeToken: vi.fn(),
      clearResumeToken: vi.fn(),
      markResumeProbeResult: vi.fn(),
    } as unknown as SessionRegistry;
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      probeClaudeResume: async () => "resumable" as const,
      sleep: async () => {},
    });
    await refresher.refresh([
      { sessionId: "sess-1", sessionName: "dev-design@demo-rig", runtime: "claude-code", resumeType: "claude_id", resumeToken: "abc-123", cwd: "/repo" },
    ]);
    expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-1", "resumable");
    expect(sessionRegistry.clearResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.20 FR-4 — Claude sidecar null-fill during snapshot refresh.
  it("FR-4: null-fills a Claude token from the sidecar session_id (scrape)", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn() } as unknown as SessionRegistry;
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-uuid-xyz" } }) },
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: "seat@rig", runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(sessionRegistry.updateResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "claude-uuid-xyz", "scrape");
  });

  // #421: a sidecar sampled before the pane's current Claude process started is from an
  // earlier process; it must not fill the token.
  it.each([
    ["does not fill from a sample taken before the process started", -3_600_000, false],
    ["fills from a sample taken after the process started", 60_000, true],
  ])("FR-4: %s", async (_label, offsetMs, fills) => {
    const processStart = "Fri Oct  2 11:00:00 2026";
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn() } as unknown as SessionRegistry;
    const claudeProcessStartedAt = vi.fn(async () => processStart);
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-uuid-xyz", sampled_at: new Date(Date.parse(processStart) + offsetMs).toISOString() } }) },
      claudeProcessStartedAt,
    } as never);
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: "seat@rig", runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    if (fills) expect(sessionRegistry.updateResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "claude-uuid-xyz", "scrape");
    else expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
    expect(claudeProcessStartedAt).toHaveBeenCalledWith("seat@rig");
  });

  it("FR-4: a missing/parse-error sidecar leaves the Claude token null (no write, no throw)", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn() } as unknown as SessionRegistry;
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: false as const, reason: "missing_sidecar" }) },
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: "seat@rig", runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
  });

  it("FR-4: an empty sidecar session_id is not written (honest null)", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn() } as unknown as SessionRegistry;
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "   " } }) },
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: "seat@rig", runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
  });

  it("FR-4: a Claude session with a PRESENT token is validated, NOT sidecar-filled", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn(), markResumeProbeResult: vi.fn() } as unknown as SessionRegistry;
    const readSidecar = vi.fn(() => ({ ok: true as const, data: { session_id: "should-not-be-used" } }));
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      contextUsageStore: { readSidecar },
      probeClaudeResume: async () => "resumable",
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: "seat@rig", runtime: "claude-code", resumeType: "claude_id", resumeToken: "existing-tok" },
    ]);
    expect(readSidecar).not.toHaveBeenCalled(); // present token → validate branch, no null-fill
    expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
  });

  it("FR-4: no contextUsageStore wired → Claude null-fill is a silent no-op (back-compat)", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn() } as unknown as SessionRegistry;
    const refresher = new ResumeMetadataRefresher({ sessionRegistry, tmuxAdapter: mockTmux() });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: "seat@rig", runtime: "claude-code", resumeType: null, resumeToken: null },
    ]);
    expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
  });

  // OPR.0.4.3.20 FR-4 (rev1 fix) — the RECURRING snapshot-refresh mode: fill-null only,
  // never clear a present token (rev1-r2), never spawn a `claude --resume` probe (rev1-r1).
  it("FR-4 rev1: fillNullOnly NEVER clears a present Claude token AND NEVER spawns a resume probe", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn() } as unknown as SessionRegistry;
    // Probe would say not_resumable — the default path would clear; fillNullOnly must not even call it.
    const probeClaudeResume = vi.fn(async () => "not_resumable" as const);
    const readSidecar = vi.fn(() => ({ ok: true as const, data: { session_id: "unused" } }));
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      probeClaudeResume,
      contextUsageStore: { readSidecar },
      sleep: async () => {},
    });
    await refresher.refresh([
      { sessionId: "sess-1", sessionName: "dev-design@demo-rig", runtime: "claude-code", resumeType: "claude_id", resumeToken: "present-tok", cwd: "/repo" },
    ], { fillNullOnly: true });
    expect(probeClaudeResume).not.toHaveBeenCalled();                // rev1-r1: no `claude --resume` spawn on the recurring path
    expect(sessionRegistry.clearResumeToken).not.toHaveBeenCalled(); // rev1-r2: present-but-not-resumable token SURVIVES for FR-6
    expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
    // OPR.0.4.3.20 FR-6.1 — the present token IS now re-derived (pure sidecar read) for the
    // equal-value freshness check. Here the derived value ("unused") does NOT match the stored
    // token ("present-tok"), so nothing is re-stamped — the FR-4 invariants (no probe, no clear,
    // no clobber) still hold even while re-deriving.
    expect(readSidecar).toHaveBeenCalled();
  });

  it("FR-4 rev1: fillNullOnly still null-fills a Claude token from the sidecar (lightweight, no probe)", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn() } as unknown as SessionRegistry;
    const probeClaudeResume = vi.fn(async () => "resumable" as const);
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: mockTmux(),
      probeClaudeResume,
      contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-uuid-xyz" } }) },
      sleep: async () => {},
    });
    await refresher.refresh([
      { sessionId: "sess-c", sessionName: "seat@rig", runtime: "claude-code", resumeType: null, resumeToken: null },
    ], { fillNullOnly: true });
    expect(sessionRegistry.updateResumeToken).toHaveBeenCalledWith("sess-c", "claude_id", "claude-uuid-xyz", "scrape");
    expect(probeClaudeResume).not.toHaveBeenCalled();                // still no probe — null-fill is a pure sidecar read
  });

  it("FR-4 rev1: fillNullOnly still null-fills a Codex token via captureCodexThreadId (lightweight pid-log read)", async () => {
    const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn() } as unknown as SessionRegistry;
    const tmux = mockTmux({ getPanePid: vi.fn(async () => 900) });
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry,
      tmuxAdapter: tmux,
      listProcesses: () => [
        { pid: 900, ppid: 1, command: "-zsh" },
        { pid: 901, ppid: 900, command: "codex" },
      ],
      readCodexThreadIdByPid: (pid) => pid === 901 ? "019d45c3-e909-7152-b52e-34edab4070ed" : undefined,
      sleep: async () => {},
    });
    await refresher.refresh([
      { sessionId: "sess-x", sessionName: "dev-qa@demo-rig", runtime: "codex", resumeType: null, resumeToken: null },
    ], { fillNullOnly: true });
    expect(sessionRegistry.updateResumeToken).toHaveBeenCalledWith("sess-x", "codex_id", "019d45c3-e909-7152-b52e-34edab4070ed", "scrape");
  });

  // OPR.0.4.3.20 FR-6.1 — periodic freshness re-stamp for present-and-valid tokens.
  // Equal-value pure-read derive → markResumeProbeResult("resumable"); different/absent →
  // no-op (no re-stamp, no clobber); no probe/spawn on the fillNullOnly path.
  describe("FR-6.1 periodic freshness re-stamp", () => {
    it("Codex present + equal derive → re-stamps freshness via markResumeProbeResult('resumable'), no clobber", async () => {
      const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), markResumeProbeResult: vi.fn() } as unknown as SessionRegistry;
      const refresher = new ResumeMetadataRefresher({
        sessionRegistry,
        tmuxAdapter: mockTmux({ getPanePid: vi.fn(async () => 900) }),
        listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }, { pid: 901, ppid: 900, command: "codex" }],
        readCodexThreadIdByPid: (pid) => (pid === 901 ? "codex-tok-A" : undefined),
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-1", sessionName: "dev-qa@demo-rig", runtime: "codex", resumeType: null, resumeToken: "codex-tok-A" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-1", "resumable");
      expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled(); // freshness-only, never re-writes the token
    });

    it("Codex present + DIFFERENT derive → no re-stamp, no clobber (left honest)", async () => {
      const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), markResumeProbeResult: vi.fn() } as unknown as SessionRegistry;
      const refresher = new ResumeMetadataRefresher({
        sessionRegistry,
        tmuxAdapter: mockTmux({ getPanePid: vi.fn(async () => 900) }),
        listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }, { pid: 901, ppid: 900, command: "codex" }],
        readCodexThreadIdByPid: (pid) => (pid === 901 ? "codex-tok-B" : undefined), // rolled/changed
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-1", sessionName: "dev-qa@demo-rig", runtime: "codex", resumeType: null, resumeToken: "codex-tok-A" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
    });

    it("Codex present + ABSENT derive (no pane pid) → no-op", async () => {
      const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), markResumeProbeResult: vi.fn() } as unknown as SessionRegistry;
      const refresher = new ResumeMetadataRefresher({
        sessionRegistry,
        tmuxAdapter: mockTmux({ getPanePid: vi.fn(async () => null) }),
        listProcesses: () => [],
        readCodexThreadIdByPid: () => undefined,
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-1", sessionName: "dev-qa@demo-rig", runtime: "codex", resumeType: null, resumeToken: "codex-tok-A" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
    });

    it("Claude present + equal sidecar derive → re-stamps freshness, NO probe, no clobber", async () => {
      const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), markResumeProbeResult: vi.fn() } as unknown as SessionRegistry;
      const probeClaudeResume = vi.fn(async () => "resumable" as const);
      const refresher = new ResumeMetadataRefresher({
        sessionRegistry,
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-tok-A" } }) },
        probeClaudeResume,
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: "dev-design@demo-rig", runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-c", "resumable");
      expect(probeClaudeResume).not.toHaveBeenCalled(); // NO heavyweight claude --resume on the periodic path
      expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
    });

    // #421: an equal token in a sample taken before the pane's current Claude process started is
    // an earlier process's evidence; it must not refresh the stored token's freshness.
    it.each([
      ["does not re-stamp from a sample taken before the process started", -3_600_000, false],
      ["re-stamps from a sample taken after the process started", 60_000, true],
    ])("Claude present + equal sidecar derive: %s", async (_label, offsetMs, restamps) => {
      const processStart = "Fri Oct  2 11:00:00 2026";
      const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), markResumeProbeResult: vi.fn() } as unknown as SessionRegistry;
      const claudeProcessStartedAt = vi.fn(async () => processStart);
      const refresher = new ResumeMetadataRefresher({
        sessionRegistry,
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-tok-A", sampled_at: new Date(Date.parse(processStart) + offsetMs).toISOString() } }) },
        claudeProcessStartedAt,
        probeClaudeResume: vi.fn(async () => "resumable" as const),
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: "dev-design@demo-rig", runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      if (restamps) expect(sessionRegistry.markResumeProbeResult).toHaveBeenCalledWith("sess-c", "resumable");
      else expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(claudeProcessStartedAt).toHaveBeenCalledWith("dev-design@demo-rig");
    });

    it("Claude present + DIFFERENT sidecar derive → no re-stamp, no probe, no clobber", async () => {
      const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), markResumeProbeResult: vi.fn() } as unknown as SessionRegistry;
      const probeClaudeResume = vi.fn(async () => "resumable" as const);
      const refresher = new ResumeMetadataRefresher({
        sessionRegistry,
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: true as const, data: { session_id: "claude-tok-B" } }) },
        probeClaudeResume,
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: "dev-design@demo-rig", runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(probeClaudeResume).not.toHaveBeenCalled();
      expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
    });

    it("Claude present + sidecar unreadable (parse-error/not ok) → no-op, no probe", async () => {
      const sessionRegistry = {
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), markResumeProbeResult: vi.fn() } as unknown as SessionRegistry;
      const probeClaudeResume = vi.fn(async () => "resumable" as const);
      const refresher = new ResumeMetadataRefresher({
        sessionRegistry,
        tmuxAdapter: mockTmux(),
        contextUsageStore: { readSidecar: () => ({ ok: false as const, reason: "missing" }) },
        probeClaudeResume,
        sleep: async () => {},
      });
      await refresher.refresh([
        { sessionId: "sess-c", sessionName: "dev-design@demo-rig", runtime: "claude-code", resumeType: null, resumeToken: "claude-tok-A", cwd: "/repo" },
      ], { fillNullOnly: true });
      expect(sessionRegistry.markResumeProbeResult).not.toHaveBeenCalled();
      expect(probeClaudeResume).not.toHaveBeenCalled();
      expect(sessionRegistry.updateResumeToken).not.toHaveBeenCalled();
    });
  });
});

describe("a seat's own runtime home in capture and the fallback probe", () => {
  const seatHome = (nodeId: string, runtime: string) =>
    nodeId === "node-own" ? (runtime === "codex" ? "/homes/qa-codex" : "/homes/build-claude") : undefined;

  it("adoption and discovered-handover capture finds a thread that exists only in the seat's own CODEX_HOME", async () => {
    const homes: Array<string | undefined> = [];
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry: {} as unknown as SessionRegistry,
      tmuxAdapter: mockTmux({ getPanePid: vi.fn(async () => 900) }),
      listProcesses: () => [{ pid: 900, ppid: 1, command: "-zsh" }, { pid: 901, ppid: 900, command: "codex" }],
      // The thread is logged only in the seat's own home.
      readCodexThreadIdByPid: (pid, _identity, _report, home) => {
        homes.push(home);
        return pid === 901 && home === "/homes/qa-codex" ? "thread-in-seat-home" : undefined;
      },
      seatHome,
      sleep: async () => {},
    });
    expect(await deriveResumeToken({ runtime: "codex", sessionName: "dev-qa@r", nodeId: "node-own" }, { resumeTokenCapturer: refresher }))
      .toMatchObject({ outcome: "captured", token: "thread-in-seat-home" });
    expect(homes).toEqual(["/homes/qa-codex"]);
    // A seat without its own home reads the daemon's, where this thread isn't.
    expect(await deriveResumeToken({ runtime: "codex", sessionName: "dev-qa@r", nodeId: "node-plain" }, { resumeTokenCapturer: refresher }))
      .toMatchObject({ outcome: "skipped" });
    expect(homes.slice(1).every((home) => home === undefined)).toBe(true);
  });

  it("the fallback resume probe looks in the seat's own Claude config dir, and a seat without one is probed as before", async () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY)");
    const sessionRegistry = {
      db,
      isForkClaimingHeldToken: vi.fn(() => false), updateResumeToken: vi.fn(), clearResumeToken: vi.fn(), markResumeProbeResult: vi.fn(),
    } as unknown as SessionRegistry;
    const probeClaudeResume = vi.fn(async () => "resumable" as const);
    const refresher = new ResumeMetadataRefresher({ sessionRegistry, tmuxAdapter: mockTmux(), probeClaudeResume, seatHome, sleep: async () => {} });
    try {
      await refresher.refresh([
        { nodeId: "node-own", sessionId: "s-own", sessionName: "dev-build@r", runtime: "claude-code", resumeType: "claude_id", resumeToken: "tok-own", cwd: "/repo" },
        { nodeId: "node-plain", sessionId: "s-plain", sessionName: "dev-plain@r", runtime: "claude-code", resumeType: "claude_id", resumeToken: "tok-plain", cwd: "/repo" },
      ]);
      expect(probeClaudeResume).toHaveBeenCalledWith("dev-build@r", "tok-own", "/repo", "/homes/build-claude");
      expect(probeClaudeResume).toHaveBeenCalledWith("dev-plain@r", "tok-plain", "/repo");
    } finally { db.close(); }
  });

  it("the default probe runs claude with the seat's config dir as a leading assignment", async () => {
    const tmux = mockTmux({ getPaneCommand: vi.fn(async () => "zsh") });
    const refresher = new ResumeMetadataRefresher({ sessionRegistry: {} as unknown as SessionRegistry, tmuxAdapter: tmux, sleep: async () => {} });
    vi.spyOn(refresher as never, "waitForProbeShellReady" as never).mockResolvedValue(true as never);
    await (refresher as unknown as { defaultProbeClaudeResume: (...a: unknown[]) => Promise<string> })
      .defaultProbeClaudeResume("dev-build@r", "tok-own", "/repo", "/homes/build-claude");
    const sent = vi.mocked(tmux.sendText).mock.calls.map((call) => call[1] as string);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^CLAUDE_CONFIG_DIR='?\/homes\/build-claude'? claude .*--resume /);
  });
});
