import fs from "node:fs";
import path from "node:path";
import { readPermissionHiddenProc, restoreProc, serveProcRoot, writeFakeProc } from "./helpers/fake-proc.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
// OPR.0.4.3.19 — SeatIdentityReconciler unit tests.
//
// The reconciler owns the liveness identity verdict (the THIRD axis, orthogonal
// to slice-15's terminalActive/hasAssignedWork). It reconciles each running
// tmux-bound seat's pane PID/command against the registered binding and
// persists a durable verdict to `seat_identity_verdicts`. It reads ONLY tmux
// pane process identity — NEVER queue/classifier/hook heartbeats.

import { afterEach, describe, it, expect, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import {
  SeatIdentityReconciler,
  classifyPaneRuntimeMatch,
} from "../src/domain/seat-identity-reconciler.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { nodeSessionConfirmedMissing } from "../src/domain/node-inventory.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

interface TmuxState {
  /** session names tmux reports as live via listSessions(). */
  sessions?: string[];
  /** pane id -> pid (null = pane gone). */
  panePid?: Record<string, number | null>;
  /** pane id -> foreground command. */
  paneCommand?: Record<string, string | null>;
  /** make listSessions throw (tmux entirely unreachable). */
  throwListSessions?: boolean;
}

function makeTmux(state: TmuxState): Pick<TmuxAdapter, "listSessions" | "getPanePid" | "getPaneCommand"> {
  return {
    listSessions: vi.fn(async () => {
      if (state.throwListSessions) throw new Error("no server running");
      return (state.sessions ?? []).map((name) => ({ name })) as never;
    }),
    getPanePid: vi.fn(async (paneId: string) =>
      Object.prototype.hasOwnProperty.call(state.panePid ?? {}, paneId)
        ? state.panePid![paneId]!
        : null,
    ),
    getPaneCommand: vi.fn(async (paneId: string) =>
      Object.prototype.hasOwnProperty.call(state.paneCommand ?? {}, paneId)
        ? state.paneCommand![paneId]!
        : null,
    ),
  };
}

function seedSeat(
  db: Database.Database,
  opts: {
    nodeId: string;
    rigId?: string;
    logicalId?: string;
    runtime?: string;
    sessionName: string;
    status?: string;
    pane?: string | null;
    attachmentType?: string;
  },
): void {
  const rigId = opts.rigId ?? "rig-1";
  const exists = db.prepare("SELECT 1 FROM rigs WHERE id = ?").get(rigId);
  if (!exists) db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rigId, "test-rig");
  db.prepare(
    "INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, ?, ?, ?, ?)",
  ).run(opts.nodeId, rigId, opts.logicalId ?? `pod.${opts.nodeId}`, opts.runtime ?? "claude-code", "/tmp");
  db.prepare(
    "INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES (?, ?, ?, ?, ?)",
  ).run(`sess-${opts.nodeId}`, opts.nodeId, opts.sessionName, opts.status ?? "running", "ready");
  db.prepare(
    "INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, ?, ?, ?)",
  ).run(`bind-${opts.nodeId}`, opts.nodeId, opts.attachmentType ?? "tmux", opts.sessionName, opts.pane ?? null);
}

const NOW = () => new Date("2026-07-02T12:00:00.000Z");

