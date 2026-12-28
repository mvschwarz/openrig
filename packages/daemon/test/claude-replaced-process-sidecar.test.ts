// #421 with a shared pass: a Claude seat's snapshot refresh reads the pane's Claude start time from two observations.
// When the pane's Claude process is replaced between them, the start time used to read as unknown, and an unknown start
// time never reads as stale: the earlier process's status-line token could fill an empty slot, or re-stamp an equal one
// as resumable. A replacement now reads as stale for that refresh; a start time that truly can't be read keeps today's rule.
import { describe, expect, it, vi } from "vitest";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { ClaudeProcessReplacedError, observeClaudePaneStartedAt, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { isClaudeSidecarFromEarlierProcess } from "../src/domain/resume-token-capture.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const pStart = "Sun Oct 11 12:00:00 2026";
const qStart = "Sun Oct 11 12:01:00 2026";
const shell: NativeProcessRow = { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "bash", command: "bash", startedAt: pStart };
const claude = (pid: number, startedAt: string): NativeProcessRow =>
  ({ pid, ppid: 10, pgid: 11, tpgid: 11, executableName: "claude", command: "claude", startedAt });
const P = [shell, claude(11, pStart)];
const Q = [{ ...shell, tpgid: 12 }, { ...claude(12, qStart), pgid: 12, tpgid: 12 }];
const tmux = { getPanePid: vi.fn(async () => 10) } as unknown as TmuxAdapter;
/** The token P's status line wrote, sampled while P ran (after P started, before Q did). */
const sidecarFromP = { ok: true as const, data: { session_id: "token-p", sampled_at: new Date(Date.parse(pStart) + 1_000).toISOString() } };

async function refresh(tables: Array<NativeProcessRow[] | Error>, resumeToken: string | null) {
  const updateResumeToken = vi.fn(() => true);
  const markResumeProbeResult = vi.fn();
  const sessionRegistry = { updateResumeToken, markResumeProbeResult, isForkClaimingHeldToken: vi.fn(() => false) } as unknown as SessionRegistry;
  let call = 0;
  const list = vi.fn(async () => { const t = tables[Math.min(call++, tables.length - 1)]!; if (t instanceof Error) throw t; return t; });
  const refresher = new ResumeMetadataRefresher({ sessionRegistry, tmuxAdapter: tmux,
    contextUsageStore: { readSidecar: () => sidecarFromP },
    claudeStartedAtForPass: pass => name => observeClaudePaneStartedAt({ target: name, tmux, listProcesses: pass.lister(list) }),
  });
  await refresher.refresh([{ sessionId: "s1", sessionName: "seat@rig", runtime: "claude-code", resumeType: "claude_id", resumeToken }],
    { fillNullOnly: true });
  return { updateResumeToken, markResumeProbeResult, listings: list.mock.calls.length };
}

describe("a Claude process replaced between the two observations of a snapshot refresh", () => {
  it("does not fill an empty token from the earlier process's status line", async () => {
    const r = await refresh([P, Q], null);
    expect(r.listings).toBe(2);
    expect(r.updateResumeToken).not.toHaveBeenCalled();
  });

  it("does not re-stamp an equal token as resumable", async () => {
    const r = await refresh([P, Q], "token-p");
    expect(r.markResumeProbeResult).not.toHaveBeenCalled();
  });

  it("still fills and re-stamps when the same process is seen twice", async () => {
    expect((await refresh([P, P], null)).updateResumeToken).toHaveBeenCalledWith("s1", "claude_id", "token-p", "scrape");
    expect((await refresh([P, P], "token-p")).markResumeProbeResult).toHaveBeenCalledWith("s1", "resumable");
  });

  it("keeps today's rule when the start time can't be read: an unknown start time is not stale", async () => {
    // The second observation finds no Claude: not a replacement, so the existing unknown-is-not-stale rule stands.
    expect((await refresh([P, [shell]], null)).updateResumeToken).toHaveBeenCalledWith("s1", "claude_id", "token-p", "scrape");
    // A failed listing is unreadable too, never a replacement.
    expect((await refresh([P, new Error("ps ENOMEM")], "token-p")).markResumeProbeResult).toHaveBeenCalledWith("s1", "resumable");
  });
});

describe("observeClaudePaneStartedAt and the staleness rule", () => {
  const lister = (...tables: NativeProcessRow[][]) => { let i = 0; return async () => tables[Math.min(i++, tables.length - 1)]!; };

  it("reports two different Claude processes as a replacement, not as an unknown start time", async () => {
    await expect(observeClaudePaneStartedAt({ target: "%1", tmux, listProcesses: lister(P, Q) })).rejects.toBeInstanceOf(ClaudeProcessReplacedError);
    expect(await observeClaudePaneStartedAt({ target: "%1", tmux, listProcesses: lister(P, P) })).toBe(pStart);
    expect(await observeClaudePaneStartedAt({ target: "%1", tmux, listProcesses: lister(P, [shell]) })).toBeNull();
  });

  it("reads a replacement as stale and any other failure as not stale", async () => {
    const sampled = sidecarFromP.data.sampled_at;
    expect(await isClaudeSidecarFromEarlierProcess(sampled, "seat@rig", async () => { throw new ClaudeProcessReplacedError(); })).toBe(true);
    expect(await isClaudeSidecarFromEarlierProcess(sampled, "seat@rig", async () => { throw new Error("tmux gone"); })).toBe(false);
    expect(await isClaudeSidecarFromEarlierProcess(sampled, "seat@rig", async () => null)).toBe(false);
  });
});
