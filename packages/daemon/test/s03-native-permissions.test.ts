import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { validateNativePermissionSelection } from "../src/domain/native-permission-selection.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeCodexSandbox, observeClaudePermission, diagnoseRuntimePosture, parseClaudePermissionModes } from "../src/domain/permission-drift.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { Hono } from "hono";
import { seatRoutes } from "../src/routes/seat.js";
import { codexPostureArg } from "../src/adapters/yolo-mode.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import type { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";

// Legacy unit seams below isolate argument/store behavior. Production context
// resolution and race controls live in s03-bound-launch.test.ts.
function fakeManaged(modes: readonly string[] | null): ClaudeManagedLaunch {
  return { prepare: async (_target: unknown, mode: string) => {
    validateNativePermissionSelection("claude-code", mode, modes);
    return { configDir: "/inert/.claude", assertCurrent: () => {}, command: (args: string[]) => "claude " + args.join(" ") };
  } } as unknown as ClaudeManagedLaunch;
}
const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) if (db.open) db.close(); vi.unstubAllEnvs(); });
function fixture(runtime = "codex", file = ":memory:") {
  const db = createDb(file); opened.push(db); migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(db); const rig = rigRepo.createRig("permissions");
  const node = rigRepo.addNode(rig.id, "dev.owner", { runtime, cwd: "/inert/project" });
  const sibling = rigRepo.addNode(rig.id, "dev.sibling", { runtime, cwd: "/inert/project" });
  const registry = new SessionRegistry(db); const session = registry.registerSession(node.id, "dev-owner@permissions");
  registry.updateStatus(session.id, "running");
  registry.updateResumeToken(session.id, "native-id", "retained-history", "hook");
  const eventBus = new EventBus(db);
  const tmux = new Proxy({}, { get: (_, key) => key === "deliveryGuard" ? undefined : () => { throw new Error("No lifecycle effect permitted"); } }) as TmuxAdapter;
  const service = new SeatLifecycleService({ db, rigRepo, sessionRegistry: registry, eventBus,
    tmuxAdapter: tmux,
    runtimeAdapters: { "claude-code": { claudeManagedLaunch: fakeManaged(["default", "acceptEdits", "auto", "bypassPermissions"]) } as RuntimeAdapter } });
  const store = new NativePermissionStore(db);
  return { db, rigRepo, rig, node, sibling, registry, session, eventBus, service, store };
}
const memberRules = { allow: ["Bash(node lane.mjs *)"], deny: ["Read(./private/**)"] };
const input = (mode: string) => ({ seatRef: "dev-owner@permissions", mode, reason: "deliberate operator choice", actor: "operator@permissions" });
const lineage = (db: Database.Database) => JSON.stringify(["nodes", "sessions", "occupant_tenures", "node_startup_context"].map(t => db.prepare(`SELECT * FROM ${t}`).all()));
const binding = (nodeId = "node"): NodeBinding => ({ id: "binding", nodeId, attachmentType: "tmux", tmuxSession: "seat", tmuxWindow: null, tmuxPane: "%1", cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/inert/project" });

describe("S03 future native permission selections (offline; no native effect claim)", () => {
  it("migration 088 preserves prior launch observations and histories and applies only once", () => {
    const db = new Database(":memory:"); opened.push(db); db.pragma("foreign_keys = ON");
    migrate(db, ALL_MIGRATIONS.filter(m => !m.name.startsWith("088_")));
    const repo = new RigRepository(db); const rig = repo.createRig("upgrade");
    const node = repo.addNode(rig.id, "owner", { runtime: "codex", cwd: "/inert" });
    const registry = new SessionRegistry(db); registry.registerSession(node.id, "owner@upgrade");
    const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
    db.prepare("INSERT INTO applied_launch_observations(generation_uuid,runtime,axis,observation_state,value) VALUES (?, 'codex','sandbox','observed','workspace-write')").run(generation);
    const before = lineage(db); const prior = db.prepare("SELECT * FROM applied_launch_observations").get();
    migrate(db, ALL_MIGRATIONS); migrate(db, ALL_MIGRATIONS);
    expect(lineage(db)).toBe(before);
    expect(db.prepare("SELECT * FROM applied_launch_observations").get()).toEqual({ ...prior as object, approval_policy: null });
    expect(db.prepare("SELECT COUNT(*) n FROM schema_migrations WHERE name LIKE '088_%'").get()).toEqual({ n: 1 });
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });
  it.each(["codex", "claude-code"])("audits %s selections without changing siblings, sessions or native history", async runtime => {
    const f = fixture(runtime); const before = lineage(f.db);
    expect(await f.service.setPermissions(input("full_bypass"))).toMatchObject({ ok: true, changed: true, to: { mode: "full_bypass" } });
    expect(lineage(f.db)).toBe(before); expect(f.store.read(f.sibling.id)).toBeNull();
    const events = f.db.prepare("SELECT payload FROM events WHERE type='node.permissions_changed'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.payload)).toMatchObject({ nodeId: f.node.id, actor: input("").actor, reason: input("").reason, source: "seat_selection", effect: "future_launches_only" });
    expect(await f.service.setPermissions(input("full_bypass"))).toMatchObject({ ok: true, changed: false });
    expect(f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='node.permissions_changed'").get()).toEqual({ n: runtime === "codex" ? 2 : 1 });
    expect(await f.service.setPermissions(input("inherit"))).toMatchObject({ ok: true, changed: true, to: null });
    expect(f.store.read(f.node.id)).toBeNull(); expect(lineage(f.db)).toBe(before);
    expect(f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='node.permissions_changed'").get()).toEqual({ n: runtime === "codex" ? 3 : 2 });
  });
  it("an explicit Auto request promotes an automatic default and remains explicit under later policy", async () => {
    const f = fixture("claude-code"); f.store.recordNewTeamDefault(f.node.id);
    expect(await f.service.setPermissions(input("auto"))).toMatchObject({ ok: true, changed: true });
    expect(f.store.read(f.node.id)).toMatchObject({ mode: "auto", actor: input("auto").actor, reason: input("auto").reason });
    f.db.prepare("UPDATE nodes SET permission_policy = 'builtin:locked' WHERE id = ?").run(f.node.id);
    expect(f.store.resolve(f.node.id, "claude-code")).toMatchObject({ effectiveMode: "auto", source: "explicit" });
    expect(f.store.launchOverride(f.node.id, "claude-code").automaticPermissionFallback).toBeUndefined();
    expect(await f.service.setPermissions(input("auto"))).toMatchObject({ ok: true, changed: false });
  });

  it("rolls back the selection if the audit append fails", async () => {
    const f = fixture(); vi.spyOn(f.eventBus, "persistWithinTransaction").mockImplementation(() => { throw new Error("audit unavailable"); });
    expect(await f.service.setPermissions(input("full_bypass"))).toMatchObject({ ok: false, message: "audit unavailable" });
    expect(f.store.read(f.node.id)).toBeNull();
  });
  it("requires reason, actor and a compatible runtime/mode", async () => {
    const f = fixture();
    for (const request of [{ ...input("floor"), reason: " " }, { ...input("floor"), actor: "" }, input("auto")]) {
      expect(await f.service.setPermissions(request)).toMatchObject({ ok: false });
    }
    expect(f.store.read(f.node.id)).toBeNull();
    expect(() => validateNativePermissionSelection("pi", "full_bypass")).toThrow(/trust is separate/);
  });
  it("persists selection across DB reopen, applies explicit precedence and rejects runtime drift", async () => {
    const file = join(tmpdir(), `s03-${randomUUID()}.sqlite`); const f = fixture("codex", file);
    await f.service.setPermissions(input("full_bypass")); f.db.close();
    const db = createDb(file); opened.push(db); const store = new NativePermissionStore(db);
    expect(store.apply({ ...binding(f.node.id), launchPosture: "floor" }, "codex").launchPosture).toBe("full_bypass");
    expect(() => store.apply(binding(f.node.id), "claude-code")).toThrow(/runtime changed/);
  });
  it("keeps desired choice separate from generation-bound launch arguments and native effect", async () => {
    const f = fixture(); const tenure = f.registry.currentOccupantTenure(f.node.id)!;
    const observations = new AppliedLaunchObservationStore(f.db);
    expect(observations.recordGeneration(tenure.generationUuid, observeCodexSandbox("-s danger-full-access -a never"))).toBe(true);
    await f.service.setPermissions(input("floor"));
    const status = new SeatStatusService({ rigRepo: f.rigRepo }).getStatus(input("").seatRef);
    expect(status).toMatchObject({ ok: true, status: { permissions: { desired: { mode: "floor" }, lastLaunchArguments: { value: "danger-full-access", approvalPolicy: "never" }, nativeEffect: "unverified" } } });
    f.registry.mintOccupantTenure(f.node.id, "handover");
    expect(observations.readCurrent(f.node.id)).toBeNull();
  });
  it("does not call an unreadable selection inherit", () => {
    const f = fixture(); f.db.exec("DROP TABLE node_permission_selections");
    expect(new SeatStatusService({ rigRepo: f.rigRepo }).getStatus(input("").seatRef)).toMatchObject({ ok: true, status: { permissions: { selectionState: "unknown", nativeEffect: "unverified" } } });
    expect(() => f.store.apply(binding(f.node.id), "codex")).toThrow();
  });
  it.each([
    { sender: undefined, operator: " human@example.test ", expected: "human@example.test" },
    { sender: "real-operator", operator: " human@example.test ", expected: "real-operator" },
    { sender: "real-operator", operator: undefined, expected: "real-operator" },
  ])("real HTTP route audits header or fallback: %j", async ({ sender, operator, expected }) => {
    const f = fixture(); const app = new Hono();
    app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ rigRepo: f.rigRepo, sessionRegistry: f.registry, eventBus: f.eventBus, tmuxAdapter: {} })) c.set(key as never, value as never);
      await next();
    });
    app.route("/api/seat", seatRoutes);
    const url = "/api/seat/set-permissions/dev-owner%40permissions";
    const request = { method: "POST", body: JSON.stringify({ mode: "full_bypass", reason: "explicit choice", operator, actor: "ignored" }),
      headers: { "content-type": "application/json", ...(sender ? { "x-openrig-session": sender } : {}) } };
    const before = lineage(f.db);
    const response = await app.request(url, request);
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ok: true, changed: true });
    expect(f.store.read(f.node.id)?.actor).toBe(expected);
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.permissions_changed'").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ actor: expected, reason: "explicit choice", effect: "future_launches_only" });
    expect(lineage(f.db)).toBe(before);
  });
  it.each([
    [{ mode: "floor", reason: "choice", actor: "not-the-operator-field" }, "Sender identity is required; pass --operator <address> when running outside a managed seat."],
    [{ operator: "human@example.test", reason: "choice" }, "mode is required"],
    [{ operator: "human@example.test", mode: "floor" }, "reason is required"],
  ])("names the missing set-permissions field for %j", async (body, error) => {
    const app = new Hono(); app.route("/api/seat", seatRoutes);
    const response = await app.request("/api/seat/set-permissions/dev-owner%40permissions", {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error });
  });
  it.each(["null", "[]", "{"])("keeps malformed or non-object body %s a missing-mode error with a sender", async (body) => {
    const app = new Hono(); app.route("/api/seat", seatRoutes);
    const response = await app.request("/api/seat/set-permissions/dev-owner%40permissions", {
      method: "POST", body, headers: { "content-type": "application/json", "x-openrig-session": "operator" },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "mode is required" });
  });
  it.each(["codex", "claude-code"])("legacy restore resolves current stored selection for %s", async runtime => {
    const f = fixture(runtime); await f.service.setPermissions(input(runtime === "codex" ? "full_bypass" : "auto"));
    if (runtime === "claude-code") await f.service.setPermissions({ ...input(""), mode: undefined, rules: memberRules });
    const resume = vi.fn(async () => ({ ok: false, code: "offline", message: "stop" }));
    const ctx = { db: f.db, rigRepo: f.rigRepo, sessionRegistry: f.registry, appliedLaunchStore: new AppliedLaunchObservationStore(f.db),
      claudeResume: { canResume: () => runtime === "claude-code", resume }, codexResume: { canResume: () => runtime === "codex", resume } };
    await (RestoreOrchestrator.prototype as any).attemptResume.call(ctx, f.node.id, "seat", runtime === "codex" ? "codex_id" : "claude_id", "original", "/inert", null, "model", "floor");
    expect(resume).toHaveBeenCalledWith(...(runtime === "codex"
      ? ["seat", "codex_id", "original", "/inert", null, "full_bypass", "model", ...Array(9).fill(undefined), f.node.id]
      : ["seat", "claude_id", "original", "/inert", "floor", "model", "auto", f.node.id, undefined, undefined, undefined, undefined, undefined, undefined, memberRules,
        ...Array(6).fill(undefined), f.registry.currentOccupantTenure(f.node.id)!.generationUuid]));
  });
  it.each(["fresh", "resume", "fork"])("shared startup applies selected Claude auto on %s and keeps inherited posture separate", async path => {
    const f = fixture("claude-code"); await f.service.setPermissions(input("auto"));
    await f.service.setPermissions({ ...input(""), mode: undefined, rules: memberRules });
    const launchHarness = vi.fn(async () => ({ ok: false as const, error: "offline stop before native launch" }));
    const adapter = { runtime: "claude-code", project: async () => ({ projected: [], skipped: [], failed: [] }),
      deliverStartup: async () => ({ delivered: [], failed: [] }), launchHarness } as unknown as RuntimeAdapter;
    const orchestrator = new StartupOrchestrator({ db: f.db, sessionRegistry: f.registry, eventBus: f.eventBus, tmuxAdapter: {} as TmuxAdapter });
    await orchestrator.startNode({ rigId: f.rig.id, nodeId: f.node.id, sessionId: f.session.id,
      binding: { ...binding(f.node.id), launchPosture: "full_bypass" }, adapter, plan: { entries: [] } as never,
      resolvedStartupFiles: [], startupActions: [], isRestore: path === "resume",
      ...(path === "resume" ? { resumeToken: "retained", resumeType: "claude_id" } : {}),
      ...(path === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
    expect(launchHarness).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: "auto", launchPosture: "full_bypass", claudePermissions: memberRules }), expect.anything());
  });
});

