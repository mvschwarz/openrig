import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { deriveSessionName } from "../src/domain/session-name.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
const live = vi.hoisted(() => ({ original: false, reason: "The exact current native identity is unavailable", code: undefined as string | undefined, afterResolve: undefined as (() => void) | undefined }));
vi.mock("../src/domain/expected-conversation.js", async original => ({
  ...await original<typeof import("../src/domain/expected-conversation.js")>(),
  resolveExpectedConversation: vi.fn(async () => {
    if (!live.original) throw Object.assign(new Error(live.reason), live.code ? { code: live.code } : {});
    live.afterResolve?.();
    return { assertCurrent() {}, generation: "fixture-generation", pane: "%1" };
  }),
}));
// The process table a test sets for proving the seat's recorded process ended; the real one otherwise.
const census = vi.hoisted(() => ({ rows: null as Array<Record<string, unknown>> | null }));
vi.mock("../src/domain/process-table.js", async original => {
  const actual = await original<typeof import("../src/domain/process-table.js")>();
  return { ...actual, readProcessTableCensusNow: vi.fn(async () => census.rows ? { rows: census.rows, permissionHiddenPids: [] } : actual.readProcessTableCensusNow()) };
});

// Real SQLite, snapshot/history selection, selected native path and ownership checks;
// runtime launch and current-native observation are scripted, with no provider/account operation.
describe("opt-in original conversation resume", () => {
  let db: ReturnType<typeof createFullTestDb>;
  let setup: ReturnType<typeof createTestApp>;
  const token = "banked-private-native-original";
  // The processes in the seat's pane; a fixture that resumes another conversation or runtime replaces them.
  let paneProcesses: Array<Record<string, unknown>>;
  beforeEach(() => {
    live.original = false; live.afterResolve = undefined; live.reason = "The exact current native identity is unavailable"; live.code = undefined;
    census.rows = null;
    db = createFullTestDb();
    paneProcesses = [
      { pid: 1234, ppid: 1, command: "zsh" },
      { pid: 1235, ppid: 1234, command: `claude --resume ${token}` },
    ];
    setup = createTestApp(db, { listProcesses: async () => paneProcesses as never, appDeps: { terminalBearerToken: "terminal-test-token" } });
    setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "absent" as const }));
    setup.tmuxAdapter.listPanes = vi.fn(async () => [{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }]);
    setup.tmuxAdapter.getPanePid = vi.fn(async () => 1234);
    setup.tmuxAdapter.getPaneCommand = vi.fn(async () => "claude");
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });
  const request = (path: string, body?: unknown) => setup.app.request(path, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer terminal-test-token", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  function fixture() {
    const rig = setup.rigRepo.createRig("original-resume");
    const oldCwd = mkdtempSync(join(tmpdir(), "original-snapshot-cwd-"));
    const node = setup.rigRepo.addNode(rig.id, "lead", { runtime: "claude-code", model: "old-model", cwd: oldCwd });
    const sibling = setup.rigRepo.addNode(rig.id, "unselected", { runtime: "claude-code" });
    const source = setup.sessionRegistry.registerSession(node.id, deriveSessionName(rig.name, node.logicalId));
    setup.sessionRegistry.updateStatus(source.id, "running");
    setup.sessionRegistry.updateBinding(node.id, { tmuxSession: source.sessionName, tmuxPane: "%1" });
    db.prepare("UPDATE sessions SET resume_type='claude_name',resume_token=? WHERE id=?").run(token, source.id);
    const other = setup.sessionRegistry.registerSession(sibling.id, "unselected@original-resume");
    setup.sessionRegistry.updateStatus(other.id, "exited");
    db.prepare("UPDATE nodes SET effort='low' WHERE id=?").run(node.id);
    const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
    setup.sessionRegistry.updateStatus(source.id, "exited");
    setup.sessionRegistry.clearBinding(node.id);
    const currentCwd = mkdtempSync(join(tmpdir(), "original-cwd-"));
    db.prepare("UPDATE nodes SET model='current-model',effort='high',cwd=?,account_home='/fixture-current-account' WHERE id=?").run(currentCwd, node.id);
    const path = `/api/startup/${rig.id}/nodes/${node.id}/original`;
    const refs = { snapshotId: snapshot.id, historySessionId: source.id };
    const expectedOriginal = { nodeId: node.id, sessionName: source.sessionName, runtime: "claude-code", nativeId: token };
    return { rig, node, sibling, source, other, snapshot, currentCwd, path, refs, expectedOriginal };
  }
  async function review(f: ReturnType<typeof fixture>) {
    const r = await request(f.path + `?snapshotId=${f.refs.snapshotId}&historySessionId=${f.refs.historySessionId}`);
    expect(r.status).toBe(200);
    return await r.json() as { revision: string; settingsSource: Record<string, unknown> };
  }
  function apply(f: ReturnType<typeof fixture>, revision: string, operationId = randomUUID()) {
    return { action: "resume", ...f.refs, revision, operationId, expectedOriginal: f.expectedOriginal };
  }
  it("reviews an explicitly retained older snapshot and current choices without replacing it", async () => {
    const f = fixture();
    const newer = setup.snapshotCapture.captureSnapshot(f.rig.id, "manual");
    expect(newer.id).not.toBe(f.snapshot.id);
    const r = await request(f.path + `?snapshotId=${f.refs.snapshotId}&historySessionId=${f.refs.historySessionId}`);
    const b = await r.json() as Record<string, any>;
    expect(r.status).toBe(200);
    expect(b).toMatchObject({ snapshotId: f.snapshot.id, intent: "resume-original", mutated: false,
      settingsSource: { model: { value: "current-model", source: "current_node" }, cwd: { value: f.currentCwd, source: "current_node" },
        accountHome: { value: "/fixture-current-account", source: "account-switch", authentication: "unconfirmed" } } });
    expect(JSON.stringify(b)).not.toContain(token);
  });
  it("resumes the selected original once, keeps current cwd/model/account and leaves a stopped sibling unchanged", async () => {
    const f = fixture(); const b = await review(f);
    const siblingBefore = db.prepare("SELECT * FROM sessions WHERE id=?").get(f.other.id);
    const native = vi.spyOn(ClaudeResumeAdapter.prototype, "resume").mockImplementation(async () => { live.original = true; return { ok: true }; });
    const args = apply(f, b.revision);
    const r = await request(f.path, args); const out = await r.json() as Record<string, any>;
    expect(r.status).toBe(200); expect(out).toMatchObject({ ok: true, code: "resumed", sourceSessionId: f.source.id, operationId: args.operationId });
    expect(native).toHaveBeenCalledOnce(); expect(native.mock.calls[0]![2]).toBe(token);
    expect(native.mock.calls[0]![3]).toBe(f.currentCwd);
    expect(native.mock.calls[0]![5]).toBe("current-model");
    expect(native.mock.calls[0]![8]).toBe("high");
    expect(db.prepare("SELECT * FROM sessions WHERE id=?").get(f.other.id)).toEqual(siblingBefore);
    expect(db.prepare("SELECT model,cwd,account_home FROM nodes WHERE id=?").get(f.node.id)).toMatchObject({ model: "current-model", cwd: f.currentCwd, account_home: "/fixture-current-account" });
    const repeat = await request(f.path, args);
    expect(await repeat.json()).toMatchObject({ ok: true, code: "already_running_original", operationId: args.operationId });
    expect(native).toHaveBeenCalledOnce();
    expect(JSON.stringify(out)).not.toContain(token);
  });
  it("binds an original-only resume to its reviewed recorded home while keeping current model and cwd", async () => {
    const f = fixture();
    // The seat previously recorded A's home, then B's; its slot still contains B's last record.
    const record = db.prepare(`INSERT INTO seat_runtime_home_records
      (operation_id,node_id,runtime,revision,home,slot,previous_home,previous_source,original,
       occupant_generation,request_hash,reason,operator,created_at)
      VALUES (?,?,'claude-code',?,?,'account_home',NULL,'native_default',?,NULL,'fixture','fixture',NULL,?)`);
    record.run("composition-home-a", f.node.id, 1, "/fixture-original-account", token, new Date().toISOString());
    record.run("composition-home-b", f.node.id, 2, "/fixture-current-account", "other-retained-original", new Date().toISOString());
    const b = await review(f);
    expect(b.settingsSource).toMatchObject({ runtimeHome: { uses: {
      plan: "apply_recorded_for_selected", home: "/fixture-original-account", revision: 1,
    } } });
    let launchedHome: unknown;
    const native = vi.spyOn(ClaudeResumeAdapter.prototype, "resume").mockImplementation(async () => {
      launchedHome = (db.prepare("SELECT account_home FROM nodes WHERE id=?").get(f.node.id) as { account_home: string }).account_home;
      live.original = true;
      return { ok: true };
    });
    const args = apply(f, b.revision);
    const r = await request(f.path, args);
    const out = await r.json() as Record<string, any>;
    expect(r.status).toBe(200);
    expect(out).toMatchObject({ ok: true, code: "resumed", operationId: args.operationId,
      runtimeHome: { attempted: { home: "/fixture-original-account", revision: 3, appliedBeforeLaunch: true },
        sessionRegistered: true, putBack: null, notPutBack: "resume_confirmed" } });
    expect(launchedHome).toBe("/fixture-original-account");
    expect(native.mock.calls[0]![2]).toBe(token);
    expect(native.mock.calls[0]![3]).toBe(f.currentCwd);
    expect(native.mock.calls[0]![5]).toBe("current-model");
    expect(await (await request(f.path, args)).json()).toMatchObject({ code: "already_running_original" });
    expect(native).toHaveBeenCalledOnce();
    expect(JSON.stringify(out)).not.toContain(token);
  });
  it("a positively matching original already running is a no-op even on the first operation", async () => {
    const f = fixture(); const b = await review(f); live.original = true;
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    const r = await request(f.path, apply(f, b.revision));
    expect(await r.json()).toMatchObject({ ok: true, code: "already_running_original" });
    expect(launch).not.toHaveBeenCalled();
  });
  // An already-running original applies nothing from a request, so a request that doesn't match the current review says so.
  const notReviewed = "The original is already running, so nothing was launched. This request doesn't match the current review (the seat "
    + "changed since it was reviewed, or the request differs from what was reviewed), so any model kept in it wasn't applied.";
  it("a new request with a stale revision to an already-running original reads changed, with nothing launched", async () => {
    const f = fixture(); const b = await review(f);
    db.prepare("UPDATE nodes SET model='changed-after-review' WHERE id=?").run(f.node.id);
    live.original = true;
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    const r = await request(f.path, apply(f, b.revision));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, code: "already_running_original", nativeEffect: false, review: "changed", message: notReviewed });
    expect(launch).not.toHaveBeenCalled();
  });
  it("a new request with a kept model its revision wasn't reviewed with reads changed; one reviewed with it reads current", async () => {
    const f = fixture(); const plain = await review(f);
    const kept = await (await request(f.path + `?snapshotId=${f.refs.snapshotId}&historySessionId=${f.refs.historySessionId}&keepModel=old-model`)).json() as { revision: string };
    expect(kept.revision).toMatch(/^[a-f0-9]{64}$/); expect(kept.revision).not.toBe(plain.revision);
    live.original = true;
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    expect(await (await request(f.path, { ...apply(f, plain.revision), keepModel: "old-model" })).json())
      .toMatchObject({ ok: true, code: "already_running_original", nativeEffect: false, review: "changed", message: notReviewed });
    const matched = await (await request(f.path, { ...apply(f, kept.revision), keepModel: "old-model" })).json() as Record<string, unknown>;
    expect(matched).toMatchObject({ ok: true, code: "already_running_original", nativeEffect: false, review: "current" });
    expect(matched.message).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
  });
  it("a retry of the same operation after the original started keeps the plain answer", async () => {
    const f = fixture(); const b = await review(f);
    const native = vi.spyOn(ClaudeResumeAdapter.prototype, "resume").mockImplementation(async () => { live.original = true; return { ok: true }; });
    const args = apply(f, b.revision);
    expect(await (await request(f.path, args)).json()).toMatchObject({ ok: true, code: "resumed" });
    expect(await (await request(f.path, args)).json()).toEqual({ ok: true, code: "already_running_original", operationId: args.operationId,
      rigId: f.rig.id, nodeId: f.node.id, nativeEffect: false });
    expect(native).toHaveBeenCalledOnce();
  });
  it("a new request matching the current review of an already-running original reads current, with no message", async () => {
    const f = fixture(); const b = await review(f); live.original = true;
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    const out = await (await request(f.path, apply(f, b.revision))).json() as Record<string, unknown>;
    expect(out).toMatchObject({ ok: true, code: "already_running_original", operationId: expect.any(String), nativeEffect: false, review: "current" });
    expect(out.message).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
  });
  it("a new request reads changed when the seat changes while the running original is being identified", async () => {
    const f = fixture(); const b = await review(f); live.original = true;
    live.afterResolve = () => db.prepare("UPDATE nodes SET model='changed-during-lookup' WHERE id=?").run(f.node.id);
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    expect(await (await request(f.path, apply(f, b.revision))).json())
      .toMatchObject({ ok: true, code: "already_running_original", nativeEffect: false, review: "changed", message: notReviewed });
    expect(launch).not.toHaveBeenCalled();
  });
  const unchecked = "The original is already running, so nothing was launched, and any model kept in this request wasn't applied. "
    + "The seat's permission choice couldn't be read, so whether this request matches the current review couldn't be checked.";
  it("a new request reads unknown, not changed, while the seat's permission choice can't be read, and current once it can", async () => {
    const f = fixture(); const b = await review(f); live.original = true;
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    const unreadable = vi.spyOn(NativePermissionStore.prototype, "read").mockImplementation(() => { throw new Error("fixture read failure"); });
    expect(await (await request(f.path, apply(f, b.revision))).json())
      .toMatchObject({ ok: true, code: "already_running_original", nativeEffect: false, review: "unknown", message: unchecked });
    unreadable.mockRestore();
    const readable = await (await request(f.path, apply(f, b.revision))).json() as Record<string, unknown>;
    expect(readable).toMatchObject({ ok: true, code: "already_running_original", nativeEffect: false, review: "current" });
    expect(readable.message).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
  });
  it("a new request still gets the known answer, reading unknown, when the seat's record can't be read after the identity lookup", async () => {
    const f = fixture(); const b = await review(f); live.original = true;
    // The next read of the seat's node row, after the running original is identified, fails once.
    live.afterResolve = () => {
      const prepare = db.prepare.bind(db);
      const failing = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
        if (!sql.startsWith("SELECT * FROM nodes WHERE id = ? AND rig_id = ?")) return prepare(sql);
        failing.mockRestore(); throw new Error("fixture read failure");
      });
    };
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    const r = await request(f.path, apply(f, b.revision));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, code: "already_running_original", nativeEffect: false, review: "unknown",
      message: "The original is already running, so nothing was launched, and any model kept in this request wasn't applied. "
        + "The seat's current record couldn't be read, so whether this request matches the current review couldn't be checked." });
    expect(launch).not.toHaveBeenCalled();
  });
  it("a request to an already-running original still gets the known answer when the first read of the seat's record fails", async () => {
    const f = fixture(); const b = await review(f); live.original = true;
    // The first read of the seat's node row in this request fails, once.
    let failed = 0;
    const prepare = db.prepare.bind(db);
    const failing = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (!sql.startsWith("SELECT * FROM nodes WHERE id = ? AND rig_id = ?")) return prepare(sql);
      failed++; failing.mockRestore(); throw new Error("fixture read failure");
    });
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    const r = await request(f.path, apply(f, b.revision));
    expect(r.status).toBe(200);
    // That first read is now the one after the identity lookup, so the comparison reads unknown.
    expect(await r.json()).toMatchObject({ ok: true, code: "already_running_original", nativeEffect: false, review: "unknown" });
    expect(failed).toBe(1);
    expect(launch).not.toHaveBeenCalled();
  });
  it("leaves a different or unconfirmed current occupant untouched", async () => {
    const f = fixture(); const b = await review(f);
    setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "present" as const }));
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode"); const kill = vi.spyOn(setup.tmuxAdapter, "killSession");
    const r = await request(f.path, apply(f, b.revision));
    expect(r.status).toBe(409); expect(await r.json()).toMatchObject({ ok: false, partial: true });
    expect(launch).not.toHaveBeenCalled(); expect(kill).not.toHaveBeenCalled();
  });
  it.each(["missing", "invalid"])("returns truthful partial for a %s retained source with zero fresh substitution", async kind => {
    const f = fixture(); const b = await review(f); const args = apply(f, b.revision);
    if (kind === "missing") args.snapshotId = "00000000000000000000000000";
    else db.prepare("UPDATE snapshots SET status='invalid' WHERE id=?").run(f.snapshot.id);
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    const r = await request(f.path, args);
    expect(r.status).toBe(409); expect(await r.json()).toMatchObject({ ok: false, partial: true }); expect(launch).not.toHaveBeenCalled();
  });
  it("rejects a changed expected original before native effect and does not expose native ids", async () => {
    const f = fixture(); const b = await review(f); const args = apply(f, b.revision); args.expectedOriginal.nativeId = "other-original";
    live.original = true; // Even a positive live reader cannot bypass the selected snapshot/history join.
    const native = vi.spyOn(ClaudeResumeAdapter.prototype, "resume");
    const r = await request(f.path, args); const out = await r.json();
    expect(r.status).toBe(409); expect(out).toMatchObject({ ok: false, partial: true });
    expect(native).not.toHaveBeenCalled(); expect(JSON.stringify(out)).not.toContain(token); expect(JSON.stringify(out)).not.toContain("other-original");
  });
  it("records an uncertain effect by operation and never repeats it after timeout", async () => {
    const f = fixture(); const b = await review(f); const args = apply(f, b.revision);
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode").mockRejectedValue(new Error("fixture timeout"));
    const first = await request(f.path, args); expect(await first.json()).toMatchObject({ ok: false, partial: true, operationId: args.operationId });
    const repeat = await request(f.path, args); expect(await repeat.json()).toMatchObject({ ok: false, partial: true, code: "operation_unconfirmed" });
    expect(launch).toHaveBeenCalledOnce();
  });
  // The seat's recorded homes: A's for the banked original, then B's for another conversation, which its slot still holds.
  const recordHomes = (f: ReturnType<typeof fixture>) => {
    const record = db.prepare(`INSERT INTO seat_runtime_home_records
      (operation_id,node_id,runtime,revision,home,slot,previous_home,previous_source,original,
       occupant_generation,request_hash,reason,operator,created_at)
      VALUES (?,?,'claude-code',?,?,'account_home',NULL,'native_default',?,NULL,'fixture','fixture',NULL,?)`);
    record.run("composition-home-a", f.node.id, 1, "/fixture-original-account", token, new Date().toISOString());
    record.run("composition-home-b", f.node.id, 2, "/fixture-current-account", "other-retained-original", new Date().toISOString());
  };
  it("a retry after an interrupted resume names the home it wrote back and didn't put back", async () => {
    const f = fixture(); recordHomes(f); const b = await review(f);
    // The launch ends without a result after the home was written back, so nothing puts it back, as when the daemon stops there.
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode").mockRejectedValue(new Error("fixture interrupted"));
    const args = apply(f, b.revision);
    expect(await (await request(f.path, args)).json()).toMatchObject({ ok: false, partial: true, code: "operation_unconfirmed",
      runtimeHome: { attempted: { home: "/fixture-original-account", revision: 3, appliedBeforeLaunch: true }, putBack: null, notPutBack: "outcome_unknown" } });
    const retry = await (await request(f.path, args)).json() as Record<string, any>;
    expect(retry).toMatchObject({ ok: false, partial: true, code: "operation_unconfirmed",
      runtimeHome: { written: { home: "/fixture-original-account", revision: 3 }, putBack: null, notPutBack: "outcome_unknown" } });
    expect(retry.message).toBe("The original-only operation is recorded but its current native outcome is unconfirmed. Inspect this seat; "
      + "no second launch was attempted. An earlier attempt with this review wrote the selected original's recorded home to the seat "
      + "before launching, and it wasn't put back.");
    expect(launch).toHaveBeenCalledOnce();
    expect(JSON.stringify(retry)).not.toContain(token);
  });
  it("a retry still gets the known answer, with the written home unknown, when the seat's home record can't be read", async () => {
    const f = fixture(); recordHomes(f); const b = await review(f);
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode").mockRejectedValue(new Error("fixture interrupted"));
    const args = apply(f, b.revision);
    expect(await (await request(f.path, args)).json()).toMatchObject({ code: "operation_unconfirmed",
      runtimeHome: { attempted: { home: "/fixture-original-account", revision: 3, appliedBeforeLaunch: true }, putBack: null } });
    // The retry's read of the seat's latest home record fails, once.
    let failed = 0;
    const prepare = db.prepare.bind(db);
    const failing = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (!sql.startsWith("SELECT * FROM seat_runtime_home_records WHERE node_id = ? ORDER BY revision DESC LIMIT 1")) return prepare(sql);
      failed++; failing.mockRestore(); throw new Error("fixture read failure");
    });
    const r = await request(f.path, args);
    expect(r.status).toBe(409);
    const retry = await r.json() as Record<string, any>;
    expect(retry).toMatchObject({ ok: false, partial: true, code: "operation_unconfirmed", operationId: args.operationId,
      message: "The original-only operation is recorded but its current native outcome is unconfirmed. Inspect this seat; no second launch "
        + "was attempted. The seat's recorded home couldn't be read, so whether an earlier attempt left a home written to the seat couldn't be checked." });
    expect(retry.runtimeHome).toEqual({ written: "unknown" });
    expect(failed).toBe(1);
    expect(launch).toHaveBeenCalledOnce();
    expect(JSON.stringify(retry)).not.toContain(token);
  });
  it("a retry whose review wrote no home keeps today's answer, even beside another recorded home", async () => {
    const f = fixture(); recordHomes(f);
    // The seat's slot no longer holds the latest record's home, so this resume writes nothing back.
    db.prepare("UPDATE nodes SET account_home='/fixture-new-account' WHERE id=?").run(f.node.id);
    const b = await review(f);
    vi.spyOn(setup.restoreOrchestrator, "launchSingleNode").mockRejectedValue(new Error("fixture interrupted"));
    const args = apply(f, b.revision);
    expect(await (await request(f.path, args)).json()).toMatchObject({ ok: false, partial: true, code: "operation_unconfirmed" });
    const retry = await (await request(f.path, args)).json() as Record<string, any>;
    expect(retry).toMatchObject({ ok: false, partial: true, code: "operation_unconfirmed",
      message: "The original-only operation is recorded but its current native outcome is unconfirmed. Inspect this seat; no second launch was attempted." });
    expect(retry.runtimeHome).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_runtime_home_records WHERE node_id=?").get(f.node.id)).toEqual({ n: 2 });
  });
  it("a restoring-only outcome remains partial and cannot become a useful-running claim", async () => {
    const f = fixture(); const b = await review(f);
    vi.spyOn(setup.restoreOrchestrator, "launchSingleNode").mockResolvedValue({ ok: true, launched: [{ nodeId: f.node.id, logicalId: f.node.logicalId, status: "restoring" }], alreadyRunning: [], failedTargets: [] } as never);
    const r = await request(f.path, apply(f, b.revision));
    expect(r.status).toBe(409); expect(await r.json()).toMatchObject({ ok: false, partial: true });
  });
  it("keeps a changed current account selection rather than applying a stale review", async () => {
    const f = fixture(); const b = await review(f);
    db.prepare("UPDATE nodes SET account_home='/fixture-new-account' WHERE id=?").run(f.node.id);
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    const r = await request(f.path, apply(f, b.revision));
    expect(await r.json()).toMatchObject({ ok: false, partial: true, code: "selection_changed" });
    expect(launch).not.toHaveBeenCalled();
    expect(db.prepare("SELECT account_home FROM nodes WHERE id=?").get(f.node.id)).toEqual({ account_home: "/fixture-new-account" });
  });
  it("reconciles a persisted uncertain operation from a reopened database without redispatch", async () => {
    const f = fixture(); const b = await review(f); const args = apply(f, b.revision);
    vi.spyOn(setup.restoreOrchestrator, "launchSingleNode").mockRejectedValue(new Error("fixture timeout"));
    expect(await (await request(f.path, args)).json()).toMatchObject({ ok: false, partial: true });
    const reopened = new Database(db.serialize()); db.close(); db = reopened;
    setup = createTestApp(db, { appDeps: { terminalBearerToken: "terminal-test-token" } });
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    expect(await (await request(f.path, args)).json()).toMatchObject({ ok: false, partial: true, code: "operation_unconfirmed" });
    expect(launch).not.toHaveBeenCalled();
  });
  it("serializes a competing request without a second native attempt", async () => {
    const f = fixture(); const b = await review(f); const args = apply(f, b.revision);
    let release!: () => void;
    const waiting = new Promise<void>(done => { release = done; });
    let entered!: () => void;
    const started = new Promise<void>(done => { entered = done; });
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode").mockImplementation(async () => {
      entered(); await waiting; throw new Error("fixture uncertain effect");
    });
    const first = request(f.path, args); await started;
    const second = await request(f.path, args);
    expect(await second.json()).toMatchObject({ ok: false, code: "operation_in_progress" });
    release(); await first; expect(launch).toHaveBeenCalledOnce();
  });

  it("keeps the existing terminal authentication boundary for this opt-in operation", async () => {
    const f = fixture(); const b = await review(f);
    const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
    const r = await setup.app.request(f.path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(apply(f, b.revision)) });
    expect(r.status).toBe(401); expect(launch).not.toHaveBeenCalled();
  });

  it("rechecks current choices after awaited original identity evidence", async () => {
    const f = fixture(); const b = await review(f);
    vi.spyOn(ClaudeResumeAdapter.prototype, "resume").mockImplementation(async () => {
      live.original = true;
      live.afterResolve = () => db.prepare("UPDATE nodes SET account_home='/changed-after-identity' WHERE id=?").run(f.node.id);
      return { ok: true };
    });
    const r = await request(f.path, apply(f, b.revision));
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ ok: false, partial: true, code: "resume_unconfirmed" });
    expect(db.prepare("SELECT account_home FROM nodes WHERE id=?").get(f.node.id)).toEqual({ account_home: "/changed-after-identity" });
  });

  describe("the preview compares the seat's current conversation with the saved one, not only the saved history row", () => {
    const preview = async (f: ReturnType<typeof fixture>) => {
      const r = await request(f.path + `?snapshotId=${f.refs.snapshotId}&historySessionId=${f.refs.historySessionId}`);
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    // Another session launched in the seat since the snapshot, with its conversation (or none) and status; the saved row is unchanged.
    const launchedSince = (f: ReturnType<typeof fixture>, conversation: string | null, status?: string) => {
      const later = setup.sessionRegistry.registerSession(f.node.id, f.source.sessionName);
      if (conversation) db.prepare("UPDATE sessions SET resume_type='claude_name',resume_token=? WHERE id=?").run(conversation, later.id);
      if (status) db.prepare("UPDATE sessions SET status=? WHERE id=?").run(status, later.id);
    };
    // An agent is present: a live terminal whose foreground is Claude, showing `screen` (nothing drawn by default).
    const present = (screen = "") => {
      setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "present" as const }));
      setup.tmuxAdapter.capturePaneContent = vi.fn(async () => screen);
      if (setup.tmuxAdapter.capturePaneScreen) setup.tmuxAdapter.capturePaneScreen = vi.fn(async () => screen);
    };

    it("answers selection_changed when the seat's current session names another conversation", async () => {
      const f = fixture(); launchedSince(f, "post-clear-other-conversation");
      const { status, body } = await preview(f);
      expect(status).toBe(409);
      expect(body).toMatchObject({ ok: false, code: "selection_changed" });
      expect(body.message).toContain("This seat's record changed since it was saved");
      expect(JSON.stringify(body)).not.toContain(token); expect(JSON.stringify(body)).not.toContain("post-clear-other-conversation");
    });

    it("previews the saved one, reporting it unknown, when the seat's current session records no conversation", async () => {
      const f = fixture(); launchedSince(f, null);
      const { status, body } = await preview(f);
      expect(status).toBe(200);
      expect(body).toMatchObject({ ok: true, revision: expect.any(String), currentConversation: { state: "unknown" } });
      expect(body.forecast).toBeDefined();
    });

    it("skips the row a rolled-back restore left (superseded, no conversation): the saved one previews as the same", async () => {
      const f = fixture(); launchedSince(f, null, "superseded");
      const { status, body } = await preview(f);
      expect(status).toBe(200);
      expect(body.currentConversation).toEqual({ state: "same", basis: "record" });
    });

    it("previews the saved one as the same when a newer session resumed that same conversation", async () => {
      const f = fixture(); launchedSince(f, token);
      const { status, body } = await preview(f);
      expect(status).toBe(200);
      expect(body.currentConversation).toEqual({ state: "same", basis: "record" });
    });

    it("answers selection_changed when a /clear moved the running agent's identity while the saved history row is unchanged", async () => {
      const f = fixture(); present();
      live.code = "expected_identity_mismatch"; live.reason = "The current native conversation differs from the expected original.";
      const { status, body } = await preview(f);
      expect(status).toBe(409);
      expect(body).toMatchObject({ ok: false, code: "selection_changed", identityEvidence: { code: "expected_identity_mismatch" } });
      expect(db.prepare("SELECT resume_token FROM sessions WHERE id=?").get(f.source.id)).toEqual({ resume_token: token });
      expect(JSON.stringify(body)).not.toContain(token);
    });

    it("compares a present agent behind a prompt too: another identity behind a login screen answers selection_changed", async () => {
      const f = fixture(); present("● Not logged in · Please run /login");
      live.code = "expected_identity_mismatch"; live.reason = "The current native conversation differs from the expected original.";
      const { status, body } = await preview(f);
      expect(status).toBe(409);
      expect(body).toMatchObject({ ok: false, code: "selection_changed", identityEvidence: { code: "expected_identity_mismatch" } });
    });

    it("reports unknown, still previewing the saved one, when the terminal can't be read", async () => {
      const f = fixture();
      setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "transport_unavailable" as const }));
      const { status, body } = await preview(f);
      expect(status).toBe(200);
      expect(body).toMatchObject({ revision: expect.any(String), currentConversation: { state: "unknown",
        identityEvidence: { code: "expected_identity_unavailable", detail: "The exact current native identity is unavailable" } } });
    });

    it("reports unknown, never claiming the saved one, when a present agent's identity can't be established", async () => {
      const f = fixture(); present();
      const { status, body } = await preview(f);
      expect(status).toBe(200);
      expect(body.currentConversation).toMatchObject({ state: "unknown", identityEvidence: { code: "expected_identity_unavailable" } });
    });

    it("keeps the evidence free of native ids, the saved one's and any other the resolver names", async () => {
      const f = fixture(); present();
      const other = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
      live.reason = `multiple claude session ids under verified pane %1: ${other}, ${token}`;
      const { status, body } = await preview(f);
      expect(status).toBe(200);
      expect(body.currentConversation.identityEvidence.detail).toBe("multiple claude session ids under verified pane %1: [redacted], [redacted]");
      expect(JSON.stringify(body)).not.toContain(other); expect(JSON.stringify(body)).not.toContain(token);
    });

    it("previews the saved one as the same while the present agent is proved to be that conversation", async () => {
      const f = fixture(); present(); live.original = true;
      const { status, body } = await preview(f);
      expect(status).toBe(200);
      expect(body.currentConversation).toEqual({ state: "same", basis: "running_agent" });
    });
  });

  describe("with no terminal server running, as after a reboot before anything has started it", () => {
    const noServer = (cause: string) => { setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "transport_unavailable" as const, cause })); };
    // A reboot ends the seat's terminal and its process; the daemon's boot reconcile then detaches its session and keeps
    // its binding. The identity sweep recorded the seat's process before (`ended`: it's gone now). `running`: it still
    // runs, as under a server that only lost its socket. `unrecorded`: no process of the seat was ever recorded.
    const rebooted = (f: ReturnType<typeof fixture>, seen: "ended" | "running" | "unrecorded" = "ended") => {
      db.prepare("UPDATE sessions SET status='detached' WHERE id=?").run(f.source.id);
      setup.sessionRegistry.updateBinding(f.node.id, { tmuxSession: f.source.sessionName, tmuxPane: "%1" });
      if (seen !== "unrecorded") new SeatIdentityStore(db).upsert({ nodeId: f.node.id, verdict: "verified", evidenceSource: null, reason: null,
        evidence: { registeredPane: "%1", observedPid: 6161, observedPanePid: 6160, observedCommand: "claude", matchedLayer: 1 },
        sessionName: f.source.sessionName, observedAt: new Date().toISOString() });
      census.rows = seen === "running"
        ? [{ pid: 6160, ppid: 1, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000", command: "zsh" }] : [];
    };
    const reviewed = async (f: ReturnType<typeof fixture>) => {
      const r = await request(f.path + `?snapshotId=${f.refs.snapshotId}&historySessionId=${f.refs.historySessionId}`);
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    const seatRecords = (f: ReturnType<typeof fixture>) => ({
      sessions: db.prepare("SELECT * FROM sessions WHERE node_id=? ORDER BY id").all(f.node.id),
      binding: db.prepare("SELECT * FROM bindings WHERE node_id=?").all(f.node.id),
      snapshot: db.prepare("SELECT * FROM snapshots WHERE id=?").get(f.snapshot.id),
    });

    it.each([
      ["its socket is gone", "error connecting to /tmp/tmux-1000/default (No such file or directory)"],
      ["nothing listens on its socket", "no server running on /tmp/tmux-1000/default"],
    ])("resumes the chosen original when %s, keeping its identity and the snapshot", async (_label, cause) => {
      const f = fixture(); rebooted(f); noServer(cause);
      const snapshotBefore = db.prepare("SELECT * FROM snapshots WHERE id=?").get(f.snapshot.id);
      const { status, body } = await reviewed(f);
      expect(status).toBe(200);
      const create = vi.mocked(setup.tmuxAdapter.createSession);
      const native = vi.spyOn(ClaudeResumeAdapter.prototype, "resume").mockImplementation(async () => { live.original = true; return { ok: true }; });
      const args = apply(f, body.revision);
      const r = await request(f.path, args); const out = await r.json() as Record<string, any>;
      expect(out).toMatchObject({ ok: true, code: "resumed", sourceSessionId: f.source.id, resultSessionId: expect.any(String) });
      expect(r.status).toBe(200);
      // The review said so beforehand: no server, so no agent of this seat is present and the record decides.
      expect(body).toMatchObject({ observed: { state: "transport_unavailable", serverMissing: true }, currentConversation: { state: "same", basis: "record" } });
      // The ordinary creation path, under the seat's own address; the route itself starts no terminal server.
      expect(create).toHaveBeenCalledOnce(); expect(create.mock.calls[0]![0]).toBe(f.source.sessionName);
      expect(setup.tmuxAdapter.startServer).not.toHaveBeenCalled();
      expect(native).toHaveBeenCalledOnce(); expect(native.mock.calls[0]![2]).toBe(token);
      expect(db.prepare("SELECT node_id, session_name, status FROM sessions WHERE id=?").get(out.resultSessionId))
        .toEqual({ node_id: f.node.id, session_name: f.source.sessionName, status: "running" });
      expect(db.prepare("SELECT * FROM snapshots WHERE id=?").get(f.snapshot.id)).toEqual(snapshotBefore);
      expect(JSON.stringify(out)).not.toContain(token);
    });

    it.each([
      ["its recorded process still runs, as under a server that lost only its socket", "running"],
      ["no process of it was ever recorded", "unrecorded"],
    ] as const)("starts nothing when the socket is gone but %s, and says whether it has a terminal isn't known", async (_label, seen) => {
      const f = fixture(); rebooted(f, seen); noServer("error connecting to /tmp/tmux-1000/default (No such file or directory)");
      const { status, body } = await reviewed(f);
      expect(status).toBe(200);
      const before = seatRecords(f);
      const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
      const r = await request(f.path, apply(f, body.revision)); const out = await r.json() as Record<string, any>;
      expect(r.status).toBe(409);
      expect(launch).not.toHaveBeenCalled(); expect(setup.tmuxAdapter.createSession).not.toHaveBeenCalled();
      expect(seatRecords(f)).toEqual(before);
      expect(out).toMatchObject({ ok: false, partial: true, code: "transport_unavailable",
        message: "The terminal server couldn't be reached, so whether this seat has an open terminal isn't known. No resume was started. Start the terminal server once the seat is known to be gone (t in rig tui's seat list, or POST /api/startup/terminal), then choose again." });
      expect(body.observed).toEqual({ state: "transport_unavailable", sessionName: f.source.sessionName });
      expect(body.currentConversation).toMatchObject({ state: "unknown" });
    });

    it("leaves a terminal server it can't read unknown: nothing starts or changes, and the refusal doesn't suggest an occupant", async () => {
      const f = fixture(); rebooted(f); noServer("error connecting to /tmp/tmux-1000/default (Permission denied)");
      const { status, body } = await reviewed(f);
      expect(status).toBe(200);
      const before = seatRecords(f);
      const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
      const r = await request(f.path, apply(f, body.revision)); const out = await r.json() as Record<string, any>;
      expect(r.status).toBe(409);
      expect(launch).not.toHaveBeenCalled(); expect(setup.tmuxAdapter.createSession).not.toHaveBeenCalled();
      expect(seatRecords(f)).toEqual(before);
      expect(out).toMatchObject({ ok: false, partial: true, code: "transport_unavailable",
        message: "The terminal server couldn't be reached, so whether this seat has an open terminal isn't known. No resume was started. Start the terminal server once the seat is known to be gone (t in rig tui's seat list, or POST /api/startup/terminal), then choose again." });
      expect(body.observed).toEqual({ state: "transport_unavailable", sessionName: f.source.sessionName });
      expect(body.currentConversation).toMatchObject({ state: "unknown" });
    });

    it("still starts nothing when the terminal server's probe fails outright, and says it couldn't check the terminal", async () => {
      const f = fixture(); rebooted(f);
      setup.tmuxAdapter.probeSession = vi.fn(async () => { throw new Error("error connecting to /tmp/tmux-1000/default (Permission denied)"); });
      const { status, body } = await reviewed(f);
      expect(status).toBe(200);
      const before = seatRecords(f);
      const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
      const r = await request(f.path, apply(f, body.revision)); const out = await r.json() as Record<string, any>;
      expect(r.status).toBe(409);
      expect(out).toMatchObject({ ok: false, partial: true, code: "unverified" });
      expect(launch).not.toHaveBeenCalled(); expect(setup.tmuxAdapter.createSession).not.toHaveBeenCalled();
      expect(seatRecords(f)).toEqual(before);
      expect(out.message).toBe("This seat's terminal couldn't be checked, so whether an agent runs there isn't known. No resume was started.");
    });
  });

  it("names the missing fresh native evidence after a reported successful resume", async () => {
    const f = fixture(); const b = await review(f);
    vi.spyOn(ClaudeResumeAdapter.prototype, "resume").mockImplementation(async () => {
      live.reason = "Fresh original-native record is not yet verified"; return { ok: true };
    });
    const r = await request(f.path, apply(f, b.revision)); const out = await r.json();
    expect(r.status).toBe(409);
    expect(out).toMatchObject({ ok: false, partial: true, code: "resume_unconfirmed",
      identityEvidence: { code: "expected_identity_unavailable", detail: "Fresh original-native record is not yet verified" } });
    expect(JSON.stringify(out)).not.toContain(token);
  });

  // After a reboot no row is running, so the capture can't tell which of a seat's conversations was its occupant and
  // saves them all as candidates. The person who knows which one it was names it here; nothing else picks one.
  describe("an original named among the candidates a snapshot saved for its seat", () => {
    const natives = ["1a1a1a1a-1a1a-4a1a-8a1a-000000000001", "1a1a1a1a-1a1a-4a1a-8a1a-000000000002", "1a1a1a1a-1a1a-4a1a-8a1a-000000000003"];
    const ended = "1a1a1a1a-1a1a-4a1a-8a1a-000000000000";
    // Where each runtime's resume adapter takes the model and the effort.
    const at = { codex: { model: 6, effort: 7 }, "claude-code": { model: 5, effort: 8 } } as const;
    function candidates(runtime: "codex" | "claude-code" = "codex", withCwd = true) {
      const rig = setup.rigRepo.createRig("original-candidates");
      const savedCwd = withCwd ? mkdtempSync(join(tmpdir(), "original-candidates-cwd-")) : null;
      const node = setup.rigRepo.addNode(rig.id, "lead", { runtime, model: "saved-model", ...(savedCwd ? { cwd: savedCwd } : {}) });
      const sibling = setup.rigRepo.addNode(rig.id, "other", { runtime });
      const type = runtime === "codex" ? "codex_id" : "claude_id";
      const row = (nodeId: string, sessionName: string, nativeId: string, status: string) => {
        const session = setup.sessionRegistry.registerSession(nodeId, sessionName);
        setup.sessionRegistry.updateStatus(session.id, status);
        db.prepare("UPDATE sessions SET resume_type=?, resume_token=? WHERE id=?").run(type, nativeId, session.id);
        return session;
      };
      const name = deriveSessionName(rig.name, node.logicalId);
      // An earlier conversation that ended before the capture: saved in the snapshot, but not one of its candidates.
      const exited = row(node.id, name, ended, "exited");
      const rows = natives.map(nativeId => row(node.id, name, nativeId, "detached"));
      const foreign = ["2b2b2b2b-2b2b-4b2b-8b2b-000000000001", "2b2b2b2b-2b2b-4b2b-8b2b-000000000002"]
        .map(nativeId => row(sibling.id, deriveSessionName(rig.name, sibling.logicalId), nativeId, "detached"));
      db.prepare("UPDATE nodes SET effort='medium' WHERE id=?").run(node.id);
      const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "auto-rehydrate");
      expect(snapshot.data.activeOccupantsByNode?.[node.id]).toEqual({ kind: "ambiguous", candidateIds: rows.map(entry => entry.id) });
      expect(snapshot.data.activeOccupantsByNode?.[sibling.id]).toEqual({ kind: "ambiguous", candidateIds: foreign.map(entry => entry.id) });
      const chosen = rows[1]!; // neither the newest row nor the oldest
      // What the seat's pane runs once the named conversation is resumed.
      const command = runtime === "codex" ? "codex" : "claude";
      const startedAt = "Sun Sep  6 23:52:32 2026";
      const argv = runtime === "codex" ? ["/opt/native/codex", "resume", natives[1]!] : ["claude", "--resume", natives[1]!];
      paneProcesses = [{ pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, executableName: "zsh", command: "zsh", startedAt },
        { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, executableName: command, command: argv.join(" "), argv, startedAt }];
      vi.spyOn(ProcessCensus.prototype, "list").mockImplementation(async () => paneProcesses as never);
      setup.tmuxAdapter.getPaneCommand = vi.fn(async () => command);
      const path = `/api/startup/${rig.id}/nodes/${node.id}/original`;
      const reviewPath = (historySessionId: string = chosen.id, extra = "") => `${path}?snapshotId=${snapshot.id}&historySessionId=${historySessionId}${extra}`;
      const apply = (revision: string, changes: Record<string, unknown> = {}) => ({ action: "resume", snapshotId: snapshot.id, historySessionId: chosen.id,
        revision, operationId: randomUUID(), expectedOriginal: { nodeId: node.id, sessionName: chosen.sessionName, runtime, nativeId: natives[1] }, ...changes });
      const resume = () => vi.spyOn((runtime === "codex" ? CodexResumeAdapter : ClaudeResumeAdapter).prototype as { resume: (...args: unknown[]) => Promise<unknown> }, "resume")
        .mockImplementation(async () => { live.original = true; return { ok: true }; });
      const snapshotBytes = () => db.prepare("SELECT data FROM snapshots WHERE id=?").get(snapshot.id);
      return { rig, node, sibling, exited, rows, foreign, snapshot, chosen, savedCwd, path, reviewPath, apply, resume, snapshotBytes, at: at[runtime] };
    }
    async function reviewed(f: ReturnType<typeof candidates>, extra = "") {
      const r = await request(f.reviewPath(f.chosen.id, extra));
      const body = await r.json() as Record<string, any>;
      expect(r.status, JSON.stringify(body)).toBe(200);
      return body;
    }
    const writes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;

    it("still refuses to pick one by itself, and reviews only the candidate the original-only review names", async () => {
      const f = candidates(); const before = writes(); const bytes = f.snapshotBytes();
      const seat = `/api/startup/${f.rig.id}/nodes/${f.node.id}`;
      const list = await request(`${seat}/history`);
      expect(list.status).toBe(409); expect(await list.json()).toMatchObject({ ok: false, code: "source_unavailable" });
      const validated = await request(`${seat}/history/validate`, { snapshotId: f.snapshot.id, historySessionId: f.chosen.id });
      expect(validated.status).toBe(409); expect(await validated.json()).toMatchObject({ ok: false, code: "source_unavailable" });
      const ordinary = await request(`${seat}?snapshotId=${f.snapshot.id}&historySessionId=${f.chosen.id}`);
      expect(ordinary.status).toBe(409); expect(await ordinary.json()).toMatchObject({ ok: false, code: "source_unavailable" });
      const body = await reviewed(f);
      expect(body).toMatchObject({ ok: true, intent: "resume-original", snapshotId: f.snapshot.id, historySessionId: f.chosen.id,
        history: { historySessionId: f.chosen.id }, mutated: false,
        currentConversation: { state: "unknown", reason: expect.stringContaining("more than one current session") } });
      for (const nativeId of natives) expect(JSON.stringify(body)).not.toContain(nativeId);
      expect(writes()).toBe(before);
      // A launch from this exact snapshot, with no history named, still refuses newest-row-wins.
      const launched = await setup.restoreOrchestrator.launchSingleNode(f.rig.id, f.node.logicalId, { snapshotId: f.snapshot.id });
      expect(launched.launched?.[0]).toMatchObject({ status: "failed", error: expect.stringContaining("Active-occupant ambiguity") });
      expect(f.snapshotBytes()).toEqual(bytes);
    });

    it.each(["codex", "claude-code"] as const)("resumes exactly the named %s candidate once and leaves the snapshot and the other rows as they were", async runtime => {
      const f = candidates(runtime); const body = await reviewed(f);
      const bytes = f.snapshotBytes();
      const others = () => db.prepare("SELECT id, resume_type, resume_token FROM sessions WHERE id IN (?,?,?) ORDER BY id")
        .all(f.rows[0]!.id, f.rows[2]!.id, f.exited.id);
      const othersBefore = others();
      const native = f.resume();
      const args = f.apply(body.revision);
      const r = await request(f.path, args); const out = await r.json() as Record<string, any>;
      expect(r.status, JSON.stringify(out)).toBe(200);
      expect(out).toMatchObject({ ok: true, code: "resumed", historySessionId: f.chosen.id, sourceSessionId: f.chosen.id, operationId: args.operationId });
      expect(native).toHaveBeenCalledOnce(); expect(native.mock.calls[0]![2]).toBe(natives[1]);
      const repeat = await request(f.path, args);
      expect(await repeat.json()).toMatchObject({ ok: true, code: "already_running_original", operationId: args.operationId, nativeEffect: false });
      expect(native).toHaveBeenCalledOnce();
      expect(f.snapshotBytes()).toEqual(bytes);
      expect(others()).toEqual(othersBefore);
      for (const nativeId of natives) expect(JSON.stringify(out)).not.toContain(nativeId);
    });

    it("refuses another row, another seat's candidate, a stale revision or another expected original before any launch", async () => {
      const f = candidates(); const body = await reviewed(f);
      const native = f.resume(); const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
      // An ended row this snapshot saved, the other seat's candidate, and a row id the snapshot doesn't hold.
      for (const id of [f.exited.id, f.foreign[0]!.id, "01ARZ3NDEKTSV4RRFFQ69G5FAV"]) {
        const r = await request(f.reviewPath(id)); const out = await r.json() as Record<string, any>;
        expect(r.status).toBe(409);
        expect(out).toMatchObject({ ok: false, code: "history_not_candidate" });
        expect(out.message).toContain(`Choose one of: ${f.rows.map(entry => entry.id).join(", ")}.`);
        for (const nativeId of [...natives, ended]) expect(JSON.stringify(out)).not.toContain(nativeId);
        const applied = await request(f.path, f.apply(body.revision, { historySessionId: id }));
        expect(applied.status).toBe(409);
        expect(await applied.json()).toMatchObject({ ok: false, partial: true, code: "history_not_candidate", historySessionId: id });
      }
      // The revision reviewed for another candidate doesn't stand for this one.
      const otherReview = await request(f.reviewPath(f.rows[0]!.id)); expect(otherReview.status).toBe(200);
      const crossed = await request(f.path, f.apply((await otherReview.json() as { revision: string }).revision));
      expect(await crossed.json()).toMatchObject({ ok: false, partial: true, code: "selection_changed" });
      // An expected original that is another candidate's conversation, or another seat's.
      const wrongNative = await request(f.path, f.apply(body.revision, { expectedOriginal: { nodeId: f.node.id, sessionName: f.chosen.sessionName, runtime: "codex", nativeId: natives[0] } }));
      expect(await wrongNative.json()).toMatchObject({ ok: false, partial: true, code: "original_changed" });
      const wrongSeat = await request(f.path, f.apply(body.revision, { expectedOriginal: { nodeId: f.sibling.id, sessionName: f.chosen.sessionName, runtime: "codex", nativeId: natives[1] } }));
      expect(await wrongSeat.json()).toMatchObject({ ok: false, partial: true, code: "original_changed" });
      // The seat changed after the review.
      db.prepare("UPDATE nodes SET model='changed-after-review' WHERE id=?").run(f.node.id);
      const stale = await request(f.path, f.apply(body.revision));
      expect(await stale.json()).toMatchObject({ ok: false, partial: true, code: "selection_changed" });
      expect(native).not.toHaveBeenCalled(); expect(launch).not.toHaveBeenCalled();
    });

    it("spends an operation id even when its request is refused, and never dispatches a reserved one later", async () => {
      const f = candidates(); const body = await reviewed(f);
      const native = f.resume();
      // A refused request still reserved its id, so the same id with corrected input is a conflict, not a second try.
      const refused = f.apply(body.revision, { historySessionId: f.foreign[0]!.id });
      expect(await (await request(f.path, refused)).json()).toMatchObject({ ok: false, partial: true, code: "history_not_candidate" });
      const corrected = { ...f.apply(body.revision), operationId: refused.operationId };
      expect(await (await request(f.path, corrected)).json()).toMatchObject({ ok: false, partial: true, code: "operation_conflict" });
      // Refused after its checks passed (the seat's terminal was present), the same request isn't launched later under its id.
      setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "present" as const }));
      const held = f.apply(body.revision);
      expect(await (await request(f.path, held)).json()).toMatchObject({ ok: false, partial: true });
      setup.tmuxAdapter.probeSession = vi.fn(async () => ({ state: "absent" as const }));
      expect(await (await request(f.path, held)).json()).toMatchObject({ ok: false, partial: true, code: "operation_unconfirmed" });
      expect(native).not.toHaveBeenCalled();
      // A new operation id with the reviewed input resumes the named candidate, once.
      const fresh = f.apply(body.revision);
      expect(await (await request(f.path, fresh)).json()).toMatchObject({ ok: true, code: "resumed", sourceSessionId: f.chosen.id });
      expect(native).toHaveBeenCalledOnce(); expect(native.mock.calls[0]![2]).toBe(natives[1]);
    });

    it("says the saved settings match what the resume passes, and launches them", async () => {
      const f = candidates(); const body = await reviewed(f);
      expect(body.savedSettings).toEqual({ basis: "snapshot_seat_record", allMatch: true,
        model: { saved: "saved-model", applied: "saved-model", matches: true },
        effort: { saved: "medium", applied: "medium", matches: true },
        cwd: { saved: f.savedCwd, applied: f.savedCwd, matches: true },
        codexProfile: { saved: null, applied: null, matches: true } });
      const native = f.resume();
      const out = await (await request(f.path, f.apply(body.revision))).json() as Record<string, any>;
      expect(out).toMatchObject({ ok: true, code: "resumed" }); expect(out.keptModel).toBeUndefined();
      expect(native.mock.calls[0]![f.at.model]).toBe("saved-model");
      expect(native.mock.calls[0]![3]).toBe(f.savedCwd);
      expect(native.mock.calls[0]![f.at.effort]).toBe("medium");
    });

    it("says which saved settings differ, and keeps a reviewed model for this launch only without changing the seat", async () => {
      const f = candidates();
      const currentCwd = mkdtempSync(join(tmpdir(), "original-candidates-now-"));
      db.prepare("UPDATE nodes SET model='current-model', effort='high', cwd=? WHERE id=?").run(currentCwd, f.node.id);
      const plain = await reviewed(f);
      expect(plain.savedSettings).toMatchObject({ basis: "snapshot_seat_record", allMatch: false,
        model: { saved: "saved-model", applied: "current-model", matches: false },
        effort: { saved: "medium", applied: "high", matches: false },
        cwd: { saved: f.savedCwd, applied: currentCwd, matches: false },
        codexProfile: { saved: null, applied: null, matches: true } });
      const kept = await reviewed(f, "&keepModel=saved-model");
      expect(kept.settingsSource.model).toEqual({ value: "saved-model", source: "kept_for_this_launch", insteadOf: "current-model" });
      expect(kept.savedSettings.model).toEqual({ saved: "saved-model", applied: "saved-model", matches: true });
      expect(kept.revision).not.toBe(plain.revision);
      const native = f.resume();
      // Each revision binds what it reviewed: a kept model needs its own review, and its review needs the kept model.
      expect(await (await request(f.path, f.apply(plain.revision, { keepModel: "saved-model" }))).json()).toMatchObject({ ok: false, partial: true, code: "selection_changed" });
      expect(await (await request(f.path, f.apply(kept.revision))).json()).toMatchObject({ ok: false, partial: true, code: "selection_changed" });
      expect(native).not.toHaveBeenCalled();
      const out = await (await request(f.path, f.apply(kept.revision, { keepModel: "saved-model" }))).json() as Record<string, any>;
      expect(out).toMatchObject({ ok: true, code: "resumed", sourceSessionId: f.chosen.id, keptModel: { model: "saved-model", insteadOf: "current-model" } });
      expect(native.mock.calls[0]![f.at.model]).toBe("saved-model");
      expect(native.mock.calls[0]![3]).toBe(currentCwd);
      expect(native.mock.calls[0]![f.at.effort]).toBe("high");
      expect(db.prepare("SELECT model, effort, cwd FROM nodes WHERE id=?").get(f.node.id)).toEqual({ model: "current-model", effort: "high", cwd: currentCwd });
    });

    // The cwd the review says this resume applies is the one the launch passes the runtime (Codex's -C). A seat with no
    // cwd, never or no longer, resumes in ".", the daemon's own working directory, which its terminal starts in. It matches
    // by what each value resolves to: no cwd saved and none now is no change; a saved cwd cleared since is one.
    it.each([
      { runtime: "codex", saved: "none" }, { runtime: "claude-code", saved: "none" }, { runtime: "codex", saved: "cleared since" },
    ] as const)("reports the cwd a $runtime resume passes for a seat with no cwd (saved: $saved)", async ({ runtime, saved }) => {
      const cleared = saved !== "none";
      const f = candidates(runtime, cleared);
      db.prepare("UPDATE nodes SET cwd=NULL WHERE id=?").run(f.node.id);
      const body = await reviewed(f);
      const native = f.resume();
      expect(await (await request(f.path, f.apply(body.revision))).json()).toMatchObject({ ok: true, code: "resumed" });
      expect(native.mock.calls[0]![3]).toBe(".");
      expect(body.savedSettings.cwd).toEqual({ saved: f.savedCwd, applied: native.mock.calls[0]![3], matches: !cleared });
      expect(body.savedSettings.allMatch).toBe(!cleared);
    });

    it.each(["codex", "claude-code"] as const)("reports the cwd a %s resume passes for a seat with a cwd", async runtime => {
      const f = candidates(runtime); const body = await reviewed(f);
      const native = f.resume();
      expect(await (await request(f.path, f.apply(body.revision))).json()).toMatchObject({ ok: true, code: "resumed" });
      expect(native.mock.calls[0]![3]).toBe(f.savedCwd);
      expect(body.savedSettings.cwd).toEqual({ saved: f.savedCwd, applied: native.mock.calls[0]![3], matches: true });
    });

    it("refuses a kept model that names nothing, is given twice, or is sent to the ordinary review", async () => {
      const f = candidates(); const body = await reviewed(f);
      const launch = vi.spyOn(setup.restoreOrchestrator, "launchSingleNode");
      for (const extra of ["&keepModel=", "&keepModel=%20", "&keepModel=a&keepModel=b"]) expect((await request(f.reviewPath(f.chosen.id, extra))).status).toBe(400);
      expect((await request(`/api/startup/${f.rig.id}/nodes/${f.node.id}?snapshotId=${f.snapshot.id}&historySessionId=${f.chosen.id}&keepModel=saved-model`)).status).toBe(400);
      for (const keepModel of ["", "  ", 7, null]) {
        const r = await request(f.path, f.apply(body.revision, { keepModel }));
        expect(r.status).toBe(400); expect(await r.json()).toMatchObject({ ok: false, code: "invalid_request" });
      }
      expect(launch).not.toHaveBeenCalled();
    });
  });
});
