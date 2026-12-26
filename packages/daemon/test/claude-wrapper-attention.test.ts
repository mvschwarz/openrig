import { afterEach, describe, expect, it, vi } from "vitest";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatAttentionReconciler, rebindAndVerifyPaneIdentity } from "../src/domain/seat-attention-reconciler.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { verifyClaudePaneProcess, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { resolveIdentityVerifiedClaudeRecord } from "../src/domain/model-divergence/current-generation-record.js";

// Same foreground/OS/argv specimen as the #197 diagnosis. These are process
// observations, not a provider, a conversation, or evidence of input consumption.
const startedAt = "Fri Oct  2 20:00:00 2026";
const root = { pid: 100, ppid: 1, pgid: 100, tpgid: 100, command: "/bin/bash wrapper.sh", executableName: "bash", startedAt };
const child = { pid: 101, ppid: 100, pgid: 100, tpgid: 100, command: "/tmp/review/.local/share/claude/versions/2.1.1 --session-id review-token", executableName: "2.1.1", startedAt };
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture(token: string | null = null) {
  const db = createFullTestDb(); databases.push(db);
  const repo = new RigRepository(db), registry = new SessionRegistry(db), bus = new EventBus(db);
  const activity = new AgentActivityStore({ db, eventBus: bus }), store = new SeatIdentityStore(db);
  const rig = repo.createRig("review197"), name = "worker@review197", pane = "%197";
  const node = repo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
  const session = registry.registerSession(node.id, name);
  registry.updateStatus(session.id, "running");
  registry.updateStartupStatus(session.id, "attention_required");
  db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run(token, session.id);
  registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: pane });
  store.upsert({ nodeId: node.id, verdict: "mismatch", evidenceSource: "pane_process", reason: "process_identity_mismatch",
    evidence: { registeredPane: pane, observedPid: 100, observedCommand: "bash", matchedLayer: null }, sessionName: name, observedAt: new Date().toISOString() });
  const tmux = {
    listSessions: vi.fn(async () => [{ name }] as never),
    listPanes: vi.fn(async () => [{ id: pane }] as never),
    getPanePid: vi.fn(async (): Promise<number | null> => 100),
    getPaneCommand: vi.fn(async (): Promise<string | null> => "bash"),
  };
  const listProcesses = vi.fn(async (): Promise<NativeProcessRow[]> => [root, child]);
  const sendVerify = vi.fn(async () => { throw new Error("no input allowed"); });
  const deps = { db, sessionRegistry: registry, eventBus: bus, agentActivityStore: activity, tmux, listProcesses, sendVerify };
  const clear = new SeatAttentionReconciler(deps);
  const poll = new SeatIdentityReconciler({ db, tmux, listProcesses });
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("seatAttentionReconciler" as never, clear as never); c.set("terminalBearerToken" as never, "fixture" as never); await next(); });
  app.route("/api/sessions", sessionAdminRoutes);
  const post = async () => {
    const response = await app.request(`/api/sessions/${encodeURIComponent(name)}/clear-attention`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer fixture" }, body: "{}",
    });
    return { status: response.status, body: await response.json() };
  };
  const verify = (strict = false) => rebindAndVerifyPaneIdentity({ db, sessionRegistry: registry, tmux, nodeId: node.id,
    sessionName: name, runtime: "claude-code", expectedResumeToken: token, requireExactResumeLineage: strict, listProcesses });
  const startup = () => (db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(session.id) as { startup_status: string }).startup_status;
  return { db, registry, bus, rig, node, session, name, pane, tmux, listProcesses, sendVerify, clear, poll, store, post, verify, startup };
}