// The adapters run their real command builders; injected transport refuses before any input.
const fsOps = { readFile: () => { throw new Error("absent fixture"); }, writeFile: () => { throw new Error("unexpected write"); }, exists: () => false, mkdirp: () => {}, copyFile: () => {} };
function refusedTransport() {
  const send = vi.fn(async () => ({ ok: false as const, message: "offline transport" }));
  return { tmux: { sendShellCommand: send, sendText: send } as unknown as TmuxAdapter, send };
}
describe("S03 selected arguments and unchanged defaults", () => {
  it.each(["fresh", "resume", "fork"])("Codex explicit full_bypass includes sandbox AND approval for %s", async path => {
    const t = refusedTransport(); const adapter = new CodexRuntimeAdapter({ tmux: t.tmux, fsOps });
    await adapter.launchHarness({ ...binding(), launchPosture: "full_bypass" }, { name: "seat",
      ...(path === "resume" ? { resumeToken: "original" } : {}),
      ...(path === "fork" ? { forkSource: { kind: "native_id" as const, value: "original" } } : {}) });
    expect(t.send.mock.calls[0]?.[1]).toContain("codex -s danger-full-access -a never");
  });
  it("Codex legacy resume uses the same explicit selection", async () => {
    const t = refusedTransport(); await new CodexResumeAdapter(t.tmux).resume("seat", "codex_id", "original", "/inert", null, "full_bypass");
    expect(t.send.mock.calls[0]?.[1]).toContain("codex -s danger-full-access -a never '-c' 'check_for_update_on_startup=false' -c 'allow_login_shell=false' resume");
  });
  it("does not widen unset, floor, named-profile or environment-only behavior", () => {
    expect(codexPostureArg("", {})).toBe(" -s workspace-write");
    expect(codexPostureArg(" -p 'custom'", {})).toBe(" -p 'custom'");
    expect(codexPostureArg("", { OPENRIG_YOLO: "1" })).toBe(" -s danger-full-access");
    expect(codexPostureArg("", { OPENRIG_YOLO: "1" }, "floor")).toBe(" -s workspace-write");
  });
  it.each(["fresh", "resume", "fork"])("Claude supported auto wins over inherited bypass on %s", async path => {
    vi.stubEnv("OPENRIG_YOLO", "1"); const t = refusedTransport();
    const adapter = new ClaudeCodeAdapter({ tmux: t.tmux, fsOps, claudeManagedLaunch: fakeManaged(["acceptEdits", "auto"]) });
    await adapter.launchHarness({ ...binding(), launchPosture: "full_bypass", permissionMode: "auto" }, { name: "seat",
      ...(path === "resume" ? { resumeToken: "original" } : {}),
      ...(path === "fork" ? { forkSource: { kind: "native_id" as const, value: "original" } } : {}) });
    const command = t.send.mock.calls[0]?.[1]; expect(command).toContain("--permission-mode auto");
    expect(command).not.toContain("skip-permissions"); expect(command).not.toContain("acceptEdits");
  });
  it.each([null, ["acceptEdits"]])("refuses unknown/unsupported Claude auto before any transport call (%j)", async modes => {
    const t = refusedTransport();
    const adapter = new ClaudeCodeAdapter({ tmux: t.tmux, fsOps, claudeManagedLaunch: fakeManaged(modes) });
    expect(await adapter.launchHarness({ ...binding(), permissionMode: "auto" }, { name: "seat" })).toMatchObject({ ok: false });
    expect(t.send).not.toHaveBeenCalled();
    expect(await new ClaudeResumeAdapter(t.tmux, { claudeManagedLaunch: fakeManaged(modes) }).resume("seat", "claude_id", "original", "/inert", "full_bypass", null, "auto", "node")).toMatchObject({ ok: false, code: "permission_selection_refused" });
    expect(t.send).not.toHaveBeenCalled();
  });
  it("Claude legacy resume sends the recorded rules with the same conversation and team hook", async () => {
    const t = refusedTransport();
    await new ClaudeResumeAdapter(t.tmux).resume("seat", "claude_id", "original", "/inert", "floor", null,
      undefined, "node", undefined, false, false, true, undefined, undefined, memberRules);
    const command = t.send.mock.calls[0]![1];
    expect(command).toContain("--resume 'original'");
    expect(command).toContain('Read(./private/**)');
    expect(command).toContain('Bash(node lane.mjs *)');
    expect(command).toContain('PreToolUse');
    expect(command.match(/--settings/g)).toHaveLength(1);
  });
  it("Claude legacy resume carries the supported explicit mode", async () => {
    const t = refusedTransport(); await new ClaudeResumeAdapter(t.tmux, { claudeManagedLaunch: fakeManaged(["auto"]) }).resume("seat", "claude_id", "original", "/inert", "full_bypass", null, "auto", "node");
    expect(t.send.mock.calls[0]?.[1]).toContain("--permission-mode auto --resume");
    expect(observeClaudePermission("--permission-mode auto")).toMatchObject({ value: "auto" });
  });
  it("separates normalized launch arguments from native enforcement and refuses missing help semantics", () => {
    for (const applied of [observeCodexSandbox("-s danger-full-access -a never"), observeClaudePermission("--permission-mode auto")]) {
      const result = diagnoseRuntimePosture({ runtime: applied.runtime, cwd: "/inert", applied, fs: {} as never });
      expect(result.enforcement).toMatchObject({ state: "unknown", expected: applied.value, effective: null, reason: "native_permission_effect_unverified" });
    }
    expect(parseClaudePermissionModes('--permission-mode <mode>  (choices: "default", "acceptEdits", "auto")')).toEqual(["default", "acceptEdits", "auto"]);
    expect(parseClaudePermissionModes("unreadable options")).toBeNull();
    expect(() => validateNativePermissionSelection("claude-code", "auto", null)).toThrow(/unavailable/);
  });
});