describe("A3 Claude shell sampling", () => {
  const databases: Database.Database[] = [];
  afterEach(() => { for (const db of databases.splice(0)) db.close(); });

  function fixture(command = "sh", runtime = "claude-code") {
    const db = createFullTestDb(); databases.push(db);
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime });
    db.prepare("UPDATE sessions SET resume_token = 'saved-token'").run();
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": command } });
    const rows = () => [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "sh", command: "sh", startedAt: "start" },
      { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: runtime === "codex" ? "codex" : "claude",
        command: runtime === "codex" ? "codex resume saved-token" : "claude --resume saved-token",
        ...(runtime === "codex" ? { argv: ["codex", "resume", "saved-token"] } : {}), startedAt: "start" },
    ];
    const listProcesses = vi.fn(async () => rows());
    const rec = new SeatIdentityReconciler({ db, tmux, listProcesses, now: NOW });
    const verdict = () => new SeatIdentityStore(db).getForNode("n1");
    return { db, tmux, rows, listProcesses, rec, verdict };
  }

  it("does not sample native processes for direct Claude, but still makes the final command/PID observations", async () => {
    const f = fixture("claude");
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    expect(f.listProcesses).not.toHaveBeenCalled();
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(1);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(2);
  });

  it("does not verify an early direct Claude label that becomes a shell; a later stable sweep recovers", async () => {
    const f = fixture();
    vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce("claude");
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
    expect(f.listProcesses).not.toHaveBeenCalled();
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
  });

  it("uses the final direct label when an early wrapper becomes direct Claude", async () => {
    const f = fixture("claude");
    vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce("sh");
    await f.rec.reconcileAll();
    expect(f.verdict()).toMatchObject({ verdict: "verified", evidence: { observedCommand: "claude", observedPid: 10 } });
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(2);
  });

  it.each(["null", "throw"])("keeps an unproved final shell non-green after an unavailable early read: %s", async mode => {
    const f = fixture();
    if (mode === "null") vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce(null);
    else vi.mocked(f.tmux.getPaneCommand).mockRejectedValueOnce(new Error("unavailable"));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
    expect(f.listProcesses).not.toHaveBeenCalled();
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
  });

  it.each(["null", "throw"])("keeps an unavailable final command unavailable after a successful wrapper proof: %s", async mode => {
    const f = fixture();
    vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce("sh");
    if (mode === "null") vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce(null);
    else vi.mocked(f.tmux.getPaneCommand).mockRejectedValueOnce(new Error("final read failed"));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("tmux_unavailable");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(3);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(2);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
  });

  it.each(["sh", "-bash", " ZSH "])("retains two native phases plus final PID/command for an exact wrapper: %s", async command => {
    const f = fixture(command);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(3);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(2);
  });

  it.each(["token", "fingerprint", "final-pid"])("does not accept changed wrapper identity: %s", async mode => {
    const f = fixture();
    if (mode === "token") f.listProcesses.mockImplementation(async () => { const rows = f.rows(); rows[1]!.command = "claude --resume different"; return rows; });
    if (mode === "fingerprint") f.listProcesses.mockResolvedValueOnce(f.rows()).mockImplementation(async () => { const rows = f.rows(); rows[1]!.startedAt = "changed"; return rows; });
    if (mode === "final-pid") vi.mocked(f.tmux.getPanePid).mockResolvedValueOnce(10).mockResolvedValueOnce(10).mockResolvedValueOnce(12);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
  });

  // #1077 — launched as `--resume saved-token`, continued as `rotated-token`; the SessionStart hook
  // recorded the new id with how it began. Only a current-generation resume proves the seat.
  it.each([
    ["resume", "saved-token", "verified"],
    ["clear", null, "mismatch"],
    ["startup", null, "mismatch"],
    ["resume", "other-token", "mismatch"],
  ] as const)("a rotated stored token with source %s (replaced %s) reads %s", async (_source, rotatedFrom, expected) => {
    const f = fixture();
    // The registry records resume_rotated_from only for a resume into a new id; other sources leave it null.
    // The rotation names the process that qualified it: the pane's Claude (11).
    f.db.prepare("UPDATE sessions SET resume_token = 'rotated-token', resume_provenance = 'hook', resume_rotated_from = ?, resume_rotated_process = ?, resume_launch_process = ?")
      .run(rotatedFrom, rotatedFrom ? JSON.stringify({ pid: 11, startedAt: "start" }) : null,
        JSON.stringify({ token: "saved-token", pid: 11, startedAt: "start" }));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe(expected);
  });

  it("does not accept a recorded resume once the stored token is an operator's", async () => {
    const f = fixture();
    f.db.prepare("UPDATE sessions SET resume_token = 'rotated-token', resume_provenance = 'operator', resume_rotated_from = 'saved-token', resume_rotated_process = ?, resume_launch_process = ?")
      .run(JSON.stringify({ pid: 11, startedAt: "start" }), JSON.stringify({ token: "saved-token", pid: 11, startedAt: "start" }));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
  });

  it.each(["codex", "claude-code"])("keeps missing %s process proof unconfirmed after recreating the reconciler", async runtime => {
    const f = fixture("sh", runtime);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    f.listProcesses.mockRejectedValue(new Error("process read unavailable"));
    const restarted = new SeatIdentityReconciler({ db: f.db, tmux: f.tmux, listProcesses: f.listProcesses,
      now: () => new Date("2026-07-02T12:00:01.000Z") });
    await restarted.reconcileAll();
    expect(f.verdict()).toMatchObject({ verdict: "unconfirmed", reason: "process_identity_ambiguous" });
  });

  it("keeps an unchanged Codex with unreadable argv unconfirmed, not mismatched", async () => {
    const f = fixture("sh", "codex");
    f.listProcesses.mockImplementation(async () => f.rows().map(row => row.executableName === "codex" ? { ...row, argv: null } : row));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
  });

  it("does not turn a changed ancestry label into a contradicted native identity", async () => {
    const f = fixture("sh", "codex");
    f.listProcesses.mockResolvedValueOnce(f.rows()).mockResolvedValueOnce(f.rows().map(row => row.pid === 10 ? { ...row, command: "sh changed-title" } : row));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
  });

  it("keeps a genuinely replaced Codex process mismatched between the two observations", async () => {
    const f = fixture("sh", "codex");
    f.listProcesses.mockResolvedValueOnce(f.rows()).mockResolvedValueOnce(f.rows().map(row => row.pid === 11 ? { ...row, pid: 12, startedAt: "replacement-start" } : row));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
  });

  it.each(["codex", "claude-code"])("keeps a different %s conversation mismatched", async runtime => {
    const f = fixture("sh", runtime);
    f.listProcesses.mockImplementation(async () => f.rows().map(row => row.pid === 11 ? { ...row,
      command: runtime === "codex" ? "codex resume other-token" : "claude --resume other-token",
      ...(runtime === "codex" ? { argv: ["codex", "resume", "other-token"] } : {}) } : row));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
  });

  it("keeps the proven idle pane shell mismatched when its Codex process is gone", async () => {
    const f = fixture("sh", "codex");
    f.listProcesses.mockResolvedValue([{ ...f.rows()[0]!, pgid: 10, tpgid: 10 }]);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
  });

  it("reports unreadable tmux for Codex without inventing an identity mismatch", async () => {
    const f = fixture("sh", "codex");
    vi.mocked(f.tmux.listSessions).mockRejectedValue(new Error("tmux unavailable"));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("tmux_unavailable");
  });

  it("reports an absent binding for a live Codex session without inventing mismatch", async () => {
    const f = fixture("sh", "codex");
    f.db.prepare("UPDATE bindings SET tmux_pane = NULL").run();
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("binding_absent");
  });

  it.each(["codex", "claude-code"])("R1 keeps a wrapped other runtime mismatched for %s", async runtime => {
    const f = fixture("sh", runtime);
    f.listProcesses.mockImplementation(async () => [f.rows()[0]!, { pid: 11, ppid: 10, pgid: 11, tpgid: 11,
      executableName: runtime === "codex" ? "claude" : "codex", startedAt: "start",
      command: runtime === "codex" ? "claude --resume other-token" : "codex resume other-token",
      ...(runtime === "codex" ? {} : { argv: ["codex", "resume", "other-token"] }) }]);
    await f.rec.reconcileAll();
    expect(f.verdict()).toMatchObject({ verdict: "mismatch", reason: "process_identity_mismatch" });
    // The two shared snapshots only: the idle-shell proof for a shell where the agent should be takes its first sample from
    // this pass's own listing, and stops there (the shell doesn't own the foreground, so it isn't idle).
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
  });

  it.each(["first", "second"])("R1 leaves a shell idle in only the %s sample unconfirmed", async idleAt => {
    const f = fixture("sh", "codex");
    const idle = [{ ...f.rows()[0]!, pgid: 10, tpgid: 10 }];
    f.listProcesses.mockResolvedValueOnce(idleAt === "first" ? idle : f.rows())
      .mockResolvedValueOnce(idleAt === "second" ? idle : f.rows());
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
  });

  it("R1 preserves tokenless Claude uncertainty after a reconciler restart", async () => {
    const f = fixture("sh", "claude-code");
    f.db.prepare("UPDATE sessions SET resume_token = NULL").run();
    const tmux = { ...f.tmux, listPanes: vi.fn(async () => [{ id: "%1" }]) } as unknown as TmuxAdapter;
    const rec = new SeatIdentityReconciler({ db: f.db, tmux, listProcesses: f.listProcesses, now: NOW });
    await rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    f.listProcesses.mockRejectedValue(new Error("process read unavailable"));
    const restarted = new SeatIdentityReconciler({ db: f.db, tmux, listProcesses: f.listProcesses,
      now: () => new Date("2026-07-02T12:00:01.000Z") });
    await restarted.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
  });

  it.each(["opaque", "ambiguous"])("R1 leaves %s wrapped Codex evidence unconfirmed for a Claude seat", async mode => {
    const f = fixture("sh", "claude-code");
    f.listProcesses.mockImplementation(async () => {
      const other = { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "codex",
        command: "codex resume other-token", argv: mode === "opaque" ? null : ["codex", "resume", "other-token"], startedAt: "start" };
      return [f.rows()[0]!, other, ...(mode === "ambiguous" ? [{ ...other, pid: 12 }] : [])];
    });
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
  });

  it.each(["steady", "pid", "start", "unreadable", "idle"])("R2 retains a rotated Claude's %s identity evidence", async mode => {
    const f = fixture("sh", "claude-code");
    f.db.prepare(`UPDATE sessions SET resume_token = 'rotated-token', resume_provenance = 'hook',
      resume_rotated_from = 'saved-token', resume_rotated_process = ?, resume_launch_process = ?`)
      .run(JSON.stringify({ pid: 11, startedAt: "start" }), JSON.stringify({ token: "saved-token", pid: 11, startedAt: "start" }));
    let reads = 0;
    f.listProcesses.mockImplementation(async () => {
      if (++reads !== 2 || mode === "steady") return f.rows();
      if (mode === "unreadable") throw new Error("second census unavailable");
      if (mode === "idle") return [{ ...f.rows()[0]!, pgid: 10, tpgid: 10 }];
      return f.rows().map(row => row.pid === 11 ? { ...row,
        ...(mode === "pid" ? { pid: 12 } : { startedAt: "replacement-start" }) } : row);
    });
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe(mode === "steady" ? "verified" : mode === "pid" || mode === "start" ? "mismatch" : "unconfirmed");
    // A mismatch with a shell in the foreground runs the idle-shell proof's first sample on this pass's own listing: no extra read.
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
  });

  it.each(["argv-recovers", "argv-unavailable", "boundaries-change"] as const)("keeps Claude's two-sample identity honest when %s", async mode => {
    const f = fixture("sh", "claude-code");
    const argv = ["claude", "--resume", "saved-token", "--name", "seat", "--model", "sonnet"];
    let reads = 0;
    f.listProcesses.mockImplementation(async () => {
      const second = ++reads === 2;
      const observedArgv = mode === "argv-recovers" && !second || mode === "argv-unavailable" && second ? null
        : mode === "boundaries-change" && second ? ["claude", "--resume", "saved-token", "--name", "seat --model sonnet"] : argv;
      return f.rows().map(row => row.pid === 11 ? { ...row, command: argv.join(" "), argv: observedArgv } : row);
    });
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe(mode === "boundaries-change" ? "unconfirmed" : "verified");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
  });

  it("leaves Codex sampling and command count unchanged", async () => {
    const f = fixture("codex", "codex");
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(3);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(1);
  });

  // #3484: the process names saved-token, the stored conversation moved to a later one after a /clear in that process.
  it.each([
    ["the first /clear of the recorded process", { from: "saved-token", process: { pid: 11, startedAt: "start" } }, "verified"],
    ["a second /clear, which records no rotation", null, "mismatch"],
    ["a rotation recorded for another process", { from: "saved-token", process: { pid: 12, startedAt: "start" } }, "mismatch"],
  ])("verifies a resumed Codex seat after %s only as the stored rotation allows", async (_name, rotation, verdict) => {
    const f = fixture("codex", "codex");
    f.db.prepare("UPDATE sessions SET resume_token = 'later-token', resume_provenance = 'hook', resume_rotated_from = ?, resume_rotated_process = ?")
      .run(rotation?.from ?? null, rotation ? JSON.stringify(rotation.process) : null);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe(verdict);
  });

  it("does not publish a verdict for the old conversation when a second /clear lands during the sweep", async () => {
    const f = fixture("codex", "codex");
    f.db.prepare("UPDATE sessions SET resume_token = 'later-token', resume_provenance = 'hook', resume_rotated_from = 'saved-token', resume_rotated_process = ?")
      .run(JSON.stringify({ pid: 11, startedAt: "start" }));
    let calls = 0;
    f.listProcesses.mockImplementation(async () => {
      if (++calls === 2) f.db.prepare("UPDATE sessions SET resume_token = 'third-token', resume_rotated_from = NULL, resume_rotated_process = NULL").run();
      return f.rows();
    });
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).not.toBe("verified");
  });

  it.each([null, [], ["codex", "resume", "saved-token", "bad\0argument"]].map(argv => [argv]))(
    "does not mark a Codex identity verified from an opaque argv: %j", async argv => {
      const f = fixture("codex", "codex");
      f.listProcesses.mockImplementation(async () => f.rows().map(row => row.executableName === "codex" ? { ...row, argv } : row));
      await f.rec.reconcileAll();
      expect(f.verdict()?.verdict).toBe("unconfirmed");
    });

  it("fences a stop during the early command observation before process sampling or publication", async () => {
    const f = fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.tmux.getPaneCommand).mockImplementationOnce(async () => { await gate; return "sh"; });
    const pending = f.rec.reconcileAll();
    await new Promise(resolve => setImmediate(resolve));
    f.rec.stop(); release(); await pending;
    expect(f.verdict()).toBeNull();
    expect(f.listProcesses).not.toHaveBeenCalled();
  });
});

describe("classifyPaneRuntimeMatch", () => {
  it("no command signal is never a mismatch (present pane, unknown command)", () => {
    expect(classifyPaneRuntimeMatch(null, "claude-code")).toBe("match");
  });

  it("host process `node` for a live claude seat is a MATCH (no false-mismatch)", () => {
    expect(classifyPaneRuntimeMatch("node", "claude-code")).toBe("match");
  });

  it("positive same-runtime command matches", () => {
    expect(classifyPaneRuntimeMatch("claude", "claude-code")).toBe("match");
    expect(classifyPaneRuntimeMatch("codex", "codex")).toBe("match");
  });

  it("a different agent runtime occupying the pane is a MISMATCH", () => {
    expect(classifyPaneRuntimeMatch("codex", "claude-code")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("claude", "codex")).toBe("mismatch");
  });

  it("a bare shell where an agent was expected is a MISMATCH (dead process / orphan squat)", () => {
    expect(classifyPaneRuntimeMatch("zsh", "claude-code")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("-bash", "codex")).toBe("mismatch");
  });

  it("a shell for a terminal (infrastructure) node is expected — MATCH", () => {
    expect(classifyPaneRuntimeMatch("zsh", "terminal")).toBe("match");
  });
});

