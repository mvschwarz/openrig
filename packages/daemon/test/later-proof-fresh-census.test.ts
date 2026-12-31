// A later proof's recheck reads a census that begins now. A shared read already in flight (or
// the tick's cached table) may have listed the pane's processes before a replacement started, so accepting its rows could
// settle the old process's proof. The refresher's default lister routes the recheck through readProcessTableCensusNow.
import { describe, it, expect, vi, beforeEach } from "vitest";

const tables = vi.hoisted(() => ({ shared: [] as unknown[], now: [] as unknown[] }));
vi.mock("../src/domain/process-table.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/process-table.js")>();
  return {
    ...actual,
    readProcessTable: vi.fn(async () => tables.shared),
    readProcessTableCensus: vi.fn(async () => ({ rows: tables.shared, permissionHiddenPids: [] })),
    readProcessTableCensusNow: vi.fn(async () => ({ rows: tables.now, permissionHiddenPids: [] })),
  };
});

const { ResumeMetadataRefresher } = await import("../src/domain/resume-metadata-refresher.js");

const STARTED = "Wed Jul  1 00:00:10 2026";
const row = (pid: number, ppid: number, command: string) => ({ pid, ppid, command, startedAt: STARTED, executableName: command.split(" ")[0] });

describe("a later proof's recheck reads a census that begins now", () => {
  beforeEach(() => { tables.shared = []; tables.now = []; });

  it.each([
    ["a replacement the census that begins now shows", [row(100, 1, "-zsh"), row(301, 100, "codex resume tok")], 0],
    ["the same child the census that begins now still shows", [row(100, 1, "-zsh"), row(101, 100, "codex resume tok")], 1],
  ] as const)("settles only for %s", async (_case, now, settles) => {
    tables.shared = [row(100, 1, "-zsh"), row(101, 100, "codex resume tok")];
    tables.now = [...now];
    const proven = vi.fn();
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry: { markResumeProbeResult: vi.fn() } as never,
      tmuxAdapter: { getPanePid: async () => 100 } as never,
      readCodexThreadIdByPid: (pid: number) => (pid === 101 ? "tok" : undefined),
      sleep: async () => {}, log: () => {},
      onResumeProven: proven, resumeProofWanted: () => true,
    });
    await refresher.refresh([{ sessionId: "s1", sessionName: "dev@rig", nodeId: "n1", runtime: "codex", resumeToken: "tok" }] as never, { fillNullOnly: true });
    expect(proven).toHaveBeenCalledTimes(settles);
    // The proof carries the conversation it read from the process, for the settle to compare with the launch's.
    if (settles) expect(proven).toHaveBeenCalledWith("s1", expect.objectContaining({ pid: 101, token: "tok" }));
  });
});

// A Claude proof's observations (`seen`) read a census that begins now as well, as the proof's own comment says; a routine
// metadata read keeps the shared reader.
describe("a Claude proof's observations read a census that begins now", () => {
  beforeEach(() => { tables.shared = []; tables.now = []; });

  it("with `seen` the census begins now; without it the shared read is used", async () => {
    const { readProcessTableCensusNow, readProcessTable } = await import("../src/domain/process-table.js");
    tables.shared = [row(100, 1, "-zsh")];
    tables.now = [row(100, 1, "-zsh")];
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry: { findResumeContextByName: () => undefined } as never,
      tmuxAdapter: { listPanes: async () => [{ id: "%1" }], getPanePid: async () => 100 } as never,
      sleep: async () => {}, log: () => {},
    } as never);
    vi.mocked(readProcessTableCensusNow).mockClear();
    vi.mocked(readProcessTable).mockClear();
    await refresher.captureClaudeSessionId("worker@rig");
    expect(readProcessTableCensusNow).not.toHaveBeenCalled();
    expect(readProcessTable).toHaveBeenCalled();
    await refresher.captureClaudeSessionId("worker@rig", { seen: {} });
    expect(readProcessTableCensusNow).toHaveBeenCalled();
  });
});