describe("Claude wrapper manual attention recovery", () => {
  // #1077 — launched with review-token, continued as rotated-token; the hook recorded how.
  it.each([["resume", "review-token", 200, "ready"], ["clear", null, 422, "attention_required"]] as const)(
    "clear-attention after a %s into a new id answers %s", async (_source, rotatedFrom, status, startup) => {
      const f = fixture("rotated-token");
      // Only the first hook after OpenRig's --resume launch, a resume, records what it replaced.
      f.db.prepare("UPDATE sessions SET resume_provenance = 'hook', resume_rotated_from = ?, resume_rotated_process = ?, resume_launch_process = ? WHERE id = ?")
        .run(rotatedFrom, rotatedFrom ? JSON.stringify({ pid: child.pid, startedAt }) : null,
          JSON.stringify({ token: "review-token", pid: child.pid, startedAt }), f.session.id);
      const result = await f.post();
      expect(result.status, JSON.stringify(result.body)).toBe(status);
      expect(f.startup()).toBe(startup);
      expect(f.sendVerify).not.toHaveBeenCalled();
      // An exact-resume check names a launch token itself and never borrows the rotation.
      expect((await f.verify(true)).ok).toBe(false);
    });

  it.each([
    ["relative settings file", ["--settings", '"review.json', "--session-id", "review-token"]],
    ["name before identity", ["--name", '"review-desk', "--session-id", "review-token"]],
  ] as const)("a leading literal quote in %s preserves the real identity", async (_name, args) => {
    const f = fixture("review-token");
    f.listProcesses.mockResolvedValue([root, { ...child,
      command: "/tmp/review/.local/share/claude/versions/2.1.1 " + args.join(" "),
    }]);
    // Explicit verification persists its verdict; exercise recovery first.
    const result = await f.post();
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(f.startup()).toBe("ready");
    expect((await f.verify(true)).ok).toBe(true);
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it("clear-attention names the conversation mismatch, not the sh label", async () => {
    // The running Claude keeps its launch conversation after the seat's recorded token moved on.
    const f = fixture("stored-token-0000");
    f.tmux.getPaneCommand.mockResolvedValue("sh");
    const result = await f.post();
    expect(result.status).toBe(422);
    const text = JSON.stringify(result.body);
    expect(text).toContain("does not match the seat's record");
    expect(text).not.toContain("review-t");
    expect(text).toContain("the seat records stored-t");
    expect(text).not.toContain("does not positively identify");
    expect(f.startup()).toBe("attention_required");
  });

  it("does not clear attention using identity text inside settings beside a literal quote", async () => {
    const f = fixture("review-token");
    f.listProcesses.mockResolvedValue([root, { ...child,
      command: ['/tmp/review/.local/share/claude/versions/2.1.1', '--settings',
        JSON.stringify({ env: { REVIEW_NOTE: 'text --session-id review-token --model trailing' } }),
        '--name', 'review"desk'].join(' '),
    }]);
    expect((await f.verify(true)).ok).toBe(false);
    expect((await f.post()).status).toBe(422);
    expect((await f.post()).status).toBe(422); // A stored unconfirmed verdict keeps the same startup proof gate.
    expect(f.startup()).toBe("attention_required");
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it.each(["/fixture/review's-settings.json", '/fixture/review"settings.json'])(
    "clear-attention preserves a literal quote in a settings filename: %s", async path => {
      const f = fixture("review-token");
      f.listProcesses.mockResolvedValue([root, { ...child,
        command: `${child.command} --settings ${path}`,
      }]);
      const result = await f.post();
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(f.startup()).toBe("ready");
      expect((await f.verify(true)).ok).toBe(true);
      expect(f.sendVerify).not.toHaveBeenCalled();
    },
  );

  it.each(["kernel", "team"])("periodic identity and clear-attention accept inline %s settings", async authority => {
    const settings = operationalLaunchArgs("claude-code", authority === "kernel"
      ? { kernelAuthority: true } : { teamPermissionDefault: true });
    const setup = () => {
      const f = fixture("review-token");
      f.listProcesses.mockResolvedValue([root, { ...child,
        command: ["/tmp/review/.local/share/claude/versions/2.1.1", "--permission-mode", "acceptEdits",
          ...settings, "--session-id", "review-token", "--name", f.name].join(" "),
      }]);
      return f;
    };
    const periodic = setup();
    await periodic.poll.reconcileAll();
    expect(periodic.store.getForNode(periodic.node.id)?.verdict).toBe("verified");
    // Periodic identity does not erase a separate startup attention marker.
    expect(periodic.startup()).toBe("attention_required");
    // Exercise clear-attention from its own still-active identity mismatch.
    const f = setup();
    const result = await f.post();
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.evidence.kind).toBe("pane_identity_reverified");
    expect(f.startup()).toBe("ready");
    await f.poll.reconcileAll();
    expect(f.store.getForNode(f.node.id)?.verdict).toBe("verified");
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it.each(["valid", "no token", "wrong token", "missing path", "background", "unrelated", "ambiguous", "PID reused", "unavailable"])("numeric Claude pane identity clear: %s", async mode => {
    const f = fixture(mode === "no token" ? null : "review-token");
    f.tmux.getPaneCommand.mockResolvedValue("2.1.289");
    const native = { ...child, executableName: "2.1.289", command: `claude --session-id ${mode === "wrong token" ? "other" : "review-token"}`,
      executablePath: mode === "missing path" ? undefined : "/fixture/.local/share/claude/versions/2.1.289" };
    f.listProcesses.mockImplementation(async () => {
      if (mode === "unavailable") throw new Error("process observation unavailable");
      return [root, { ...native,
        ...(mode === "background" ? { pgid: 200 } : {}),
        ...(mode === "unrelated" ? { ppid: 1 } : {}),
        ...(mode === "PID reused" && f.listProcesses.mock.calls.length === 2 ? { startedAt: "later" } : {}),
      }, ...(mode === "ambiguous" ? [{ ...native, pid: 102 }] : [])];
    });
    const result = await f.post();
    const valid = mode === "valid" || mode === "no token";
    expect(result.status).toBe(valid ? 200 : 422);
    expect(f.startup()).toBe(valid ? "ready" : "attention_required");
    const verdict = f.store.getForNode(f.node.id);
    if (mode === "unavailable") {
      expect(verdict).toMatchObject({ verdict: "tmux_unavailable", reason: "tmux_unavailable" });
      expect(result.body.detail).toContain("native process listing failed");
    } else {
      expect(verdict?.verdict).toBe(valid ? "verified" : mode === "wrong token" || mode === "PID reused" ? "mismatch" : "unconfirmed");
    }
    if (valid) {
      expect(result.body.evidence.kind).toBe("pane_identity_reverified");
      expect(f.listProcesses).toHaveBeenCalledTimes(2);
    }
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it.each([null, "review-token", "different-token"])("batched wrapper proof retains saved-token semantics (%s)", async token => {
    const f = fixture(token);
    const batch = vi.fn(async () => new Map([[f.pane, { pid: 100, command: "bash" }]]));
    Object.assign(f.tmux, { readAllPaneProcesses: batch });
    await f.poll.reconcileAll();
    expect(batch).toHaveBeenCalledTimes(3); // selection/first sample, second sample, final verdict
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPaneCommand).not.toHaveBeenCalled();
    expect(f.store.getForNode(f.node.id)?.verdict).toBe(token === "different-token" ? "mismatch" : "verified");
    expect(f.startup()).toBe("attention_required");
  });

  it.each(["pid", "command"])("uses the fresh final batch after native proof (%s changed)", async changed => {
    const f = fixture();
    const batch = vi.fn(async () => new Map([[f.pane, { pid: 100, command: "bash" as string | null }]]));
    batch.mockResolvedValueOnce(new Map([[f.pane, { pid: 100, command: "bash" }]]))
      .mockResolvedValueOnce(new Map([[f.pane, { pid: 100, command: "bash" }]]))
      .mockResolvedValue(new Map([[f.pane, { pid: changed === "pid" ? 999 : 100, command: changed === "command" ? null : "bash" }]]));
    Object.assign(f.tmux, { readAllPaneProcesses: batch });
    await f.poll.reconcileAll();
    expect(batch).toHaveBeenCalledTimes(3);
    expect(f.store.getForNode(f.node.id)?.verdict).not.toBe("verified");
    expect(f.startup()).toBe("attention_required");
  });

  it.each([null, "review-token"])("clears with positive occupancy then stays coherent on the next sweep (saved token: %s)", async token => {
    const f = fixture(token);
    const result = await f.post();
    expect(result.status).toBe(200);
    expect(result.body.evidence.kind).toBe("pane_identity_reverified");
    expect(f.startup()).toBe("ready");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    await f.poll.reconcileAll();
    expect(f.store.getForNode(f.node.id)?.verdict).toBe("verified");
    expect(f.listProcesses).toHaveBeenCalledTimes(4);
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it("periodic tokenless occupancy does not clear startup attention or invent a token", async () => {
    const f = fixture(); await f.poll.reconcileAll();
    expect(f.store.getForNode(f.node.id)?.verdict).toBe("verified");
    expect(f.startup()).toBe("attention_required");
    expect(f.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(f.session.id)).toEqual({ resume_token: null });
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it("never falls back from a wrong saved token to runtime-only proof", async () => {
    const f = fixture("different-token");
    expect((await f.post()).status).toBe(422);
    expect((await f.verify()).ok).toBe(false);
    await f.poll.reconcileAll();
    expect(f.store.getForNode(f.node.id)?.verdict).toBe("mismatch");
    expect(f.startup()).toBe("attention_required");
  });

  it.each([null, "different-token"])("strict restore cannot use runtime-only evidence (%s)", async token => {
    const f = fixture(token);
    expect((await f.verify(true)).ok).toBe(false);
    expect(await verifyClaudePaneProcess({ target: f.pane, tmux: f.tmux, listProcesses: f.listProcesses, expectedToken: token })).toBeNull();
    expect(f.startup()).toBe("attention_required");
  });

  it("retains the exact saved-token strict wrapper path", async () => {
    expect((await fixture("review-token").verify(true)).ok).toBe(true);
  });

  // #1091: strict restore rejects a shallower token only when a deeper verified Claude in the
  // same chain positively names another conversation; otherwise it keeps main's result.
  const real = (args: string) => ({ ...root, executableName: "claude", command: `claude ${args}` });
  const script = { ...root, executableName: "claude", command: "/bin/sh /shim/claude --resume review-token" };
  const kid = (pid: number, ppid: number, executableName: string, command: string) => ({ ...child, pid, ppid, executableName, command });
  it.each([
    ["the company-launcher model (opaque real Claude)", [real("--session-id review-token --name worker@review197"),
      kid(101, 100, "claude", "/shim/bin/claude --session-id review-token --name worker@review197"),
      kid(102, 101, "claude", "/shim/claude --settings /shim/settings.json --permission-mode auto")], true],
    ["a ripgrep helper whose argv mentions claude", [real("--resume review-token"), kid(101, 100, "rg", "rg -n claude src")], true],
    ["a claude mcp serve child", [real("--resume review-token"), kid(101, 100, "claude", "claude mcp serve")], true],
    ["a script launcher over a child on another conversation", [script, kid(101, 100, "claude", "claude --session-id different")], false],
    ["a child that names the token", [script, kid(101, 100, "claude", "claude --resume review-token")], true],
    ["a verified Claude that starts a child Claude on another conversation", [real("--resume review-token"), kid(101, 100, "claude", "claude --session-id different")], true],
    ["an intermediate opaque Claude whose own child is on another conversation",
      [script, kid(101, 100, "claude", "claude --settings /shim/settings.json"), kid(102, 101, "claude", "claude --session-id different")], true],
    ["a script and a helper on the token over a real Claude on another conversation",
      [script, kid(101, 100, "ugrep", "ugrep -n claude --session-id review-token file.ts"), kid(102, 100, "claude", "claude --session-id different")], false],
    ["a Node-run Claude on the token over a child Claude on another conversation",
      [{ ...root, executableName: "node", command: "node /usr/local/bin/claude --resume review-token" }, kid(101, 100, "claude", "claude --session-id different")], true],
  ] as const)("strict restore with %s", async (_name, rows, proved) => {
    const f = fixture("review-token");
    f.tmux.getPaneCommand.mockResolvedValue("claude");
    f.listProcesses.mockResolvedValue([...rows]);
    expect((await f.verify(true)).ok).toBe(proved);
  });

  // #1091 round 3: a pane-root Claude with an exact child keeps the pane root as its
  // observed pid, so the record resolver accepts the unchanged live pane, as on main.
  it("a pane-root Claude with an exact child stays resolvable", async () => {
    const id = "00000000-0000-4000-8000-000000001091";
    const f = fixture(id);
    f.tmux.getPaneCommand.mockResolvedValue("claude");
    const rows = [real(`--resume ${id} --name worker@review197`), kid(101, 100, "claude", `claude --session-id ${id}`)];
    f.listProcesses.mockResolvedValue(rows);
    expect((await f.verify(true)).ok).toBe(true);
    const identity = f.store.getForNode(f.node.id)!;
    expect(identity.evidence.observedPid).toBe(100);
    const selection = await resolveIdentityVerifiedClaudeRecord({
      sessionName: f.name, generation: "generation-current", occupantBootAt: "2000-01-01 00:00:00",
      binding: { tmuxSession: f.name, tmuxPane: f.pane }, identity,
      sidecar: { session_id: id, session_name: f.name, transcript_path: `/fixture/${id}.jsonl` },
    }, { getPanePid: async () => 100, listProcesses: async () => rows }, () => true);
    expect(selection).toMatchObject({ ok: true, id });
  });

  it("keeps full restore outcome reconciliation ahead of runtime occupancy", async () => {
    const f = fixture();
    f.bus.emit({ type: "restore.started", rigId: f.rig.id, snapshotId: "snapshot" } as never);
    f.bus.emit({ type: "restore.completed", rigId: f.rig.id, snapshotId: "snapshot", result: {
      snapshotId: "snapshot", preRestoreSnapshotId: "before", rigResult: "failed",
      nodes: [{ nodeId: f.node.id, logicalId: "worker", status: "failed" }], warnings: [],
    } } as never);
    const result = await f.post();
    expect(result.status).toBe(422);
    expect(result.body.detail).toContain("strict restore reconciler is unavailable");
    expect(f.listProcesses).not.toHaveBeenCalled();
    await f.poll.reconcileAll();
    expect(f.store.getForNode(f.node.id)?.verdict).toBe("verified");
    expect(f.startup()).toBe("attention_required");
    expect((await f.post()).status).toBe(422);
  });

  const invalid: [string, NativeProcessRow[]][] = [
    ["empty", []], ["bare shell", [root]], ["wrong runtime", [root, { ...child, command: "codex", executableName: "codex" }]],
    ["background", [root, { ...child, pgid: 200 }]], ["unrelated", [root, { ...child, ppid: 1 }]],
    ["duplicate candidates", [root, child, { ...child, pid: 102 }]], ["wrong OS executable", [root, { ...child, executableName: "python3" }]],
    ["missing start", [root, { ...child, startedAt: undefined }]], ["missing foreground", [{ ...root, tpgid: undefined }, child]],
  ];
  it.each(invalid)("does not clear or periodically verify %s", async (_name, rows) => {
    const f = fixture(); f.listProcesses.mockResolvedValue(rows);
    expect((await f.verify()).ok).toBe(false);
    await f.poll.reconcileAll();
    expect(f.store.getForNode(f.node.id)?.verdict).not.toBe("verified");
    expect(f.startup()).toBe("attention_required");
  });

  it("rejects process PID reuse between the two observations", async () => {
    const f = fixture(); f.listProcesses.mockResolvedValueOnce([root, child]).mockResolvedValue([root, { ...child, startedAt: "later" }]);
    expect((await f.verify()).ok).toBe(false);
  });
  it("keeps unavailable process evidence non-positive", async () => {
    const f = fixture(); f.listProcesses.mockRejectedValue(new Error("ps unavailable"));
    expect((await f.verify()).ok).toBe(false);
    await f.poll.reconcileAll(); expect(f.store.getForNode(f.node.id)?.verdict).not.toBe("verified");
  });
  it.each(["pane", "pid", "extra pane", "unavailable"])("rejects a final %s change after process proof", async mode => {
    const f = fixture();
    f.listProcesses.mockImplementation(async () => {
      if (f.listProcesses.mock.calls.length === 2) {
        if (mode === "pane") f.tmux.listPanes.mockResolvedValue([{ id: "%replacement" }] as never);
        if (mode === "pid") f.tmux.getPanePid.mockResolvedValue(999);
        if (mode === "extra pane") f.tmux.listPanes.mockResolvedValue([{ id: f.pane }, { id: "%extra" }] as never);
        if (mode === "unavailable") f.tmux.listPanes.mockRejectedValue(new Error("tmux unavailable"));
      }
      return [root, child];
    });
    expect((await f.verify()).ok).toBe(false);
  });

  it.each(["pane", "pid", "extra pane", "unavailable", "null command"])("periodic runtime proof also rejects a final %s change", async mode => {
    const f = fixture();
    f.listProcesses.mockImplementation(async () => {
      if (f.listProcesses.mock.calls.length === 2) {
        if (mode === "pane") f.tmux.listPanes.mockResolvedValue([{ id: "%replacement" }] as never);
        if (mode === "pid") f.tmux.getPanePid.mockResolvedValue(999);
        if (mode === "extra pane") f.tmux.listPanes.mockResolvedValue([{ id: f.pane }, { id: "%extra" }] as never);
        if (mode === "unavailable") f.tmux.listPanes.mockRejectedValue(new Error("tmux unavailable"));
        if (mode === "null command") f.tmux.getPaneCommand.mockResolvedValue(null);
      }
      return [root, child];
    });
    await f.poll.reconcileAll();
    expect(f.store.getForNode(f.node.id)?.verdict).not.toBe("verified");
    expect(f.startup()).toBe("attention_required");
  });
});

// A Windows npm Claude runs as Node with the package's cli.js, so its pane reads `node`. A launch that selected that Node and
// script is checked by the native observer, as a wrapper is: only Node running that script, with the seat's conversation,
// proves the seat. Node alone, another script, or an unreadable process table doesn't.
describe("a Node-run Claude's pane identity", () => {
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const cli = "C:\\Users\\person\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
  const pane = { pid: 100, ppid: 1, platform: "win32" as const, executableName: "pwsh.exe", executablePath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    command: "pwsh.exe", startedAt: "2026-01-01T00:00:00.000Z" };
  const claude = (script: string): NativeProcessRow => ({ pid: 101, ppid: 100, platform: "win32", executableName: "node.exe", executablePath: node,
    command: `"${node}" "${script}" --permission-mode acceptEdits --session-id win-token --name worker@review197`, startedAt: "2026-01-01T00:00:01.000Z" });
  const check = (f: ReturnType<typeof fixture>, launchedExecutable?: { path: string; isScript: boolean; script?: string },
    extra: { consoleProcesses?: () => Promise<number[] | null>; expectedResumeToken?: string | null; requireExactResumeLineage?: boolean } = {}, isNativeWindows = true) =>
    rebindAndVerifyPaneIdentity({ db: f.db, sessionRegistry: f.registry, tmux: { ...f.tmux, isNativeWindows }, nodeId: f.node.id, sessionName: f.name,
      runtime: "claude-code", expectedResumeToken: "win-token", listProcesses: f.listProcesses, ...extra, ...(launchedExecutable ? { launchedExecutable } : {}) });
  const selected = { path: node, isScript: false, script: cli };
  const withPane = (rows: () => Promise<NativeProcessRow[]>) => {
    const f = fixture("win-token");
    f.tmux.getPaneCommand.mockResolvedValue("node");
    f.listProcesses.mockImplementation(rows);
    return f;
  };

  it("is verified when Node runs the launch's selected script", async () => {
    const result = await check(withPane(async () => [pane, claude(cli)]), selected);
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
  it("isn't verified when Node runs another script", async () => {
    const result = await check(withPane(async () => [pane, claude("C:\\work\\tools\\helper.js")]), selected, { consoleProcesses: async () => [100, 101] });
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
  });
  // Red when the failed listing is written before the record is compared: it would replace the newer conversation's verdict.
  it("writes nothing when the process table can't be read and the conversation changes meanwhile", async () => {
    const f = withPane(async () => [pane, claude(cli)]);
    f.listProcesses.mockImplementation(async () => {
      f.registry.updateResumeToken(f.session.id, "claude_id", "new-token", "operator");
      throw new Error("process table unavailable");
    });
    const before = f.store.getForNode(f.node.id);
    expect(await check(f, selected)).toMatchObject({ ok: false, reason: "identity_unverified", detail: expect.stringContaining("recorded conversation changed") });
    expect(f.store.getForNode(f.node.id)).toEqual(before);
  });
  it("isn't verified by Node alone, with no Node and script selected for the launch", async () => {
    const result = await check(withPane(async () => [pane, claude(cli)]), { path: node, isScript: false }, { consoleProcesses: async () => [100, 101] });
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
  });
  it("reads as unavailable, not verified, when the process table can't be read", async () => {
    const result = await check(withPane(async () => { throw new Error("process table unavailable"); }), selected);
    expect(result).toMatchObject({ ok: false, reason: "tmux_unavailable" });
  });

  // psmux can name a Node child of a native claude.exe.
  const claudeExe = "C:\\Users\\person\\.local\\bin\\claude.exe";
  const nativeClaude = (token: string): NativeProcessRow => ({ pid: 101, ppid: 100, platform: "win32", executableName: "claude.exe",
    executablePath: claudeExe, command: `"${claudeExe}" --permission-mode auto --session-id ${token} --name worker@review197`,
    startedAt: "2026-01-01T00:00:01.000Z" });
  const nodeChild: NativeProcessRow = { pid: 102, ppid: 101, platform: "win32", executableName: "node.exe", executablePath: node,
    command: `"${node}" "C:\\Users\\person\\.claude\\plugins\\lsp\\launch.mjs"`, startedAt: "2026-01-01T00:00:02.000Z" };
  const frozenExe = { path: claudeExe, isScript: false };
  it("is verified when the pane reads node over the launch's native claude.exe", async () => {
    const result = await check(withPane(async () => [pane, nativeClaude("win-token"), nodeChild]), frozenExe, { consoleProcesses: async () => [100, 101, 102] });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
  // Red when startup takes the node label as the resume check does, without reading the pane's console.
  it("isn't verified by a node label when the launch's claude.exe is on another console", async () => {
    const result = await check(withPane(async () => [pane, nativeClaude("win-token"), nodeChild]), frozenExe, { consoleProcesses: async () => [100, 102] });
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified", detail: expect.stringContaining("could not be verified on the pane's console") });
  });
  // Shells and tools psmux 3.4.0 reported during launch.
  const onConsole = (members: number[] | null) => ({ consoleProcesses: async () => members });
  const labelled = (label: string, rows: NativeProcessRow[]) => {
    const f = withPane(async () => rows);
    f.tmux.getPaneCommand.mockResolvedValue(label);
    return f;
  };
  it.each(["powershell", "cmd", "bash", "git", "reg", "termsig"])("is verified when the pane reads %s over the launch's claude.exe on its console", async (label) => {
    const result = await check(labelled(label, [pane, nativeClaude("win-token")]), frozenExe, onConsole([100, 101]));
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
  // Red when an exact-resume check accepts bash: a restore check then takes a shell's own ❯ prompt for Claude's.
  it.each([["bash", false], ["claude", true]] as const)("an exact-resume check of a pane that then reads %s answers as before (%s)", async (label, ok) => {
    const resumed = { ...nativeClaude("win-token"), command: `"${claudeExe}" --resume win-token` };
    const f = labelled(label, [pane, resumed]);
    f.tmux.getPaneCommand.mockResolvedValueOnce("bash");
    const result = await check(f, undefined, { ...onConsole([100, 101]), requireExactResumeLineage: true });
    expect(result.ok, JSON.stringify(result)).toBe(ok);
  });
  // A fresh seat's second check (seat-lifecycle-service) checks the seat without the launch's executable.
  it("is verified by a child's name without the launch's executable", async () => {
    const result = await check(labelled("git", [pane, nativeClaude("win-token")]), undefined, onConsole([100, 101]));
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
  it.each([["left the pane's console", [100]], ["can't be read on it", null]])("isn't verified by a child's name when the launch's claude.exe %s", async (_what, members) => {
    const result = await check(labelled("powershell", [pane, nativeClaude("win-token")]), frozenExe, onConsole(members));
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
  });
  it.each(["powershell", "git"])("isn't verified by %s once the launch's claude.exe is gone", async (label) => {
    const result = await check(labelled(label, [pane]), frozenExe, onConsole([100]));
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
  });
  it.each([["git", false], ["bash", true]] as const)("when the seat records no conversation, %s is verified as in 0.8.0 (%s)", async (label, ok) => {
    const result = await check(labelled(label, [pane, nativeClaude("win-token")]), frozenExe, { ...onConsole([100, 101]), expectedResumeToken: null });
    expect(result.ok, JSON.stringify(result)).toBe(ok);
  });
  it("isn't verified by a child's name on macOS or Linux, where the pane names its foreground", async () => {
    const path = "/home/person/.local/bin/claude";
    const shell = { pid: 100, ppid: 1, pgid: 100, tpgid: 101, command: "/bin/bash", executableName: "bash", startedAt };
    const git = { pid: 101, ppid: 100, pgid: 101, tpgid: 101, command: "git log", executableName: "git", startedAt };
    const piped = { pid: 102, ppid: 101, pgid: 101, tpgid: 101, command: `${path} --session-id win-token`, executableName: "claude", startedAt };
    const result = await check(labelled("git", [shell, git, piped]), { path, isScript: false }, {}, false);
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
  });
  it("explains a refusal from the same console reading", async () => {
    const consoleProcesses = vi.fn(async () => [100]);
    const result = await check(labelled("powershell", [pane, nativeClaude("win-token")]), frozenExe, { consoleProcesses });
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
    expect(consoleProcesses).toHaveBeenCalledTimes(2); // the check's one reading, and the explanation's
  });
  it("explains a matching Claude missing from the pane's console", async () => {
    const result = await check(labelled("git", [pane, nativeClaude("win-token")]), frozenExe, onConsole([100]));
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining("pane's console") });
  });
  it("uses the supplied console reader to explain an idle Windows shell", async () => {
    const consoleProcesses = vi.fn(async () => [100]);
    const result = await check(labelled("powershell", [pane]), frozenExe, { consoleProcesses });
    expect(consoleProcesses).toHaveBeenCalledWith(pane.pid);
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining("idle shell") });
  });
  it.each([
    ["agy", "git", "git"],
    ["git", "codex", "codex"],
    ["git", "AGY.exe", "git"],
    ["git", "git", "codex-code-mode-host"],
    ["git", null, "git"],
    ["git", "git", "  "],
  ])("rejects unsafe pane labels (%s, %s, %s)", async (initial, first, second) => {
    const f = labelled("git", [pane, nativeClaude("win-token")]);
    f.tmux.getPaneCommand.mockResolvedValueOnce(initial).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    expect(await check(f, frozenExe, onConsole([100, 101]))).toMatchObject({ ok: false, reason: "identity_unverified" });
  });
  it("doesn't trust claude-helper without Claude", async () => {
    const result = await check(labelled("claude-helper", [pane]), frozenExe, onConsole([100]));
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
  });
  it.each(["token", "rotation"])("drops the proof if the %s changes during the last console read", async change => {
    const launched = nativeClaude(change === "token" ? "win-token" : "old-token");
    const f = labelled("git", [pane, launched]);
    if (change === "rotation") {
      const process = { pid: launched.pid, startedAt: launched.startedAt };
      f.db.prepare("UPDATE sessions SET resume_provenance = 'hook', resume_rotated_from = 'old-token', resume_rotated_process = ?, resume_launch_process = ? WHERE id = ?")
        .run(JSON.stringify(process), JSON.stringify({ ...process, token: "old-token" }), f.session.id);
    }
    f.registry.updateBinding(f.node.id, { tmuxPane: "%99" });
    const before = f.store.getForNode(f.node.id);
    let reads = 0;
    const result = await check(f, frozenExe, { consoleProcesses: async () => {
      if (++reads === 2) f.registry.updateResumeToken(f.session.id, "claude_id", change === "token" ? "new-token" : "win-token", "operator");
      return [100, 101];
    } });
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
    expect(f.store.getForNode(f.node.id)).toEqual(before);
    expect(f.registry.getBindingForNode(f.node.id)?.tmuxPane).toBe("%99");
  });
  // Reads 2 and 3 are the two process checks', read 4 the recheck's. Red when a failed recheck leaves an earlier verdict
  // standing, or stores one (tmux_unavailable) under which the operator's word alone clears the seat's startup attention.
  it.each([["node", 2], ["git", 2], ["git", 4]] as const)("rejects %s if PID read %i fails, and keeps its identity attention", async (label, failedRead) => {
    const f = labelled(label, [pane, nativeClaude("win-token")]);
    f.store.upsert({ nodeId: f.node.id, verdict: "verified", evidenceSource: "pane_process", reason: null, sessionName: f.name,
      evidence: { registeredPane: f.pane, observedPid: 101, observedCommand: label, matchedLayer: 1 }, observedAt: new Date().toISOString() });
    let reads = 0;
    f.tmux.getPanePid.mockImplementation(async () => ++reads === failedRead ? null : pane.pid);
    expect(await check(f, frozenExe, onConsole([100, 101]))).toMatchObject({ ok: false, reason: "identity_unverified" });
    expect(f.store.getForNode(f.node.id)).toMatchObject({ verdict: "unconfirmed", reason: "process_identity_ambiguous" });
    expect(await f.clear.clearAttention(f.name, { reason: "it looks fine" })).toMatchObject({ ok: false, code: "not_demonstrably_responsive",
      detail: expect.stringContaining("Uncleared attention class pane_identity") });
    expect(f.startup()).toBe("attention_required");
  });
  // Red when a failed read writes over a verdict that already blocks: on a ready seat `unconfirmed` holds no attention, so
  // the operator's word alone would then clear the mismatch.
  it.each([["node", 2], ["git", 4]] as const)("keeps a ready seat's mismatch if %s's PID read %i fails", async (label, failedRead) => {
    const f = labelled(label, [pane, nativeClaude("win-token")]);
    f.registry.updateStartupStatus(f.session.id, "ready");
    f.store.upsert({ nodeId: f.node.id, verdict: "mismatch", evidenceSource: "pane_process", reason: "process_identity_mismatch", sessionName: f.name,
      evidence: { registeredPane: f.pane, observedPid: 101, observedCommand: label, matchedLayer: null }, observedAt: new Date().toISOString() });
    const before = f.store.getForNode(f.node.id);
    let reads = 0;
    f.tmux.getPanePid.mockImplementation(async () => ++reads === failedRead ? null : pane.pid);
    expect(await check(f, frozenExe, onConsole([100, 101]))).toMatchObject({ ok: false, reason: "identity_unverified" });
    expect(f.store.getForNode(f.node.id)).toEqual(before);
    expect(await f.clear.clearAttention(f.name, { reason: "it looks fine" })).toMatchObject({ ok: false, code: "not_demonstrably_responsive",
      detail: expect.stringContaining("Uncleared attention class pane_identity") });
  });
  // Red when a mismatch recorded for another pane or session is kept: it holds nothing for this pane, so the startup
  // attention would then clear on the operator's word.
  it.each([["pane", "%9", undefined], ["session", undefined, "old@rig"]] as const)("replaces another %s's mismatch if a PID read fails", async (_case, otherPane, otherSession) => {
    const f = labelled("git", [pane, nativeClaude("win-token")]);
    f.store.upsert({ nodeId: f.node.id, verdict: "mismatch", evidenceSource: "pane_process", reason: "process_identity_mismatch", sessionName: otherSession ?? f.name,
      evidence: { registeredPane: otherPane ?? f.pane, observedPid: 101, observedCommand: "git", matchedLayer: null }, observedAt: new Date().toISOString() });
    let reads = 0;
    f.tmux.getPanePid.mockImplementation(async () => ++reads === 4 ? null : pane.pid);
    expect(await check(f, frozenExe, onConsole([100, 101]))).toMatchObject({ ok: false, reason: "identity_unverified" });
    expect(f.store.getForNode(f.node.id)).toMatchObject({ verdict: "unconfirmed", reason: "process_identity_ambiguous", sessionName: f.name,
      evidence: { registeredPane: f.pane } });
    expect(await f.clear.clearAttention(f.name, { reason: "it looks fine" })).toMatchObject({ ok: false, code: "not_demonstrably_responsive",
      detail: expect.stringContaining("Uncleared attention class pane_identity") });
  });
  // Red when a check that found no proof publishes over a verdict that already blocks, or moves the binding: on a ready seat
  // `unconfirmed` holds no attention, so the operator's word alone would then clear the mismatch.
  it.each([["console can't be read", "identity_unverified"], ["process listing fails", "tmux_unavailable"]])("keeps a ready seat's mismatch and binding when the %s", async (what, reason) => {
    const f = labelled("git", [pane, nativeClaude("win-token")]);
    if (what === "process listing fails") f.listProcesses.mockRejectedValue(new Error("process table unavailable"));
    f.registry.updateStartupStatus(f.session.id, "ready");
    f.registry.updateBinding(f.node.id, { tmuxPane: "%99" });
    f.store.upsert({ nodeId: f.node.id, verdict: "mismatch", evidenceSource: "pane_process", reason: "process_identity_mismatch", sessionName: f.name,
      evidence: { registeredPane: "%99", observedPid: 101, observedCommand: "git", matchedLayer: null }, observedAt: new Date().toISOString() });
    const before = f.store.getForNode(f.node.id);
    expect(await check(f, frozenExe, onConsole(what === "console can't be read" ? null : [100, 101]))).toMatchObject({ ok: false, reason });
    expect(f.store.getForNode(f.node.id)).toEqual(before);
    expect(f.registry.getBindingForNode(f.node.id)?.tmuxPane).toBe("%99");
    expect(await f.clear.clearAttention(f.name, { reason: "it looks fine" })).toMatchObject({ ok: false, code: "not_demonstrably_responsive",
      detail: expect.stringContaining("Uncleared attention class pane_identity") });
  });
  // A failed listing is unknown, as on main: no later successful check is needed to clear the startup attention.
  // Red when it stores `unconfirmed` (process_identity_ambiguous), which keeps that attention until a check passes.
  it.each(["git", "bash", "node"])("reads as unavailable when the process listing fails under %s, and --reason clears startup", async (label) => {
    const f = labelled(label, [pane, nativeClaude("win-token")]);
    f.store.upsert({ nodeId: f.node.id, verdict: "verified", evidenceSource: "pane_process", reason: null, sessionName: f.name,
      evidence: { registeredPane: f.pane, observedPid: 101, observedCommand: label, matchedLayer: 1 }, observedAt: new Date().toISOString() });
    f.listProcesses.mockRejectedValue(new Error("process table unavailable"));
    expect(await check(f, frozenExe, onConsole([100, 101]))).toMatchObject({ ok: false, reason: "tmux_unavailable",
      detail: expect.stringContaining("native process listing failed") });
    expect(f.store.getForNode(f.node.id)).toMatchObject({ verdict: "tmux_unavailable", reason: "tmux_unavailable" });
    expect(await f.clear.clearAttention(f.name, { reason: "it looks fine" })).toMatchObject({ ok: true, code: "cleared", clearedBy: "operator_attestation" });
    expect(f.startup()).toBe("ready");
  });
  // Red when the failed recheck is written before the record is compared: it would replace the newer conversation's verdict.
  it("drops a failed recheck unwritten if the token changes during the last console read", async () => {
    const f = labelled("git", [pane, nativeClaude("win-token")]);
    const before = f.store.getForNode(f.node.id);
    let pids = 0, reads = 0;
    f.tmux.getPanePid.mockImplementation(async () => ++pids === 4 ? null : pane.pid);
    const result = await check(f, frozenExe, { consoleProcesses: async () => {
      if (++reads === 2) f.registry.updateResumeToken(f.session.id, "claude_id", "new-token", "operator");
      return [100, 101];
    } });
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified", detail: expect.stringContaining("recorded conversation changed") });
    expect(f.store.getForNode(f.node.id)).toEqual(before);
  });
  it("drops the proof if the pane is replaced during the console read", async () => {
    const f = labelled("git", [pane, nativeClaude("win-token")]);
    const before = f.store.getForNode(f.node.id);
    const consoleProcesses = vi.fn(async () => [100, 101]).mockImplementationOnce(async () => {
      f.tmux.listPanes.mockResolvedValue([{ id: "%2" }] as never);
      f.registry.updateBinding(f.node.id, { tmuxPane: "%2" });
      return [100, 101];
    });
    const result = await check(f, frozenExe, { consoleProcesses });
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
    expect(f.registry.getBindingForNode(f.node.id)?.tmuxPane).toBe("%2");
    expect(f.store.getForNode(f.node.id)).toEqual(before);
  });
  it("isn't verified by a node label when the launch's claude.exe isn't in the pane", async () => {
    const result = await check(withPane(async () => [pane, { ...nodeChild, ppid: 100 }]), frozenExe, onConsole([100, 102]));
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
  });
  it("isn't verified by a node label when the launch's claude.exe is on another conversation", async () => {
    const result = await check(withPane(async () => [pane, nativeClaude("other-token"), nodeChild]), frozenExe, onConsole([100, 101, 102]));
    expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
  });
});