describe("SeatIdentityReconciler.reconcileAll", () => {
  it("timestamps a verified Codex verdict at its native proof, before the final pane census", async () => {
    const db = createFullTestDb();
    let now = NOW();
    const proofAt = new Date(now.getTime() + 2000);
    const later = new Date(now.getTime() + 3000);
    let snapshots = 0;
    try {
      seedSeat(db, { nodeId: "c1", sessionName: "c1@rig", pane: "%1", runtime: "codex" });
      const tmux = {
        ...makeTmux({ sessions: ["c1@rig"] }),
        readAllPaneProcesses: async () => {
          if (snapshots === 2) now = later;
          return new Map([["%1", { pid: 10, command: "codex" }]]);
        },
      };
      const listProcesses = async () => {
        if (++snapshots === 2) now = proofAt;
        return [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, executableName: "codex", command: "codex",
          argv: ["codex"], startedAt: "Sat Jan 1 12:00:00 2000" }];
      };
      await new SeatIdentityReconciler({ db, tmux, listProcesses, now: () => now }).reconcileAll();
      expect(new SeatIdentityStore(db).getForNode("c1")).toMatchObject({
        verdict: "verified", observedAt: proofAt.toISOString(),
      });
    } finally { db.close(); }
  });

  it("shares two native observations across wrapped Codex seats and rejects later stale or missing proof", async () => {
    const db = createFullTestDb();
    for (const n of [1, 2]) {
      seedSeat(db, { nodeId: `c${n}`, sessionName: `c${n}@rig`, pane: `%${n}`, runtime: "codex" });
      db.prepare("UPDATE sessions SET resume_token = ? WHERE node_id = ?").run(`thread-${n}`, `c${n}`);
    }
    const tmux = makeTmux({ sessions: ["c1@rig", "c2@rig"], panePid: { "%1": 10, "%2": 20 }, paneCommand: { "%1": "bash", "%2": "node" } });
    const rows = [1, 2].flatMap(n => [
      { pid: n * 10, ppid: 1, pgid: n * 10, tpgid: n * 10 + 1, executableName: "bash", command: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: n * 10 + 1, ppid: n * 10, pgid: n * 10 + 1, tpgid: n * 10 + 1, executableName: "codex",
        command: `codex resume thread-${n}`, argv: ["codex", "resume", `thread-${n}`], startedAt: "Sat Jan  1 12:00:00 2000" },
    ]);
    const listProcesses = vi.fn(async () => rows);
    const rec = new SeatIdentityReconciler({ db, tmux, listProcesses, now: NOW });
    const store = new SeatIdentityStore(db);
    await rec.reconcileAll();
    expect(listProcesses).toHaveBeenCalledTimes(2);
    for (const n of [1, 2]) expect(store.getForNode(`c${n}`)).toMatchObject({ verdict: "verified", evidence: { observedPid: n * 10 + 1 } });

    // A reused native PID during the next sweep cannot retain the old green.
    listProcesses.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.map(r => r.pid === 11 ? { ...r, startedAt: "Sat Jan  1 12:00:01 2000" } : r));
    await rec.reconcileAll();
    expect(store.getForNode("c1")?.verdict).toBe("mismatch");
    expect(store.getForNode("c2")?.verdict).toBe("verified");

    db.prepare("UPDATE sessions SET resume_token = 'wrong' WHERE node_id = 'c1'").run();
    await rec.reconcileAll();
    expect(store.getForNode("c1")?.verdict).toBe("mismatch");
    listProcesses.mockResolvedValue([]);
    await rec.reconcileAll();
    for (const n of [1, 2]) expect(store.getForNode(`c${n}`)?.verdict).toBe("unconfirmed");
    db.close();
  });

  it("keeps fresh Codex distinct from resume, and cannot verify an unavailable pane", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "c1", sessionName: "c1@rig", pane: "%1", runtime: "codex" });
    const tmux = makeTmux({ sessions: ["c1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": "codex" } });
    const listProcesses = vi.fn(async () => [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, executableName: "codex",
      command: "codex -m configured-model", argv: ["codex", "-m", "configured-model"], startedAt: "Sat Jan  1 12:00:00 2000" }]);
    const rec = new SeatIdentityReconciler({ db, tmux, listProcesses, now: NOW });
    await rec.reconcileAll();
    expect(new SeatIdentityStore(db).getForNode("c1")?.verdict).toBe("verified");
    vi.mocked(tmux.listSessions).mockRejectedValue(new Error("unavailable"));
    await rec.reconcileAll();
    expect(new SeatIdentityStore(db).getForNode("c1")?.verdict).toBe("tmux_unavailable");
    db.close();
  });

  it("VERIFIED — matching pane pid + command persists a verified verdict", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 4242 }, paneCommand: { "%1": "node" } });
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    const v = new SeatIdentityStore(db).getForNode("n1");
    expect(v?.verdict).toBe("verified");
    expect(v?.evidence.observedPid).toBe(4242);
    expect(v?.evidence.registeredPane).toBe("%1");
    expect(v?.reason).toBeNull();
    db.close();
  });

  it("MISMATCH — orphan/squat process (shell) persists a process_identity_mismatch verdict", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    // Same session name still live (squat), but the pane now runs a bare shell.
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 9999 }, paneCommand: { "%1": "zsh" } });
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    const v = new SeatIdentityStore(db).getForNode("n1");
    expect(v?.verdict).toBe("mismatch");
    expect(v?.reason).toBe("process_identity_mismatch");
    expect(v?.evidenceSource).toBe("pane_process");
    expect(v?.evidence.observedCommand).toBe("zsh");
    db.close();
  });

  // A crashed agent (kill -9, its pane back at a shell prompt): the same two-sample idle-shell proof a launch uses marks the
  // mismatch with its own reason, agent_exited_to_shell. A shell with another process holding the foreground isn't an idle shell, and isn't marked.
  it.each([
    ["the pane's own shell owns the foreground, alone", [{ pid: 9999, ppid: 1, pgid: 9999, tpgid: 9999, executableName: "bash", command: "-bash", startedAt: "start" }], true],
    // Claude suspended with Ctrl+Z: the shell owns the foreground, but the stopped Claude is still its child. `fg` resumes it.
    ["a Claude suspended to it (Ctrl+Z) is still its child", [{ pid: 9999, ppid: 1, pgid: 9999, tpgid: 9999, executableName: "bash", command: "-bash", startedAt: "start" },
      { pid: 10000, ppid: 9999, pgid: 10000, tpgid: 9999, executableName: "claude", command: "claude --resume saved", startedAt: "start", state: "T" }], false],
    ["another process holds the foreground", [{ pid: 9999, ppid: 1, pgid: 9999, tpgid: 10000, executableName: "bash", command: "-bash", startedAt: "start" },
      { pid: 10000, ppid: 9999, pgid: 10000, tpgid: 10000, executableName: "vim", command: "vim notes", startedAt: "start" }], false],
  ] as const)("MISMATCH with a shell in the foreground: agent_exited_to_shell when %s", async (_name, rows, exited) => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 9999 }, paneCommand: { "%1": "bash" } });
    const rec = new SeatIdentityReconciler({ db, tmux, listProcesses: async () => rows as never, now: NOW });
    await rec.reconcileAll();
    const v = new SeatIdentityStore(db).getForNode("n1");
    expect(v).toMatchObject({ verdict: "mismatch", reason: exited ? "agent_exited_to_shell" : "process_identity_mismatch" });
    db.close();
  });

  // A launch marks the session running on its default shell while startup is pending, before the agent starts there: that
  // idle shell passes the empty-shell proof, but the agent hasn't exited, so the mismatch keeps its own reason.
  it("doesn't call a seat whose startup is pending exited, though its idle shell passes the proof", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    db.prepare("UPDATE sessions SET startup_status = 'pending' WHERE id = 'sess-n1'").run();
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 9999 }, paneCommand: { "%1": "bash" } });
    const rows = [{ pid: 9999, ppid: 1, pgid: 9999, tpgid: 9999, executableName: "bash", command: "-bash", startedAt: "start" }];
    const rec = new SeatIdentityReconciler({ db, tmux, listProcesses: async () => rows as never, now: NOW });
    await rec.reconcileAll();
    expect(new SeatIdentityStore(db).getForNode("n1")).toMatchObject({ verdict: "mismatch", reason: "process_identity_mismatch" });
    // Once startup is ready, the same pane reads exited.
    db.prepare("UPDATE sessions SET startup_status = 'ready' WHERE id = 'sess-n1'").run();
    await rec.reconcileAll();
    expect(new SeatIdentityStore(db).getForNode("n1")).toMatchObject({ verdict: "mismatch", reason: "agent_exited_to_shell" });
    db.close();
  });

  it("PANE_MISSING (pane gone, session alive) → pane_pid_gone", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    // session listed live, but the registered pane no longer resolves.
    const tmux = { ...makeTmux({ sessions: ["s1@rig"], panePid: { "%1": null } }),
      listPanes: async () => [{ id: "%2" }] as never };
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    const v = new SeatIdentityStore(db).getForNode("n1");
    expect(v?.verdict).toBe("pane_missing");
    expect(v?.reason).toBe("pane_pid_gone");
    expect(v?.evidenceSource).toBe("pane_process");
    expect(rec.backgroundWorkUnknown()).toEqual([{ nodeId: "n1", rigId: "rig-1", sessionName: "s1@rig", state: "unknown", reason: "pane_pid_gone", observedAt: NOW().toISOString(), processes: [] }]);
    db.close();
  });

  it("carries observed descendants across pane loss only for the same occupant", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "codex" });
    const registry = new SessionRegistry(db);
    registry.mintOccupantTenure("n1", "initial", "first");
    db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE node_id = ?").run("2026-07-02 11:00:00", "n1");
    let lost = false, censusFails = false, hidden = false;
    const root = { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "bash", command: "bash", startedAt: "2026-07-02T11:00:00Z" };
    const codex = { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "codex", command: "codex", argv: ["codex"], startedAt: "2026-07-02T11:00:30Z" };
    const child = { pid: 12, ppid: 11, command: "worker", startedAt: "2026-07-02T11:01:00Z" };
    const tmux = {
      ...makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": "bash" } }),
      readAllPaneProcesses: async () => lost ? new Map() : new Map([["%1", { pid: 10, command: "bash" }]]),
      listPanes: async () => [{ id: lost ? "%2" : "%1" }] as never,
      getPanePid: async () => lost ? null : 10,
    };
    const census = vi.fn(async () => {
        if (censusFails) throw new Error("process table unavailable");
        return { rows: lost ? [{ ...child, ppid: 1 }] : [root, codex, child], permissionHiddenPids: hidden ? [99] : [] };
      });
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW, readProcessTableCensus: census,
      listProcesses: async () => lost ? [{ ...child, ppid: 1 }] : [root, codex, child] });
    await rec.reconcileAll();
    expect(census).toHaveBeenCalledTimes(2);
    lost = true;
    await rec.reconcileAll();
    expect(rec.backgroundWorkUnknown()).toMatchObject([{
      sessionName: "s1@rig", state: "unknown", reason: "pane_pid_gone",
      processes: [{ pid: 12, command: "worker", startedAt: child.startedAt }],
    }]);
    const { app } = createTestApp(db, { appDeps: { seatIdentityReconciler: rec } });
    const health = await (await app.request("/healthz")).json() as { backgroundWork: unknown };
    expect(health.backgroundWork).toMatchObject([{ sessionName: "s1@rig", processes: [{ pid: 12, command: "worker", startedAt: child.startedAt }] }]);
    hidden = true;
    await rec.reconcileAll();
    expect(rec.backgroundWorkUnknown()).toMatchObject([{ processes: [] }]);
    hidden = false;
    await rec.reconcileAll();
    expect(rec.backgroundWorkUnknown()).toMatchObject([{ processes: [{ pid: 12 }] }]);
    censusFails = true;
    await rec.reconcileAll();
    expect(rec.backgroundWorkUnknown()).toMatchObject([{ processes: [] }]);
    censusFails = false;
    await rec.reconcileAll();
    expect(rec.backgroundWorkUnknown()).toMatchObject([{ processes: [{ pid: 12 }] }]);
    registry.mintOccupantTenure("n1", "handover", "second");
    // Health serves the last completed sweep until the new tenure is reconciled.
    expect((await (await app.request("/healthz")).json() as { backgroundWork: unknown }).backgroundWork)
      .toMatchObject([{ processes: [{ pid: 12 }] }]);
    await rec.reconcileAll();
    expect(rec.backgroundWorkUnknown()).toEqual([]);
    db.prepare("UPDATE sessions SET status = 'stopped' WHERE node_id = 'n1'").run();
    await rec.reconcileAll();
    expect(rec.backgroundWorkUnknown()).toEqual([]);
    db.close();
    const afterClose = await (await app.request("/healthz")).json() as { backgroundWork: unknown };
    expect(afterClose.backgroundWork).toEqual([]);
  });

  it.each(["complete", "hidden", "failed"] as const)("reuses one empty-session census with retained background evidence (%s)", async mode => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "codex" });
      const registry = new SessionRegistry(db);
      registry.mintOccupantTenure("n1", "initial", "first");
      db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE node_id = ?").run("2026-07-02 11:00:00", "n1");
      let lost = false;
      const root = { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "bash", command: "bash", startedAt: "2026-07-02T11:00:00Z" };
      const codex = { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "codex", command: "codex", argv: ["codex"], startedAt: "2026-07-02T11:00:30Z" };
      const child = { pid: 12, ppid: 11, command: "worker", startedAt: "2026-07-02T11:01:00Z" };
      const tmux = { ...makeTmux({ panePid: { "%1": 10 }, paneCommand: { "%1": "bash" } }),
        listSessions: async () => lost ? [] : [{ name: "s1@rig" }] as never,
        probeSession: async () => ({ state: lost ? "absent" as const : "present" as const }),
        readAllPaneProcesses: async () => lost ? new Map() : new Map([["%1", { pid: 10, command: "bash" }]]) };
      const census = vi.fn(async () => {
        if (lost && mode === "failed") throw new Error("census unavailable");
        return { rows: lost ? [{ ...child, ppid: 1 }] : [root, codex, child], permissionHiddenPids: lost && mode === "hidden" ? [99] : [] };
      });
      const rec = new SeatIdentityReconciler({ db, tmux, now: NOW, readProcessTableCensus: census,
        listProcesses: async () => lost ? [{ ...child, ppid: 1 }] : [root, codex, child] });
      await rec.reconcileAll();
      expect(census).toHaveBeenCalledTimes(2); // Healthy native proof keeps two fresh observations.
      lost = true;
      for (let sweep = 0; sweep < 2; sweep++) {
        census.mockClear();
        await rec.reconcileAll();
        expect(census).toHaveBeenCalledTimes(1);
        expect(rec.backgroundWorkUnknown()).toMatchObject([{ state: "unknown", reason: "session_missing",
          processes: mode === "complete" ? [{ pid: 12, command: "worker" }] : [] }]);
      }
    } finally { db.close(); }
  });

  it("uses the first census time to reject a newborn descendant after a slow sweep", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "codex" });
    new SessionRegistry(db).mintOccupantTenure("n1", "initial", "first");
    db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE node_id = ?").run("2026-07-02 11:00:00", "n1");
    let lost = false, now = Date.parse("2026-07-02T12:00:00Z");
    const root = { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "bash", command: "bash", startedAt: "2026-07-02T11:00:00Z" };
    const codex = { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "codex", command: "codex", argv: ["codex"], startedAt: "2026-07-02T11:00:30Z" };
    const child = { pid: 12, ppid: 11, command: "worker", startedAt: "2026-07-02T12:00:00Z" };
    const tmux = { ...makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": "bash" } }),
      readAllPaneProcesses: async () => lost ? new Map() : new Map([["%1", { pid: 10, command: "bash" }]]),
      listPanes: async () => [{ id: lost ? "%2" : "%1" }] as never, getPanePid: async () => lost ? null : 10 };
    const rec = new SeatIdentityReconciler({ db, tmux, now: () => new Date(now),
      readProcessTableCensus: async () => { now += 3000; return { rows: lost ? [{ ...child, ppid: 1 }] : [root, codex, child], permissionHiddenPids: [] }; },
      listProcesses: async () => [root, codex, child] });
    await rec.reconcileAll();
    lost = true;
    await rec.reconcileAll();
    expect(rec.backgroundWorkUnknown()).toMatchObject([{ state: "unknown", processes: [] }]);
    db.close();
  });

  it("does not retain descendants when the pane root changes identity between snapshots", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "codex" });
    new SessionRegistry(db).mintOccupantTenure("n1", "initial", "first");
    db.prepare("UPDATE occupant_tenures SET boot_at = ? WHERE node_id = ?").run("2026-07-02 11:00:00", "n1");
    let lost = false, reads = 0;
    const child = { pid: 12, ppid: 11, command: "worker", startedAt: "2026-07-02T11:01:00Z" };
    const codex = { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: "codex", command: "codex", argv: ["codex"], startedAt: "2026-07-02T11:00:30Z" };
    const root = { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "bash", command: "bash", startedAt: "2026-07-02T11:00:00Z" };
    const tmux = {
      ...makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": "bash" } }),
      readAllPaneProcesses: async () => lost ? new Map() : new Map([["%1", { pid: 10, command: "bash" }]]),
      listPanes: async () => [{ id: lost ? "%2" : "%1" }] as never,
      getPanePid: async () => lost ? null : 10,
    };
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW, readProcessTableCensus: async () => ({
      rows: lost ? [{ ...child, ppid: 1 }] : [{ ...root,
        startedAt: ++reads === 1 ? "2026-07-02T11:00:00Z" : "2026-07-02T11:00:01Z" }, codex, child],
      permissionHiddenPids: [],
    }), listProcesses: async () => [root, codex, child] });
    await rec.reconcileAll();
    lost = true;
    await rec.reconcileAll();
    expect(rec.backgroundWorkUnknown()).toMatchObject([{ state: "unknown", processes: [] }]);
    db.close();
  });

  it("does not start a process census just for a live direct seat", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    new SessionRegistry(db).mintOccupantTenure("n1", "initial", "first");
    const census = vi.fn(async () => ({ rows: [], permissionHiddenPids: [] }));
    const tmux = {
      ...makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": "claude" } }),
      readAllPaneProcesses: async () => new Map([["%1", { pid: 10, command: "claude" }]]),
    };
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW, readProcessTableCensus: census });
    await rec.reconcileAll();
    expect(census).not.toHaveBeenCalled();
    db.close();
  });

  it("PANE_MISSING (session gone entirely) → session_missing", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    // Another session is live (tmux is up), but s1@rig is gone.
    const tmux = makeTmux({ sessions: ["other@rig"], panePid: { "%1": null } });
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    const v = new SeatIdentityStore(db).getForNode("n1");
    expect(v?.verdict).toBe("pane_missing");
    expect(v?.reason).toBe("session_missing");
    expect(v?.evidenceSource).toBe("tmux_session");
    expect(rec.backgroundWorkUnknown()).toEqual([{ nodeId: "n1", rigId: "rig-1", sessionName: "s1@rig", state: "unknown", reason: "session_missing", observedAt: NOW().toISOString(), processes: [] }]);
    db.close();
  });

  it("NULL pane + live target → named binding_absent, not tmux_unavailable", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: null, runtime: "claude-code" });
    const tmux = makeTmux({ sessions: ["s1@rig"] });
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    const v = new SeatIdentityStore(db).getForNode("n1");
    expect(v?.verdict).toBe("binding_absent");
    expect(v?.reason).toBe("binding_pane_missing");
    expect(v?.evidence.registeredPane).toBeNull();
    db.close();
  });

  it("NULL pane + absent target while tmux has another session → down-ranking session_missing", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: null, runtime: "claude-code" });
    const tmux = makeTmux({ sessions: ["other@rig"] });
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    const v = new SeatIdentityStore(db).getForNode("n1");
    expect(v?.verdict).toBe("pane_missing");
    expect(v?.reason).toBe("session_missing");
    expect(v?.evidence.registeredPane).toBeNull();
    db.close();
  });

  it("TMUX BLIP GUARD — listSessions throws → tmux_unavailable, never down-ranks", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    const tmux = makeTmux({ throwListSessions: true });
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    const v = new SeatIdentityStore(db).getForNode("n1");
    expect(v?.verdict).toBe("tmux_unavailable");
    expect(v?.reason).toBe("tmux_unavailable");
    db.close();
  });

  it("TMUX BLIP GUARD — zero live sessions while seats exist → tmux_unavailable (not session_missing for all)", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    const tmux = makeTmux({ sessions: [], panePid: { "%1": null } });
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    const v = new SeatIdentityStore(db).getForNode("n1");
    expect(v?.verdict).toBe("tmux_unavailable");
    db.close();
  });

  it("a nonempty fresh pane list disables retained session absence despite the earlier session snapshot", async () => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1" });
      db.prepare("UPDATE sessions SET created_at = '2026-01-01 00:00:00'").run();
      let paneSeen = false;
      const tmux = {
        ...makeTmux({ sessions: ["other@rig"] }),
        readAllPaneProcesses: vi.fn(async () => paneSeen
          ? new Map([["%1", { pid: null, command: "claude", dead: true }]]) : new Map()),
        listPanes: vi.fn(async () => [{ id: "%other", index: 0, cwd: "/", width: 80, height: 24, active: true }]),
      };
      const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });
      await rec.reconcileAll();
      expect(nodeSessionConfirmedMissing(db, "n1")).toBe(true);

      paneSeen = true;
      await rec.reconcileAll();
      expect(tmux.listPanes).toHaveBeenCalledWith("s1@rig", true);
      expect(new SeatIdentityStore(db).getForNode("n1")).toMatchObject({
        verdict: "tmux_unavailable", reason: "tmux_unavailable",
      });
      expect(nodeSessionConfirmedMissing(db, "n1")).toBe(false);
    } finally { db.close(); }
  });

  it("clears retained stopped evidence when a live listing has an unreadable pid", async () => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1" });
      db.prepare("UPDATE sessions SET created_at = '2026-01-01 00:00:00'").run();
      const state: TmuxState = { sessions: ["other@rig"] };
      const rec = new SeatIdentityReconciler({ db, tmux: makeTmux(state), now: NOW });
      await rec.reconcileAll();
      expect(nodeSessionConfirmedMissing(db, "n1")).toBe(true);

      state.sessions = ["s1@rig"];
      await rec.reconcileAll();
      expect(new SeatIdentityStore(db).getForNode("n1")).toMatchObject({
        verdict: "tmux_unavailable", reason: "tmux_unavailable",
      });
      expect(nodeSessionConfirmedMissing(db, "n1")).toBe(false);
    } finally { db.close(); }
  });

  it("clears retained stopped evidence when an unreadable probe has a recorded process", async () => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1" });
      db.prepare("UPDATE sessions SET created_at = '2026-01-01 00:00:00'").run();
      const store = new SeatIdentityStore(db);
      store.upsert({ nodeId: "n1", verdict: "verified", evidenceSource: null, reason: null,
        evidence: { registeredPane: "%1", observedPid: 4242, observedPanePid: 4241, observedCommand: "claude", matchedLayer: 1 },
        sessionName: "s1@rig", observedAt: NOW().toISOString() });
      const state: TmuxState = { sessions: ["other@rig"] };
      let processAlive = false;
      const census = vi.fn(async () => ({ rows: processAlive
        ? [{ pid: 4242, ppid: 4241, command: "claude", startedAt: "Wed Jan  1 00:00:00 2025" }] : [], permissionHiddenPids: [] }));
      const tmux = { ...makeTmux(state), probeSession: vi.fn(async () => ({
        state: "transport_unavailable" as const, cause: "error connecting to /tmp/tmux-501/default (Permission denied)",
      })) };
      const rec = new SeatIdentityReconciler({ db, tmux, now: NOW, readProcessTableCensus: census });
      await rec.reconcileAll();
      expect(nodeSessionConfirmedMissing(db, "n1")).toBe(true);

      state.sessions = [];
      processAlive = true;
      census.mockClear();
      await rec.reconcileAll();
      expect(new SeatIdentityStore(db).getForNode("n1")).toMatchObject({
        verdict: "tmux_unavailable", reason: "tmux_unavailable",
      });
      expect(nodeSessionConfirmedMissing(db, "n1")).toBe(false);
      expect(census).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it("clears retained stopped evidence when the listing fails but the seat's own probe finds its session", async () => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1" });
      db.prepare("UPDATE sessions SET created_at = '2026-01-01 00:00:00'").run();
      const state: TmuxState = { sessions: ["other@rig"] };
      const tmux = { ...makeTmux(state), probeSession: vi.fn(async () => ({ state: "present" as const })) };
      const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });
      await rec.reconcileAll();
      expect(nodeSessionConfirmedMissing(db, "n1")).toBe(true);

      state.throwListSessions = true;
      await rec.reconcileAll();
      expect(new SeatIdentityStore(db).getForNode("n1")).toMatchObject({
        verdict: "tmux_unavailable", reason: "tmux_unavailable",
      });
      expect(nodeSessionConfirmedMissing(db, "n1")).toBe(false);
    } finally { db.close(); }
  });

  it("non-running seats are pruned; only running tmux-bound seats get verdicts", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    seedSeat(db, { nodeId: "n2", sessionName: "s2@rig", pane: "%2", runtime: "claude-code", status: "exited" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 1 }, paneCommand: { "%1": "node" } });
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    const store = new SeatIdentityStore(db);
    expect(store.getForNode("n1")?.verdict).toBe("verified");
    expect(store.getForNode("n2")).toBeNull();
    db.close();
  });

  it("keeps a released seat's recorded process through the prune, and still prunes a stopped one", async () => {
    // rig unclaim leaves the latest row detached with origin claimed, and the process running. A fresh launch reads
    // that process's record before reopening a tmux server, so the 5 s sweep mustn't drop it.
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", status: "detached" });
    db.prepare("UPDATE sessions SET origin = 'claimed' WHERE node_id = 'n1'").run();
    seedSeat(db, { nodeId: "n2", sessionName: "s2@rig", pane: "%2", status: "exited" });
    const store = new SeatIdentityStore(db);
    for (const [nodeId, sessionName, pid] of [["n1", "s1@rig", 5151], ["n2", "s2@rig", 6161]] as const) {
      store.upsert({ nodeId, verdict: "verified", evidenceSource: null, reason: null,
        evidence: { registeredPane: "%1", observedPid: pid, observedPanePid: pid - 1, observedCommand: "claude", matchedLayer: 1 },
        sessionName, observedAt: NOW().toISOString() });
    }
    const rec = new SeatIdentityReconciler({ db, tmux: makeTmux({ sessions: [] }), now: NOW });

    await rec.reconcileAll();

    expect(store.getProcessEvidence("n1")).toEqual({ sessionName: "s1@rig", pid: 5151, panePid: 5150, observedAt: NOW().toISOString() });
    expect(store.getForNode("n2")).toBeNull();
    db.close();
  });

  it("liveness is NOT derived from heartbeats — a dead pane stays non-green regardless of any heartbeat", async () => {
    // The reconciler never reads queue/classifier/hook state; a seat whose pane
    // is gone yields pane_missing even if (hypothetically) work/heartbeats exist.
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    // Simulate an active queue heartbeat for the seat (must not upgrade liveness).
    db.prepare(
      "INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("q1", "2026-07-02T12:00:00Z", "2026-07-02T12:00:00Z", "op@rig", "s1@rig", "pending", "do work");
    const tmux = { ...makeTmux({ sessions: ["s1@rig"], panePid: { "%1": null } }),
      listPanes: async () => [{ id: "%2" }] as never };
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });

    await rec.reconcileAll();

    expect(new SeatIdentityStore(db).getForNode("n1")?.verdict).toBe("pane_missing");
    db.close();
  });
});

