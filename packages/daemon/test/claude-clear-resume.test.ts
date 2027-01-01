import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { deriveResumeToken } from "../src/domain/resume-token-capture.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const oldId = "11111111-1111-4111-8111-111111111111";
const newId = "22222222-2222-4222-8222-222222222222";
const startedAt = "2020-01-01T01:00:00Z";

describe("Claude current conversation at shutdown", () => {
  let db: ReturnType<typeof createDb>;
  let root: string;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SnapshotRepository;
  let capture: SnapshotCapture;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-clear-resume-"));
    db = createAllMigrationsTestDb();
    rigRepo = new RigRepository(db);
    registry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    snapshotRepo = new SnapshotRepository(db);
    capture = new SnapshotCapture({ db, rigRepo, sessionRegistry: registry, eventBus, snapshotRepo, checkpointStore: new CheckpointStore(db) });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function fixture(provenance: "scrape" | "operator" | "hook" = "scrape", configDir = path.join(root, ".claude"),
    opts: { daemonConfigDir?: string; memberEnv?: Record<string, string>; emptyToken?: boolean; nativeTitle?: string | null } = {}) {
    const rig = rigRepo.createRig("clear-test");
    const node = rigRepo.addNode(rig.id, "worker", { runtime: "claude-code", cwd: root });
    if (opts.memberEnv) db.prepare("UPDATE nodes SET env_json = ? WHERE id = ?").run(JSON.stringify(opts.memberEnv), node.id);
    const name = "worker@clear-test";
    const session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
    if (!opts.emptyToken) registry.updateResumeToken(session.id, "claude_id", oldId, provenance);
    const rows = [
      { pid: 900, ppid: 1, pgid: 900, tpgid: 901, executableName: "bash", command: "bash", startedAt },
      { pid: 901, ppid: 900, pgid: 901, tpgid: 901, executableName: "claude", command: `claude --session-id ${oldId} --name ${name}`, startedAt },
    ];
    const listClaudeProcesses = vi.fn(async () => rows);
    const probe = vi.fn(async () => "resumable" as const); // Old history still exists after /clear.
    const tmux = {
      listPanes: vi.fn(async () => [{ id: "%1" }] as never),
      getPanePid: vi.fn(async () => 900),
      killSession: vi.fn(async () => ({ ok: true })),
    } as unknown as TmuxAdapter;
    const contextUsageStore = new ContextUsageStore(db, { stateDir: root });
    const refresher = new ResumeMetadataRefresher({
      sessionRegistry: registry, tmuxAdapter: tmux, homeDir: root,
      claudeConfigDir: opts.daemonConfigDir ?? configDir, listClaudeProcesses, probeClaudeResume: probe,
      ...(opts.emptyToken || opts.nativeTitle !== undefined ? { contextUsageStore } : {}),
      // The seat's own home as its stored env declares it (the production resolver is seat-runtime-home.ts).
      seatHome: (nodeId: string) => {
        const row = db.prepare("SELECT env_json FROM nodes WHERE id = ?").get(nodeId) as { env_json: string | null } | undefined;
        return row?.env_json ? (JSON.parse(row.env_json) as Record<string, string>).CLAUDE_CONFIG_DIR : undefined;
      },
    });
    const file = path.join(configDir, "sessions", "901.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...(opts.nativeTitle === null ? {} : { name: opts.nativeTitle ?? name }), sessionId: newId }));
    // Deterministic current-process timestamp, independent of the test machine's date.
    fs.utimesSync(file, new Date("2020-01-01T02:00:00Z"), new Date("2020-01-01T02:00:00Z"));
    const teardown = new RigTeardownOrchestrator({ db, rigRepo, sessionRegistry: registry, eventBus, snapshotCapture: capture, tmuxAdapter: tmux, resumeMetadataRefresher: refresher });
    return { rig, node, session, name, rows, file, tmux, probe, listClaudeProcesses, refresher, teardown, contextUsageStore };
  }

  function multiplePaneFixture() {
    const f = fixture("scrape", path.join(root, ".claude"), { emptyToken: true, nativeTitle: "Seat A" });
    const otherId = "33333333-3333-4333-8333-333333333333";
    f.rows.push(
      { pid: 910, ppid: 1, pgid: 910, tpgid: 911, executableName: "bash", command: "bash", startedAt },
      { pid: 911, ppid: 910, pgid: 911, tpgid: 911, executableName: "claude", command: "claude", startedAt },
    );
    fs.writeFileSync(path.join(path.dirname(f.file), "911.json"), JSON.stringify({ name: "Seat B", sessionId: otherId }));
    f.tmux.getPanePid = vi.fn(async target => target === "%1" ? 900 : 910);
    f.tmux.listPanes = vi.fn(async (_target, allWindows) => (allWindows ? [{ id: "%1" }, { id: "%2" }] : [{ id: "%2" }]) as never);
    return f;
  }

  it.each(["derive", "snapshot", "shutdown"])("%s selects the bound pane while another Claude pane is active", async mode => {
    const f = multiplePaneFixture();
    if (mode === "derive") {
      const r = await deriveResumeToken({ runtime: "claude-code", sessionName: f.name, nodeId: f.node.id },
        { contextUsageStore: f.contextUsageStore, resumeTokenCapturer: f.refresher });
      expect(r).toEqual({ outcome: "captured", resumeType: "claude_id", token: newId });
    } else {
      if (mode === "snapshot") await f.refresher.refresh(registry.getLatestLiveSessions(f.rig.id), { fillNullOnly: true });
      else await f.teardown.teardown(f.rig.id);
      expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(newId);
    }
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.tmux.getPanePid).mock.calls.every(([target]) => target === "%1")).toBe(true);
  });

  it("without a recorded pane declines a session with panes in different windows", async () => {
    const f = multiplePaneFixture();
    db.prepare("UPDATE bindings SET tmux_pane=NULL WHERE node_id=?").run(f.node.id);
    expect(await f.refresher.captureClaudeSessionId(f.name, { nodeId: f.node.id })).toBeUndefined();
    expect(f.tmux.listPanes).toHaveBeenCalledWith(f.name, true);
    expect(f.tmux.getPanePid).not.toHaveBeenCalled();
  });

  it("without a recorded pane uses the session's sole pane, even when no node id was supplied", async () => {
    const f = multiplePaneFixture();
    db.prepare("UPDATE bindings SET tmux_pane=NULL WHERE node_id=?").run(f.node.id);
    vi.mocked(f.tmux.listPanes).mockResolvedValue([{ id: "%1" }] as never);
    expect(await f.refresher.captureClaudeSessionId(f.name)).toBe(newId);
    expect(f.tmux.listPanes).toHaveBeenCalledWith(f.name, true);
    expect(vi.mocked(f.tmux.getPanePid).mock.calls.every(([target]) => target === "%1")).toBe(true);
  });

  // A capture asked for its proof's process reports the Claude process it read the session id
  // from, and the start time of the pane's own process (its shell) that process runs under.
  it("reports the Claude process and the pane shell's start time when asked for its proof's process", async () => {
    const f = multiplePaneFixture();
    const seen: { pid?: number; startedAt?: string; shellStartedAt?: string } = {};
    expect(await f.refresher.captureClaudeSessionId(f.name, { nodeId: f.node.id, seen })).toBe(newId);
    expect(seen).toEqual({ pid: 901, startedAt, shellStartedAt: startedAt });
  });

  // The shell's start comes from the same two verified observations as the Claude process (their
  // pane-root row), never from a later read that could pair this process's proof with another process's pane.
  it("takes the pane shell's start from the verified observations themselves, with no later process read", async () => {
    const f = multiplePaneFixture();
    const shellStart = "2019-06-01T00:00:00Z";
    f.rows[0] = { ...f.rows[0]!, startedAt: shellStart };
    const seen: { pid?: number; startedAt?: string; shellStartedAt?: string } = {};
    const reads = f.listClaudeProcesses.mock.calls.length;
    expect(await f.refresher.captureClaudeSessionId(f.name, { nodeId: f.node.id, seen })).toBe(newId);
    expect(seen).toEqual({ pid: 901, startedAt, shellStartedAt: shellStart });
    expect(f.listClaudeProcesses.mock.calls.length - reads).toBe(2);
  });

  it("a Claude child replaced between the two observations gives no proof, so nothing can settle", async () => {
    const f = multiplePaneFixture();
    const replaced = [f.rows[0]!, { ...f.rows[1]!, pid: 902, startedAt: "2020-01-01T02:00:00Z" }];
    f.listClaudeProcesses.mockResolvedValueOnce(f.rows).mockResolvedValueOnce(replaced as never);
    const seen: { pid?: number; startedAt?: string; shellStartedAt?: string } = {};
    expect(await f.refresher.captureClaudeSessionId(f.name, { nodeId: f.node.id, seen })).toBeUndefined();
    expect(seen).toEqual({});
  });

  it("does not replace a missing bound pane with the session's active pane", async () => {
    const f = multiplePaneFixture();
    vi.mocked(f.tmux.getPanePid).mockImplementation(async target => target === "%1" ? null : 910);
    expect(await f.refresher.captureClaudeSessionId(f.name, { nodeId: f.node.id })).toBeUndefined();
    expect(vi.mocked(f.tmux.getPanePid).mock.calls.every(([target]) => target === "%1")).toBe(true);
    expect(f.tmux.getPanePid).toHaveBeenCalledWith("%1");
  });

  it("does not capture from a recorded pane id reused by another session", async () => {
    const f = multiplePaneFixture();
    // This tmux server still resolves %1, but the seat's session now contains only %2.
    vi.mocked(f.tmux.listPanes).mockResolvedValue([{ id: "%2" }] as never);
    fs.writeFileSync(f.file, JSON.stringify({ name: "Other session", sessionId: "33333333-3333-4333-8333-333333333333" }));
    await f.refresher.refresh(registry.getLatestLiveSessions(f.rig.id), { fillNullOnly: true });
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBeNull();
    expect(f.tmux.listPanes).toHaveBeenCalledWith(f.name, true);
    expect(f.tmux.getPanePid).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
  });

  it.each(["recorded", "sole"])("does not capture when the %s pane leaves the seat's session between the process observations", async kind => {
    const f = fixture();
    if (kind === "sole") db.prepare("UPDATE bindings SET tmux_pane=NULL WHERE node_id=?").run(f.node.id);
    // The session holds %1 when the pane is chosen and no longer after the second observation; the process is unchanged.
    vi.mocked(f.tmux.listPanes).mockResolvedValueOnce([{ id: "%1" }] as never).mockResolvedValue([] as never);
    expect(await f.refresher.captureClaudeSessionId(f.name, { nodeId: f.node.id })).toBeUndefined();
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(2);
    expect(f.tmux.listPanes).toHaveBeenCalledTimes(2);
    expect(f.tmux.listPanes).toHaveBeenLastCalledWith(f.name, true);
  });

  it.each([true, false])("captures the current conversation across a missing argument sample (missing first=%s)", async missingFirst => {
    const f = fixture();
    let reads = 0;
    f.listClaudeProcesses.mockImplementation(async () => {
      const readable = (++reads > 1) === missingFirst;
      return f.rows.map(row => row.pid === 901 ? { ...row,
        argv: readable ? ["claude", "--session-id", oldId, "--name", f.name] : null } : row);
    });
    expect(await f.refresher.captureClaudeSessionId(f.name, { nodeId: f.node.id })).toBe(newId);
    expect(reads).toBe(2);
  });

  it("resolves a relative Claude config directory against the seat's directory, not the daemon's", async () => {
    // The PID file is under the seat's directory; the daemon names its config dir relatively and runs elsewhere.
    const f = fixture("scrape", path.join(root, ".claude"), { daemonConfigDir: ".claude" });
    expect(process.cwd()).not.toBe(root);
    expect(await f.refresher.captureClaudeSessionId(f.name, { nodeId: f.node.id })).toBeUndefined();
    expect(await f.refresher.captureClaudeSessionId(f.name, { nodeId: f.node.id, cwd: root })).toBe(newId);
  });

  it("captures the post-clear conversation in the actual auto-pre-down snapshot", async () => {
    const f = fixture();
    // Another seat has the same name; a name scan must not select its old conversation.
    fs.writeFileSync(path.join(path.dirname(f.file), "899.json"), JSON.stringify({ name: f.name, sessionId: oldId }));
    const result = await f.teardown.teardown(f.rig.id);
    expect(result.errors).toEqual([]);
    expect(result.sessionsKilled).toBe(1);
    const snap = snapshotRepo.getSnapshot(result.snapshotId!)!;
    expect(snap.kind).toBe("auto-pre-down");
    expect(snap.data.sessions.find(s => s.id === f.session.id)?.resumeToken).toBe(newId);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(newId);
    expect(f.probe).not.toHaveBeenCalled();
  });

  it("uses the selected provider config directory for the live PID", async () => {
    const f = fixture("scrape", path.join(root, "custom-config"));
    await f.teardown.teardown(f.rig.id);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(newId);
  });

  it("reads the seat's own Claude config dir, not the daemon's, when its env declares one", async () => {
    const seatDir = path.join(root, "seat-claude");
    const f = fixture("scrape", seatDir, { daemonConfigDir: path.join(root, "daemon-claude"), memberEnv: { CLAUDE_CONFIG_DIR: seatDir } });
    await f.teardown.teardown(f.rig.id);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(newId);
  });

  it("doesn't read a seat's Claude conversation from the daemon's config dir once the seat declares another", async () => {
    const f = fixture("scrape", path.join(root, "daemon-claude"), { memberEnv: { CLAUDE_CONFIG_DIR: path.join(root, "seat-claude") } });
    await f.teardown.teardown(f.rig.id);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(oldId);
  });

  it("preserves the same conversation when no clear occurred", async () => {
    const f = fixture();
    fs.writeFileSync(f.file, JSON.stringify({ name: f.name, sessionId: oldId }));
    await f.teardown.teardown(f.rig.id);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(oldId);
  });

  it("preserves null provenance when the current token is unchanged", async () => {
    const f = fixture();
    db.prepare("UPDATE sessions SET resume_provenance = NULL WHERE id = ?").run(f.session.id);
    fs.writeFileSync(f.file, JSON.stringify({ name: f.name, sessionId: oldId }));
    await f.teardown.teardown(f.rig.id);
    const session = registry.getSessionsForRig(f.rig.id)[0]!;
    expect(session.resumeToken).toBe(oldId);
    expect(session.resumeProvenance).toBeNull();
    expect(session.resumeLastProbeStatus).toBe("resumable");
    expect(f.probe).not.toHaveBeenCalled();
  });

  it("keeps an archived namesake's own conversation in the pre-down snapshot", async () => {
    const f = fixture();
    rigRepo.archiveRig(f.rig.id);
    const live = rigRepo.createRig("clear-test");
    const liveNode = rigRepo.addNode(live.id, "worker", { runtime: "claude-code", cwd: root });
    const liveSession = registry.registerSession(liveNode.id, f.name);
    registry.updateStatus(liveSession.id, "running");
    registry.updateBinding(liveNode.id, { tmuxSession: f.name, tmuxPane: "%2" });
    registry.updateResumeToken(liveSession.id, "claude_id", newId, "scrape");
    // The name and PID file now belong to the live rig, not the archived row.
    f.rows[1]!.command = `claude --session-id ${newId} --name ${f.name}`;
    const result = await f.teardown.teardown(f.rig.id);
    const snap = snapshotRepo.getSnapshot(result.snapshotId!)!;
    expect(result.errors).toEqual([]);
    expect(f.tmux.killSession).not.toHaveBeenCalled();
    expect(registry.getSessionsForRig(live.id)[0]).toMatchObject({ resumeToken: newId, status: "running" });
    expect(snap.data.sessions.find(s => s.id === f.session.id)?.resumeToken).toBe(oldId);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(oldId);
    expect(f.listClaudeProcesses).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
  });

  it.each(["missing", "malformed", "invalid-id", "old-file", "changed-process", "ambiguous-process", "background-process"])("keeps existing shutdown behavior on %s evidence", async (kind) => {
    const f = fixture();
    if (kind === "missing") fs.unlinkSync(f.file);
    if (kind === "malformed") fs.writeFileSync(f.file, "{");
    if (kind === "invalid-id") fs.writeFileSync(f.file, JSON.stringify({ name: f.name, sessionId: [newId] }));
    if (kind === "old-file") fs.utimesSync(f.file, new Date(0), new Date(0));
    if (kind === "changed-process") f.listClaudeProcesses.mockResolvedValueOnce(f.rows).mockResolvedValue([]);
    if (kind === "ambiguous-process") f.rows.push({ ...f.rows[1]!, pid: 902 });
    if (kind === "background-process") f.rows[1]!.pgid = 902;
    const result = await f.teardown.teardown(f.rig.id);
    expect(result.errors).toEqual([]);
    expect(result.sessionsKilled).toBe(1);
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(oldId);
    expect(f.probe).toHaveBeenCalledWith(f.name, oldId, root);
  });

  it.each(["operator", "hook"] as const)("does not replace a protected %s token", async (provenance) => {
    const f = fixture(provenance);
    await f.teardown.teardown(f.rig.id);
    const session = registry.getSessionsForRig(f.rig.id)[0]!;
    expect(session.resumeToken).toBe(oldId);
    expect(session.resumeProvenance).toBe(provenance);
  });

  it("does not add process reads or change tokens on periodic fill-null refresh", async () => {
    const f = fixture();
    await f.refresher.refresh([{ sessionId: f.session.id, sessionName: f.name, runtime: "claude-code", resumeType: "claude_id", resumeToken: oldId }], { fillNullOnly: true });
    expect(f.listClaudeProcesses).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(oldId);
  });
  it.each([null, "A person's conversation title"])("derives a missing-sidecar token from the current process with title %j", async nativeTitle => {
    const f = fixture("scrape", path.join(root, ".claude"), { emptyToken: true, nativeTitle });
    expect(f.contextUsageStore.readSidecar(f.name)).toEqual({ ok: false, reason: "missing_sidecar" });
    const result = await deriveResumeToken({ runtime: "claude-code", sessionName: f.name, nodeId: f.node.id, cwd: root },
      { contextUsageStore: f.contextUsageStore, resumeTokenCapturer: f.refresher });
    expect(result).toEqual({ outcome: "captured", resumeType: "claude_id", token: newId });
    expect(f.probe).not.toHaveBeenCalled();
  });

  it("fills an unrecorded titled conversation before snapshot without a manual token", async () => {
    const f = fixture("scrape", path.join(root, ".claude"), { emptyToken: true, nativeTitle: "My ongoing work" });
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBeNull();
    await f.refresher.refresh(registry.getLatestLiveSessions(f.rig.id), { fillNullOnly: true });
    expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBe(newId);
    const result = await f.teardown.teardown(f.rig.id);
    const snap = snapshotRepo.getSnapshot(result.snapshotId!)!;
    expect(snap.data.sessions.find(s => s.id === f.session.id)?.resumeToken).toBe(newId);
    expect(f.probe).not.toHaveBeenCalled();
  });

  it.each(["missing", "malformed", "invalid-id", "old-file", "changed-process", "ambiguous-process", "background-process"])(
    "leaves a missing-sidecar token unknown on %s process-file evidence", async kind => {
      const f = fixture("scrape", path.join(root, ".claude"), { emptyToken: true, nativeTitle: "A native title" });
      if (kind === "missing") fs.unlinkSync(f.file);
      if (kind === "malformed") fs.writeFileSync(f.file, "{");
      if (kind === "invalid-id") fs.writeFileSync(f.file, JSON.stringify({ sessionId: [newId] }));
      if (kind === "old-file") fs.utimesSync(f.file, new Date(0), new Date(0));
      if (kind === "changed-process") f.listClaudeProcesses.mockResolvedValueOnce(f.rows).mockResolvedValue([]);
      if (kind === "ambiguous-process") f.rows.push({ ...f.rows[1]!, pid: 902 });
      if (kind === "background-process") f.rows[1]!.pgid = 902;
      await f.refresher.refresh(registry.getLatestLiveSessions(f.rig.id), { fillNullOnly: true });
      expect(registry.getSessionsForRig(f.rig.id)[0]?.resumeToken).toBeNull();
      expect(f.probe).not.toHaveBeenCalled();
    });

});