// A seat whose tmux session is gone keeps its binding's pane id. tmux numbers panes per server, so after a server
// restart (or seats relaunched onto a new server) that id can belong to a different seat's live pane. Reported on 0.7.18:
// rig ps read the missing seat running/verified while its activity read session_missing, and its reminder failed for hours.
describe("a missing seat's recycled pane id", () => {
  const databases: Database.Database[] = [];
  afterEach(() => { for (const db of databases.splice(0)) db.close(); });

  /** `lead@team` is gone; `other@team` now owns the live pane `%22` that lead's binding still names. */
  function recycled(opts: { runtime?: string; token?: string | null; command?: string;
    sessions?: string[]; members?: Record<string, string[] | "missing"> } = {}) {
    const db = createFullTestDb(); databases.push(db);
    seedSeat(db, { nodeId: "lead", sessionName: "lead@team", pane: "%22", runtime: opts.runtime ?? "claude-code" });
    seedSeat(db, { nodeId: "other", sessionName: "other@team", pane: "%22", runtime: "claude-code" });
    db.prepare("UPDATE sessions SET created_at = '2026-01-01 00:00:00'").run();
    if (opts.token !== null) db.prepare("UPDATE sessions SET resume_token = ? WHERE node_id = 'lead'").run(opts.token ?? "lead-token");
    const members = { "other@team": ["%22"], ...(opts.members ?? {}) } as Record<string, string[] | "missing">;
    const tmux = {
      ...makeTmux({ sessions: opts.sessions ?? ["other@team"], panePid: { "%22": 5000 }, paneCommand: { "%22": opts.command ?? "claude" } }),
      readAllPaneProcesses: vi.fn(async () => new Map([["%22", { pid: 5000, command: opts.command ?? "claude" }]])),
      // Real tmux answers list-panes for a session it doesn't have with "can't find session", which the adapter throws.
      listPanes: vi.fn(async (session: string) => {
        const ids = members[session] ?? "missing";
        if (ids === "missing") throw new Error(`can't find session: ${session}`);
        return ids.map((id, index) => ({ id, index, cwd: "/tmp", width: 80, height: 24, active: index === 0 })) as never;
      }),
    };
    const rec = new SeatIdentityReconciler({ db, tmux, now: NOW, listProcesses: async () => [] });
    const store = new SeatIdentityStore(db);
    return { db, tmux, rec, store };
  }

  it.each([
    ["Claude with a resume token, labelled claude", { command: "claude" }],
    ["Claude without a token, labelled node", { token: null, command: "node" }],
    ["Claude labelled with its version", { command: "2.1.89" }],
    ["Codex", { runtime: "codex", command: "claude" }],
  ] as const)("reads the missing seat session_missing, not its neighbour's pane: %s", async (_label, opts) => {
    const f = recycled(opts);
    await f.rec.reconcileAll();
    expect(f.store.getForNode("lead")).toMatchObject({
      verdict: "pane_missing", reason: "session_missing", evidenceSource: "tmux_session",
      evidence: { registeredPane: "%22", observedPid: null, observedCommand: null },
    });
    expect(nodeSessionConfirmedMissing(f.db, "lead")).toBe(true);
    // The neighbour's process is never recorded as the missing seat's last process.
    expect(f.store.getProcessEvidence("lead")).toBeNull();
    // The pane's real owner is unaffected.
    expect(f.store.getForNode("other")).toMatchObject({ verdict: "verified", evidence: { observedPid: 5000 } });
  });

  it("keeps a missing session that a failed send recorded through the next sweep", async () => {
    // SessionTransport records this when a send (a reminder, say) finds no such session; the sweep used to overwrite it.
    const f = recycled();
    f.store.upsert({ nodeId: "lead", verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
      evidence: { registeredPane: "%22", observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName: "lead@team", observedAt: "2026-07-02T11:59:00.000Z" });
    for (let sweep = 0; sweep < 2; sweep++) {
      await f.rec.reconcileAll();
      expect(f.store.getForNode("lead")).toMatchObject({ verdict: "pane_missing", reason: "session_missing" });
      expect(nodeSessionConfirmedMissing(f.db, "lead")).toBe(true);
    }
  });

  it("a session that appears after the listing without the bound pane reads unavailable, not missing or verified", async () => {
    const f = recycled({ members: { "lead@team": ["%40"] } });
    await f.rec.reconcileAll();
    expect(f.tmux.listPanes).toHaveBeenCalledWith("lead@team", true);
    expect(f.store.getForNode("lead")).toMatchObject({ verdict: "tmux_unavailable", reason: "tmux_unavailable" });
    expect(nodeSessionConfirmedMissing(f.db, "lead")).toBe(false);
  });

  // Boundaries: these read the same before and after the fix.
  it("a listing that missed a session whose pane is still its own keeps verifying it", async () => {
    const f = recycled({ members: { "lead@team": ["%22"] } });
    await f.rec.reconcileAll();
    expect(f.store.getForNode("lead")).toMatchObject({ verdict: "verified", reason: null });
  });

  it("the same recycled pane under an unreadable listing stays unknown, not missing", async () => {
    const f = recycled();
    vi.mocked(f.tmux.listSessions).mockRejectedValue(new Error("error connecting to /tmp/tmux-501/default (Permission denied)"));
    await f.rec.reconcileAll();
    expect(f.store.getForNode("lead")).toMatchObject({ verdict: "tmux_unavailable", reason: "tmux_unavailable" });
    expect(nodeSessionConfirmedMissing(f.db, "lead")).toBe(false);
  });

  it("a listed session's own live pane still verifies, with no extra session read", async () => {
    const f = recycled({ sessions: ["other@team", "lead@team"], members: { "lead@team": ["%22"] } });
    await f.rec.reconcileAll();
    expect(f.store.getForNode("lead")).toMatchObject({ verdict: "verified", evidence: { observedPid: 5000 } });
    expect(f.tmux.listPanes).not.toHaveBeenCalled();
  });
});

describe("seat_identity_verdicts schema (migration 046)", () => {
  it("the table exists with the expected columns", () => {
    const db = createFullTestDb();
    const cols = (db.pragma("table_info(seat_identity_verdicts)") as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining([
        "node_id", "verdict", "evidence_source", "reason", "registered_pane",
        "observed_pid", "observed_command", "matched_layer", "session_name", "observed_at",
      ]),
    );
    db.close();
  });

  it("upsert is last-writer-wins per node_id", () => {
    const db = createFullTestDb();
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1','r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n1','rig-1','p.n1','claude-code','/tmp')").run();
    const store = new SeatIdentityStore(db);
    const base = {
      nodeId: "n1",
      evidenceSource: "pane_process" as const,
      reason: null,
      evidence: { registeredPane: "%1", observedPid: 1, observedCommand: "node", matchedLayer: 1 },
      sessionName: "s1@rig",
      observedAt: "2026-07-02T12:00:00.000Z",
    };
    store.upsert({ ...base, verdict: "verified" });
    store.upsert({ ...base, verdict: "mismatch", reason: "process_identity_mismatch" });
    expect(store.getForNode("n1")?.verdict).toBe("mismatch");
    expect(db.prepare("SELECT COUNT(*) c FROM seat_identity_verdicts").get()).toEqual({ c: 1 });
    db.close();
  });
});


describe("SeatIdentityReconciler — bounded polling", () => {
  it("reports a failed fallback write and polls again on the next tick", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 42 }, paneCommand: { "%1": "claude" } });
    const rec = new SeatIdentityReconciler({ db, tmux });
    const busy = () => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); };
    const write = vi.spyOn(SeatIdentityStore.prototype, "upsert").mockImplementationOnce(busy).mockImplementationOnce(busy);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      rec.start(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(write).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("identity"), expect.objectContaining({ code: "SQLITE_BUSY" }));
      await vi.advanceTimersByTimeAsync(100);
      expect(new SeatIdentityStore(db).getForNode("n1")?.verdict).toBe("verified");
    } finally {
      rec.stop();
      log.mockRestore();
      write.mockRestore();
      vi.useRealTimers();
      db.close();
    }
  });

  it("holds one sweep through delayed listing and verdict reads, then observes a changed occupant", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 42 }, paneCommand: { "%1": "zsh" } });
    let releaseList!: () => void;
    let releaseCommand!: () => void;
    const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
    const commandGate = new Promise<void>((resolve) => { releaseCommand = resolve; });
    vi.mocked(tmux.listSessions).mockImplementationOnce(async () => {
      await listGate;
      return [{ name: "s1@rig", windows: 1, created: "", attached: false }];
    });
    // This tokenless legacy fixture has no sole-pane capability, so its one
    // verdict read sees Claude during the held sweep; the next sees the shell.
    vi.mocked(tmux.getPaneCommand).mockImplementationOnce(async () => { await commandGate; return "claude"; });
    const rec = new SeatIdentityReconciler({ db, tmux, listProcesses: async () => [] });
    const store = new SeatIdentityStore(db);
    rec.start(100);
    try {
      await vi.advanceTimersByTimeAsync(2000);
      // Twenty ticks, but the first availability read is still outstanding.
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);
      expect(store.getForNode("n1")).toBeNull();
      releaseList();
      await vi.advanceTimersByTimeAsync(1000);
      // The guard covers the whole sweep, not only its availability probe.
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);
      expect(tmux.getPaneCommand).toHaveBeenCalledTimes(1);
      expect(store.getForNode("n1")).toBeNull();
      releaseCommand();
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.getForNode("n1")?.verdict).toBe("verified");
      await vi.advanceTimersByTimeAsync(100);
      expect(tmux.listSessions).toHaveBeenCalledTimes(2);
      expect(store.getForNode("n1")?.verdict).toBe("mismatch");
    } finally {
      rec.stop(); releaseList(); releaseCommand();
      await new Promise((resolve) => setImmediate(resolve));
      vi.useRealTimers(); db.close();
    }
  });

  it("stop/restart fences a pending native observation without releasing its flight early", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "c1", sessionName: "c1@rig", pane: "%1", runtime: "codex" });
    const tmux = makeTmux({ sessions: ["c1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": "codex" } });
    const rows = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, executableName: "codex", command: "codex", argv: ["codex"],
      startedAt: "Sat Jan  1 12:00:00 2000" }];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const listProcesses = vi.fn(async () => rows).mockImplementationOnce(async () => { await gate; return rows; });
    const rec = new SeatIdentityReconciler({ db, tmux, listProcesses });
    const store = new SeatIdentityStore(db);
    rec.start(100);
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(listProcesses).toHaveBeenCalledTimes(1);
      rec.stop(); rec.start(100);
      await vi.advanceTimersByTimeAsync(1000);
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);
      release();
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.getForNode("c1")).toBeNull();
      expect(listProcesses).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(listProcesses).toHaveBeenCalledTimes(3); // two fresh observations
      expect(store.getForNode("c1")?.verdict).toBe("verified");
    } finally {
      rec.stop(); release();
      await new Promise((resolve) => setImmediate(resolve));
      vi.useRealTimers(); db.close();
    }
  });

  it("releases after availability and per-seat failures and recovers on a later sweep", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", pane: "%1" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 42 }, paneCommand: { "%1": "claude" } });
    vi.mocked(tmux.listSessions).mockRejectedValueOnce(new Error("unavailable"));
    vi.mocked(tmux.getPaneCommand).mockRejectedValueOnce(new Error("final pane read failed"));
    const rec = new SeatIdentityReconciler({ db, tmux });
    const store = new SeatIdentityStore(db);
    try {
      await rec.reconcileAll();
      expect(store.getForNode("n1")?.verdict).toBe("tmux_unavailable");
      await rec.reconcileAll();
      expect(store.getForNode("n1")?.verdict).toBe("tmux_unavailable");
      await rec.reconcileAll();
      expect(store.getForNode("n1")?.verdict).toBe("verified");
    } finally { rec.stop(); db.close(); }
  });
});

describe("definitive Core exit ends exact run authority", () => {
  it.each([true, false])("preserves the grant when an older absence loses to a newer verdict, empty census=%s", async emptyCensus => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", runtime: "pi", pane: "%1" });
      const generation = new SessionRegistry(db).mintOccupantTenure("n1", "initial").generationUuid;
      const grants = new ActivityGrantStore(db);
      const grant = grants.issue({ nodeId: "n1", generation, issuedBy: "launch", run: { runId: "current", sessionId: "sess-n1",
        binding: { runtime: "pi", runner: 0, pane: "%1", panePid: 101 } } });
      grants.activate(grant.grantId);
      const store = new SeatIdentityStore(db);
      store.upsert({ nodeId: "n1", sessionName: "s1@rig", verdict: "verified", evidenceSource: "pane_process", reason: null,
        observedAt: new Date(NOW().getTime() + 1000).toISOString(),
        evidence: { registeredPane: "%1", observedPid: 101, observedCommand: "node", matchedLayer: 1 },
      });
      const tmux = {
        ...makeTmux({ sessions: emptyCensus ? [] : ["different@rig"] }),
        probeSession: async () => ({ state: "absent" as const }),
      };
      await new SeatIdentityReconciler({ db, tmux, now: NOW,
        readProcessTableCensus: async () => ({ rows: [], permissionHiddenPids: [] }) }).reconcileAll();
      expect(store.getForNode("n1")?.verdict).toBe("verified");
      expect(grants.get(grant.grantId)?.revokedAt).toBeNull();
    } finally { db.close(); }
  });

  it.each(["present", "unreadable"] as const)("does not revoke on unreadable pane PID when session census is %s, then recovers", async census => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", runtime: "pi", pane: "%1" });
      const generation = new SessionRegistry(db).mintOccupantTenure("n1", "initial").generationUuid;
      const grants = new ActivityGrantStore(db);
      const grant = grants.issue({ nodeId: "n1", generation, issuedBy: "launch", run: { runId: "current", sessionId: "sess-n1",
        binding: { runtime: "pi", runner: 0, pane: "%1", panePid: 101 } } });
      grants.activate(grant.grantId);
      const state = { sessions: ["s1@rig"], panePid: { "%1": null as number | null }, paneCommand: { "%1": "node" } };
      const tmux = { ...makeTmux(state), listPanes: async () => {
        if (census === "unreadable") throw new Error("transport unavailable");
        return [{ id: "%1" }] as never;
      } };
      const rec = new SeatIdentityReconciler({ db, tmux, now: NOW });
      await rec.reconcileAll();
      expect(new SeatIdentityStore(db).getForNode("n1")?.verdict).toBe("tmux_unavailable");
      expect(grants.get(grant.grantId)?.revokedAt).toBeNull();
      state.panePid["%1"] = 101;
      await rec.reconcileAll();
      expect(grants.standing(grant.grantId)).toBe("current");
    } finally { db.close(); }
  });

  it.each((["pi", "omp"] as const).flatMap(runtime => (["no reader", "unreadable", "missing", "stale", "pending", "ready", "exited"] as const).map(launch => ({ runtime, launch }))))("requires current $runtime launch evidence before shell exit revocation: $launch", async ({ runtime, launch }) => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", runtime, pane: "%1" });
      const generation = new SessionRegistry(db).mintOccupantTenure("n1", "initial").generationUuid;
      const grants = new ActivityGrantStore(db);
      const grant = grants.issue({ nodeId: "n1", generation, issuedBy: "launch", run: { runId: "current", sessionId: "sess-n1",
        binding: { runtime, runner: 0, pane: "%1", panePid: 101 } } });
      grants.activate(grant.grantId);
      const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 101 }, paneCommand: { "%1": "sh" } });
      const readPiRunnerState = (sessionName: string, selectedRuntime?: "pi" | "omp") => {
        expect([sessionName, selectedRuntime]).toEqual(["s1@rig", runtime]);
        if (launch === "unreadable") throw new Error("sidecar unavailable");
        return launch === "missing" ? null : {
          launchId: launch === "stale" ? "predecessor" : "current", ready: launch === "ready" || launch === "stale",
          updatedAt: NOW().toISOString(), ...(launch === "exited" ? { exited: { code: 1, at: NOW().toISOString() } } : {}),
        };
      };
      await new SeatIdentityReconciler({ db, tmux, now: NOW, ...(launch === "no reader" ? {} : { readPiRunnerState }) }).reconcileAll();
      grants.reconcileBinding("n1");
      expect(grants.standing(grant.grantId)).toBe(launch === "ready" || launch === "exited" ? "revoked" : "current");
      // Readiness limits irreversible authority cleanup; it does not turn the shell into a live agent verdict.
      expect(new SeatIdentityStore(db).getForNode("n1")?.verdict).toBe("mismatch");
    } finally { db.close(); }
  });

  it.each((["pi", "omp"] as const).flatMap(runtime => [false, true].map(lateReady => ({ runtime, lateReady }))))("preserves a starting $runtime grant through bootstrap and revokes it only on a later established shell exit, late ready=$lateReady", async ({ runtime, lateReady }) => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", runtime, pane: "%1" });
      const generation = new SessionRegistry(db).mintOccupantTenure("n1", "initial").generationUuid;
      const grants = new ActivityGrantStore(db);
      const grant = grants.issue({ nodeId: "n1", generation, issuedBy: "launch", run: { runId: "current", sessionId: "sess-n1",
        binding: { runtime, runner: 0, pane: "%1", panePid: 101 } } });
      grants.activate(grant.grantId);
      const state = { sessions: ["s1@rig"], panePid: { "%1": 101 }, paneCommand: { "%1": "sh" } };
      let ready = false;
      const tmux = makeTmux(state);
      if (lateReady) vi.mocked(tmux.listSessions).mockImplementationOnce(async () => {
        ready = true; return [{ name: "s1@rig" }] as never;
      });
      const rec = new SeatIdentityReconciler({ db, tmux, now: NOW,
        readPiRunnerState: () => ({ launchId: "current", ready, updatedAt: NOW().toISOString() }) });
      await rec.reconcileAll();
      grants.reconcileBinding("n1");
      expect(grants.standing(grant.grantId)).toBe("current");
      ready = true; state.paneCommand["%1"] = "node";
      await rec.reconcileAll();
      grants.reconcileBinding("n1");
      expect(grants.standing(grant.grantId)).toBe("current");
      state.paneCommand["%1"] = "sh";
      await rec.reconcileAll();
      grants.reconcileBinding("n1");
      expect(grants.standing(grant.grantId)).toBe("revoked");
    } finally { db.close(); }
  });

  it.each([true, false])("preserves authority on transient or unconfirmed observations, transient=%s", async transient => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", runtime: "synth", pane: "%1" });
      db.prepare("UPDATE sessions SET agent_app = 'synth', agent_runner = 1 WHERE node_id = 'n1'").run();
      const generation = new SessionRegistry(db).mintOccupantTenure("n1", "initial").generationUuid;
      const grants = new ActivityGrantStore(db);
      const grant = grants.issue({ nodeId: "n1", generation, issuedBy: "launch", run: { runId: "current", sessionId: "sess-n1",
        binding: { runtime: "synth", runner: 1, pane: "%1", panePid: 101 } } });
      expect(grants.activate(grant.grantId)).toBe(true);
      const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 101 }, paneCommand: { "%1": "node" }, throwListSessions: transient });
      await new SeatIdentityReconciler({ db, tmux, now: NOW }).reconcileAll();
      expect(grants.get(grant.grantId)?.revokedAt).toBeNull();
      expect(new SeatIdentityStore(db).getForNode("n1")?.verdict).toBe(transient ? "tmux_unavailable" : "unconfirmed");
    } finally { db.close(); }
  });

  it.each((["pi", "omp"] as const).flatMap(runtime => [false, true].map(replace => ({ runtime, replace }))))("revokes sampled $runtime without touching a replacement during the await, replacement=$replace", async ({ runtime, replace }) => {
    const db = createFullTestDb();
    try {
      seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", runtime, pane: "%1" });
      const generation = new SessionRegistry(db).mintOccupantTenure("n1", "initial").generationUuid;
      const grants = new ActivityGrantStore(db);
      const issue = (runId: string) => grants.issue({ nodeId: "n1", generation, issuedBy: "launch", run: {
        runId, sessionId: "sess-n1", binding: { runtime, runner: 0, pane: "%1", panePid: 101 } } });
      const first = issue("first"); grants.activate(first.grantId);
      let successor: ReturnType<typeof issue> | undefined;
      const tmux = makeTmux({ sessions: ["another@rig"] });
      tmux.listSessions = vi.fn(async () => {
        if (replace) { successor = issue("successor"); grants.activate(successor.grantId); }
        return [{ name: "another@rig" }] as never;
      });
      await new SeatIdentityReconciler({ db, tmux, now: NOW }).reconcileAll();
      expect(grants.standing(first.grantId)).toBe("revoked");
      if (successor) expect(grants.standing(successor.grantId)).toBe("current");
    } finally { db.close(); }
  });
});


describe("launch-recorded community runner Core process evidence", () => {
  const databases: Database.Database[] = [];
  afterEach(() => { restoreProc(); for (const db of databases.splice(0)) db.close(); });

  function fixture(runner = 1, startup = "ready", command: string | null = "bash") {
    const db = createFullTestDb(); databases.push(db);
    seedSeat(db, { nodeId: "n1", sessionName: "s1@rig", runtime: "synth", pane: "%1" });
    db.prepare("DELETE FROM sessions WHERE node_id='n1'").run();
    const registry = new SessionRegistry(db);
    const session = registry.registerSession("n1", "s1@rig"); registry.updateStatus(session.id, "running");
    registry.recordCommunityHarnessSelection(session.id, "synth", runner === 2 ? "pi-rpc" : runner === 1);
    db.prepare("UPDATE sessions SET startup_status=? WHERE id=?").run(startup, session.id);
    const grants = new ActivityGrantStore(db);
    const grant = grants.issue({ nodeId: "n1", generation: registry.currentOccupantTenure("n1")!.generationUuid, issuedBy: "Core",
      run: { runId: "recorded-run", sessionId: session.id, binding: { runtime: "synth", runner, pane: "%1", panePid: 101 } } });
    if (runner) expect(grants.activate(grant.grantId)).toBe(true);
    const tmux = { ...makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 101 }, paneCommand: { "%1": command } }),
      listPanes: vi.fn(async () => [{ id: "%1" }] as never) };
    const root = { pid: 101, ppid: 1, pgid: 101, tpgid: 101, executableName: "bash", command: "bash -c PRIVATE_ARG_IS_NOT_IDENTITY", startedAt: "shell-start" };
    const listProcesses = vi.fn(async () => [root]);
    const rec = new SeatIdentityReconciler({ db, tmux, listProcesses });
    const verdict = () => new SeatIdentityStore(db).getForNode("n1");
    return { db, registry, session, grants, grant, tmux, root, listProcesses, rec, verdict };
  }

  it.each([1, 2])("detects a ready recorded runner's bare shell before native identity, kind=%s", async runner => {
    const f = fixture(runner);
    expect(f.db.prepare("SELECT resume_token FROM sessions WHERE id=?").get(f.session.id)).toEqual({ resume_token: null });
    await f.rec.reconcileAll();
    expect(f.verdict()).toMatchObject({ verdict: "mismatch", reason: "process_identity_mismatch", evidence: { observedPanePid: 101 } });
    expect(f.grants.standing(f.grant.grantId)).toBe("revoked");
    expect(f.listProcesses).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.verdict())).not.toContain("PRIVATE_ARG");
  });

  it.each(["child", "empty", "unreadable", "foreground-unknown", "changed-pane", "changed-command", "wrong-membership", "readiness-changed"])("keeps %s evidence unconfirmed and preserves exact run authority", async kind => {
    const f = fixture();
    if (kind === "child") f.listProcesses.mockResolvedValue([{ ...f.root, tpgid: 202 },
      { pid: 202, ppid: 101, pgid: 202, tpgid: 202, executableName: "node", command: "node PRIVATE_CHILD_ARGUMENT", startedAt: "child-start" }]);
    if (kind === "empty") f.listProcesses.mockResolvedValue([]);
    if (kind === "unreadable") f.listProcesses.mockRejectedValue(new Error("unreadable"));
    if (kind === "foreground-unknown") f.listProcesses.mockResolvedValue([{ ...f.root, tpgid: -1 }]);
    if (kind === "changed-pane") vi.mocked(f.tmux.getPanePid).mockResolvedValueOnce(101).mockResolvedValue(303);
    if (kind === "changed-command") vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce("bash").mockResolvedValue("node");
    if (kind === "wrong-membership") f.tmux.listPanes.mockResolvedValue([{ id: "%2" }] as never);
    if (kind === "readiness-changed") f.listProcesses.mockImplementation(async () => { f.db.prepare("UPDATE sessions SET startup_status='pending' WHERE id=?").run(f.session.id); return [f.root]; });
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
    expect(f.grants.get(f.grant.grantId)?.revokedAt).toBeNull();
    if (kind === "child") expect(f.verdict()?.evidence).toMatchObject({ observedPid: 202, observedPanePid: 101 });
    expect(JSON.stringify(f.verdict())).not.toContain("PRIVATE_CHILD");
  });

  it.each(["pending", "failed", "attention_required"])("cannot call a %s startup shell an exited runner", async startup => {
    const f = fixture(1, startup);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
    expect(f.grants.get(f.grant.grantId)?.revokedAt).toBeNull();
  });

  it("does not reinterpret plain presets or ambiguous commands as verified native identity", async () => {
    for (const [runner, command] of [[0, "bash"], [1, "node"], [1, null], [1, "python"]] as const) {
      const f = fixture(runner, "ready", command);
      await f.rec.reconcileAll();
      expect(f.verdict()?.verdict).toBe("unconfirmed");
      expect(f.listProcesses).not.toHaveBeenCalled();
    }
  });

  it("a credential-bound native reference plus a live Node process never verifies the native conversation", async () => {
    const f = fixture(1, "ready", "node");
    const reports = new AgentActivityStore({ db: f.db, eventBus: new EventBus(f.db) });
    expect(reports.recordRunnerObservation(f.grant, { runId: f.grant.runId, sequence: 1,
      occurredAt: new Date().toISOString(), observations: { session: { nativeRef: "claimed/conversation" } } }).ok).toBe(true);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("unconfirmed");
    expect(f.db.prepare("SELECT resume_token,resume_last_verified,resume_last_probe_status FROM sessions WHERE id=?").get(f.session.id))
      .toEqual({ resume_token: "claimed/conversation", resume_last_verified: null, resume_last_probe_status: null });
    expect(f.grants.standing(f.grant.grantId)).toBe("current");
  });

  it("retains observed pane continuity for explicit same-process adoption without verifying the conversation", async () => {
    const f = fixture(1, "ready", "node");
    await f.rec.reconcileAll();
    expect(f.verdict()).toMatchObject({ verdict: "unconfirmed", evidence: { observedPanePid: 101 } });
    const adopted = f.registry.registerClaimedSession("n1", "s1@rig", "adopt");
    expect(adopted.id).not.toBe(f.session.id);
    expect(f.grants.get(f.grant.grantId)?.sessionId).toBe(f.session.id);
    expect(f.grants.standing(f.grant.grantId)).toBe("current");
    expect(adopted.startupStatus).toBe("ready");
    vi.mocked(f.tmux.getPaneCommand).mockResolvedValue("bash");
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
    expect(f.grants.standing(f.grant.grantId)).toBe("revoked");
  });

  it("does not classify a pane whose Core binding changes during the census", async () => {
    const f = fixture();
    f.listProcesses.mockImplementation(async () => { f.registry.updateBinding("n1", { tmuxPane: "%2" }); return [f.root]; });
    await f.rec.reconcileAll();
    // The sweep drops the superseded selection instead of publishing even an unconfirmed verdict for it.
    expect(f.verdict()).toBeNull();
    expect(f.grants.get(f.grant.grantId)?.revokedAt).toBeNull();
  });

  it.runIf(process.platform === "linux")("uses the actual Core process census to retain a shell wrapper with a live child", async () => {
    const f = fixture();
    const childScript = 'process.stdout.write(String(process.pid)+"\\n"); setInterval(()=>{},1000)';
    const wrapper = spawn("/bin/sh", ["-c", `${shellQuote(process.execPath)} -e ${shellQuote(childScript)} & wait`],
      { env: { PATH: process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(wrapper, "exit");
    let childPid: number | undefined;
    try {
      const [ready] = await once(wrapper.stdout!, "data");
      childPid = Number(String(ready).trim());
      expect(Number.isSafeInteger(childPid)).toBe(true);
      expect(childPid).toBeGreaterThan(0);
      vi.mocked(f.tmux.getPanePid).mockResolvedValue(wrapper.pid!);
      const grant = f.grants.issue({ nodeId: "n1", generation: f.grant.generation, issuedBy: "Core fixture",
        run: { runId: "real-wrapper", sessionId: f.session.id, binding: { ...f.grant.binding!, panePid: wrapper.pid! } } });
      expect(f.grants.activate(grant.grantId)).toBe(true);
      await new SeatIdentityReconciler({ db: f.db, tmux: f.tmux }).reconcileAll();
      expect(f.verdict()).toMatchObject({ verdict: "unconfirmed", evidence: { observedPid: childPid, observedPanePid: wrapper.pid } });
      expect(f.grants.standing(grant.grantId)).toBe("current");
      // The same live child, but its stat is permission-hidden in the controlled /proc served to the real worker.
      const startedAt = "Sat Jan  1 12:00:00 2000";
      const root = writeFakeProc([
        { pid: wrapper.pid!, ppid: process.pid, pgid: wrapper.pid!, tpgid: wrapper.pid!, name: "sh", startedAt, command: "sh" },
        { pid: childPid, ppid: wrapper.pid!, pgid: wrapper.pid!, tpgid: wrapper.pid!, name: "node", startedAt, command: "node runner" },
      ]);
      fs.chmodSync(path.join(root, String(childPid), "stat"), 0);
      serveProcRoot(root);
      const census = await readPermissionHiddenProc(root, childPid);
      expect(census.permissionHiddenPids).toEqual([childPid]);
      process.kill(childPid, 0); // The process exists; its permission-hidden stat is not an exit.
      await new SeatIdentityReconciler({ db: f.db, tmux: f.tmux,
        ...(process.getuid?.() === 0 ? { readProcessTableCensus: async () => census } : {}) }).reconcileAll();
      expect(f.verdict()?.verdict).toBe("unconfirmed");
      expect(f.grants.standing(grant.grantId)).toBe("current");
    } finally {
      if (childPid) { try { process.kill(childPid, "SIGTERM"); } catch { /* already exited */ } }
      wrapper.kill("SIGTERM");
      await exited;
    }
  });

  it.each(["permission-hidden", "gone", "bare"])("uses the real reader for a %s child without inventing exit evidence", async kind => {
    const f = fixture();
    const startedAt = "Sat Jan  1 12:00:00 2000";
    const root = writeFakeProc([
      { pid: 101, ppid: 1, pgid: 101, tpgid: 101, name: "bash", startedAt, command: "bash" },
      ...(kind === "bare" ? [] : [{ pid: 102, ppid: 101, pgid: 101, tpgid: 101, name: "node", startedAt, command: "node runner" }]),
    ]);
    serveProcRoot(root);
    if (kind === "gone") fs.rmSync(path.join(root, "102", "stat"));
    if (kind === "permission-hidden") fs.chmodSync(path.join(root, "102", "stat"), 0);
    // The root-only child drops privilege so the actual worker sees EACCES, never a synthetic process list.
    const census = kind === "permission-hidden" ? await readPermissionHiddenProc(root, 102) : null;
    const rootReader = process.getuid?.() === 0 && census ? { readProcessTableCensus: async () => census } : {};
    await new SeatIdentityReconciler({ db: f.db, tmux: f.tmux, ...rootReader }).reconcileAll();
    expect(f.verdict()?.verdict).toBe(kind === "permission-hidden" ? "unconfirmed" : "mismatch");
    expect(f.grants.get(f.grant.grantId)?.revokedAt === null).toBe(kind === "permission-hidden");
  });

  it("a delayed shell completion revokes its sampled grant without revoking a replacement", async () => {
    const f = fixture();
    let replacement: ReturnType<ActivityGrantStore["issue"]> | undefined;
    f.listProcesses.mockImplementation(async () => {
      replacement = f.grants.issue({ nodeId: "n1", generation: f.grant.generation, issuedBy: "Core replacement",
        run: { runId: "replacement", sessionId: f.session.id, binding: f.grant.binding! } });
      expect(f.grants.activate(replacement.grantId)).toBe(true);
      return [f.root];
    });
    await f.rec.reconcileAll();
    expect(f.grants.standing(f.grant.grantId)).toBe("revoked");
    expect(replacement).toBeDefined();
    expect(f.grants.standing(replacement!.grantId)).toBe("current");
  });
});
