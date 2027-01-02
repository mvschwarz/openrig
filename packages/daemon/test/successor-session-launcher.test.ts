import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { durableNodeExecutable } from "../src/domain/durable-node-executable.js";
import { SuccessorSessionLauncher } from "../src/domain/successor-session-launcher.js";
import { resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxOptionDefaultsApplier } from "../src/domain/tmux-option-defaults.js";
import type { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { claudePane, codexPane, type Pane } from "./fixtures/runtime-exit-pane.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { windowsScopedLaunch } from "../src/adapters/windows-scoped-launch.js";
import { claudePostureFlag } from "../src/adapters/yolo-mode.js";
import { OmpRuntimeAdapter } from "../src/adapters/omp-runtime-adapter.js";

describe("SuccessorSessionLauncher", () => {
  let db: Database.Database;
  let discoveryRepo: DiscoveryRepository;
  let createSession: ReturnType<typeof vi.fn>;
  let listPanes: ReturnType<typeof vi.fn>;
  let killSession: ReturnType<typeof vi.fn>;
  let respawnPane: ReturnType<typeof vi.fn>;
  let setRemainOnExit: ReturnType<typeof vi.fn>;
  let signalPaneProcess: ReturnType<typeof vi.fn>;
  let isPaneDead: ReturnType<typeof vi.fn>;
  let launchHarness: ReturnType<typeof vi.fn>;
  let checkReady: ReturnType<typeof vi.fn>;
  let getDefaultShell: ReturnType<typeof vi.fn>;
  let getPaneCommand: ReturnType<typeof vi.fn>;
  let getSessionEnv: ReturnType<typeof vi.fn>;
  let setSessionEnv: ReturnType<typeof vi.fn>;
  let unsetSessionEnv: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    db = createFullTestDb();
    discoveryRepo = new DiscoveryRepository(db);
    createSession = vi.fn(async () => ({ ok: true }));
    listPanes = vi.fn(async () => [{ id: "%7", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    killSession = vi.fn(async () => ({ ok: true }));
    respawnPane = vi.fn(async () => ({ ok: true }));
    setRemainOnExit = vi.fn(async () => ({ ok: true }));
    signalPaneProcess = vi.fn(async () => ({ ok: true }));
    // KI-14: default = healthy pane; the respawned pane comes up as a blank shell.
    getDefaultShell = vi.fn(async () => "/bin/zsh");
    getPaneCommand = vi.fn(async () => "zsh");
    getSessionEnv = vi.fn(async () => undefined);
    setSessionEnv = vi.fn(async () => {});
    unsetSessionEnv = vi.fn(async () => {});
    // Cutover: default = retiree exits gracefully (dead right after SIGTERM), so no forced fallback.
    isPaneDead = vi.fn(async () => true);
    // A live successor is launched via the runtime adapter (launchHarness + readiness), not left as a
    // bare shell. Default mock: launches ready with a scraped resume token.
    launchHarness = vi.fn(async () => ({ ok: true, resumeToken: "codex-thread-xyz", resumeType: "codex_id" }));
    checkReady = vi.fn(async () => ({ ready: true }));
  });

  afterEach(() => db.close());

  function fakeAdapter(runtime: string): RuntimeAdapter {
    return { runtime, launchHarness, checkReady } as unknown as RuntimeAdapter;
  }

  function launcher(tmuxOptionDefaults?: TmuxOptionDefaultsApplier): SuccessorSessionLauncher {
    const tmux = { createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, getSessionEnv, setSessionEnv, unsetSessionEnv } as unknown as TmuxAdapter;
    return new SuccessorSessionLauncher(tmux, discoveryRepo, {
      sessionEnv: { OPENRIG_HOME: "/home", HOME: "/daemon-home", CODEX_HOME: "/daemon-codex" },
      newId: () => "01ABCDEFG",
      runtimeAdapters: { codex: fakeAdapter("codex"), "claude-code": fakeAdapter("claude-code") },
      readinessTimeoutMs: 50,
      sleep: async () => {},
      exitPollMs: 1,
      exitTimeoutMs: 5,
      tmuxOptionDefaults,
    });
  }

  it.each(["ordinary", "staged"].flatMap(path => ["ready", "not-ready", "throws"].map(readiness => ({ path, readiness }))))(
    "keeps the adapter fallback warning ($path, $readiness)", async ({ path, readiness }) => {
    const warning = "Native Auto default unavailable; the earlier permission defaults were used.";
    launchHarness.mockResolvedValue({ ok: true, resumeToken: "claude-successor", resumeType: "claude_id", warnings: [warning] });
    if (readiness === "not-ready") checkReady.mockResolvedValue({ ready: false, code: "login_required", reason: "Login required" });
    if (readiness === "throws") checkReady.mockRejectedValue(new Error("readiness unavailable"));
    const earlier = "Earlier launch preparation notice";
    respawnPane.mockResolvedValue({ ok: true, warnings: [earlier] });
    createSession.mockResolvedValue({ ok: true, warnings: ["Staging session notice"] });
    const node = { id: "n", runtime: "claude-code", cwd: "/w" };
    const result = path === "ordinary"
      ? await launcher().createSuccessor({ node, departingSessionName: "a@r" })
      : await launcher().stageSuccessor({ node, canonicalSession: "a@r", stagingSession: "openrig-switch-1",
        occupantGeneration: "gen-1", onPaneCreated: () => {}, staged: { prepare: async () => [earlier] } });
    expect(result.ok).toBe(readiness === "ready");
    const notes = path === "ordinary" ? (result as { warnings?: string[] }).warnings : (result as { notes?: string[] }).notes;
    expect(notes).toEqual(path === "ordinary" ? [earlier, warning] : [earlier, warning, "Staging session notice"]);
  });

  it("uses the seat identity for guarded cutover when a detached binding shares the pane", async () => {
    db.exec(`INSERT INTO rigs (id,name) VALUES ('rig-1','rig');
      INSERT INTO nodes (id,rig_id,logical_id,runtime) VALUES ('live','rig-1','dev.live','codex'), ('old','rig-1','dev.old','codex');
      INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('b1','live','dev-live@rig','%7'), ('b2','old','dev-old@rig','%7');
      INSERT INTO sessions (id,node_id,session_name,status) VALUES ('s1','live','dev-live@rig','running'), ('s2','old','dev-old@rig','detached');`);
    expect(resolveGuardTarget(db, "%7")).toBeNull();
    expect(resolveGuardTarget(db, "live")).toMatchObject({ nodeId: "live", pane: "%7" });
    const resolveWrite = (target: string) => resolveGuardTarget(db, target)?.nodeId === "live"
      ? { ok: true } : { ok: false, code: "guard_target_unknown", message: "ambiguous target" };
    signalPaneProcess.mockImplementation(async (target: string) => resolveWrite(target));
    respawnPane.mockImplementation(async (target: string) => resolveWrite(target));
    isPaneDead.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    const tmux = { deliveryGuard: { maybeTarget: (name: string) => resolveGuardTarget(db, name) }, createSession, listPanes, killSession, respawnPane, setRemainOnExit,
      signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}) } as unknown as TmuxAdapter;
    const subject = new SuccessorSessionLauncher(tmux, discoveryRepo, { newId: () => "01ABCDEFG",
      runtimeAdapters: { codex: fakeAdapter("codex") }, sleep: async () => {}, exitPollMs: 1, exitTimeoutMs: 5 });
    const result = await subject.createSuccessor({ node: { id: "live", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-live@rig" });
    expect(result.ok).toBe(true);
    expect(signalPaneProcess).toHaveBeenCalledWith("live", "TERM");
    expect(signalPaneProcess).toHaveBeenCalledWith("live", "KILL");
    expect(respawnPane).toHaveBeenCalledWith("live", "/bin/zsh", expect.anything());
    expect(isPaneDead).toHaveBeenCalledWith("%7");
    expect(db.prepare("SELECT node_id, tmux_session, tmux_pane FROM bindings WHERE id = ?").get("b2"))
      .toEqual({ node_id: "old", tmux_session: "dev-old@rig", tmux_pane: "%7" });
    expect(db.prepare("SELECT node_id, session_name, status FROM sessions WHERE id = ?").get("s2"))
      .toEqual({ node_id: "old", session_name: "dev-old@rig", status: "detached" });
  });

  it("does not cut over when the selected pane disagrees with the managed binding", async () => {
    const tmux = { deliveryGuard: { maybeTarget: () => ({ session: "dev-live@rig", pane: "%8" }) }, listPanes,
      respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}) } as unknown as TmuxAdapter;
    const subject = new SuccessorSessionLauncher(tmux, discoveryRepo, { runtimeAdapters: { codex: fakeAdapter("codex") } });
    const result = await subject.createSuccessor({ node: { id: "live", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-live@rig" });
    expect(result).toMatchObject({ ok: false, code: "pane_unresolved", replacementStarted: false });
    expect(setRemainOnExit).not.toHaveBeenCalled();
    expect(signalPaneProcess).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
  });

  it.each([false, true])("leaves the predecessor untouched when launch preflight refuses or throws (throws: %s)", async throws => {
    const preflightLaunch = vi.fn(async () => {
      if (throws) throw new Error("preflight unavailable");
      return { ok: false as const, error: "policy conflicts with the successor" };
    });
    const runtime = { ...fakeAdapter("codex"), preflightLaunch };
    const tmux = { listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead,
      getDefaultShell, getPaneCommand, getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}) } as unknown as TmuxAdapter;
    const guarded = new SuccessorSessionLauncher(tmux, discoveryRepo, { runtimeAdapters: { codex: runtime } });
    const onReplacementStarted = vi.fn();
    const result = await guarded.createSuccessor({ node: { id: "node-1", runtime: "codex", cwd: "/w" },
      departingSessionName: "dev-impl@rig", onReplacementStarted });
    expect(result).toMatchObject({ ok: false, code: "successor_preflight_failed", replacementStarted: false });
    expect(getSessionEnv).not.toHaveBeenCalled();
    expect(signalPaneProcess).not.toHaveBeenCalled();
    expect(setRemainOnExit).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(launchHarness).not.toHaveBeenCalled();
    expect(onReplacementStarted).not.toHaveBeenCalled();
  });

  it("preflights the same binding it launches and retains an inconclusive-policy warning", async () => {
    const preflightLaunch = vi.fn(async () => ({ ok: true as const, warnings: ["policy not verified: native read timed out"] }));
    const runtime = { ...fakeAdapter("codex"), preflightLaunch };
    const tmux = { listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead,
      getDefaultShell, getPaneCommand, getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}) } as unknown as TmuxAdapter;
    const guarded = new SuccessorSessionLauncher(tmux, discoveryRepo, { runtimeAdapters: { codex: runtime } });
    signalPaneProcess.mockImplementation(async () => {
      expect(preflightLaunch).toHaveBeenCalledTimes(1);
      return { ok: true };
    });
    const result = await guarded.createSuccessor({ node: { id: "node-1", runtime: "codex", cwd: "/w",
      codexPermissions: { approval: "never", filesystem: { ":minimal": "read" } } },
      departingSessionName: "dev-impl@rig", occupantGeneration: "successor-generation" });
    expect(result).toMatchObject({ ok: true, warnings: ["policy not verified: native read timed out"] });
    expect(preflightLaunch.mock.calls[0]?.[0]).toBe(launchHarness.mock.calls[0]?.[0]);
  });

  it("revokes the staged attempt if its separate readiness probe fails", async () => {
    db.prepare("INSERT INTO rigs (id,name) VALUES ('rig-bound','bound')").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime) VALUES ('node-1','rig-bound','dev.impl','codex')").run();
    const grants = new ActivityGrantStore(db);
    const issue = (runId: string) => grants.issue({ nodeId: "node-1", generation: "reserved", issuedBy: "launch",
      run: { runId, binding: { runtime: "pi", runner: 0, pane: "%7", panePid: 101 } } });
    const first = issue("staged"), unrelated = issue("other-staged");
    launchHarness.mockResolvedValue({ ok: true, activityGrantId: first.grantId });
    checkReady.mockRejectedValue(new Error("probe unavailable"));
    expect(await launcher().createSuccessor({ node: { id: "node-1", runtime: "codex", cwd: "/w" },
      departingSessionName: "dev-impl@rig" })).toMatchObject({ ok: false, code: "successor_readiness_failed" });
    expect(grants.standing(first.grantId)).toBe("revoked");
    expect(grants.standing(unrelated.grantId)).toBe("pending");
  });

  it("carries its exact issuance to abandoned cutover cleanup without revoking another pending run", async () => {
    db.prepare("INSERT INTO rigs (id,name) VALUES ('rig-bound','bound')").run();
    db.prepare("INSERT INTO nodes (id,rig_id,logical_id,runtime) VALUES ('node-1','rig-bound','dev.impl','codex')").run();
    const grants = new ActivityGrantStore(db);
    const issue = (runId: string) => grants.issue({ nodeId: "node-1", generation: "reserved", issuedBy: "launch",
      run: { runId, binding: { runtime: "pi", runner: 0, pane: "%7", panePid: 101 } } });
    const first = issue("ready-staged"), unrelated = issue("other-staged");
    launchHarness.mockResolvedValue({ ok: true, activityGrantId: first.grantId });
    const subject = launcher();
    const result = await subject.createSuccessor({ node: { id: "node-1", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
    expect(result).toMatchObject({ ok: true, activityGrantId: first.grantId });
    if (!result.ok) throw new Error("successor did not start");
    await subject.cleanup(result.tmuxSession, result.discoveredId, result.activityGrantId);
    expect(grants.standing(first.grantId)).toBe("revoked");
    expect(grants.standing(unrelated.grantId)).toBe("pending");
  });

  it("the successor's respawned pane gets the seat's declared env, and the declared names are recorded", async () => {
    getSessionEnv.mockImplementation(async (_session, key: string) => key === "OPENRIG_SEAT_ENV_KEYS" ? "OLD" : "previous");
    const res = await launcher().createSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w", seatEnv: { MODE: "fast", REGION: "eu" } },
      departingSessionName: "dev-impl@rig",
    });
    expect(res.ok).toBe(true);
    const opts = respawnPane.mock.calls[0]![2];
    expect(opts.env).toMatchObject({ MODE: "fast", REGION: "eu", OPENRIG_SEAT_ENV_KEYS: "MODE,REGION", OPENRIG_NODE_ID: "node-1" });
    expect(opts.seatEnvironment).toEqual({
      pendingKeys: "OLD,MODE,REGION",
      set: { MODE: "fast", REGION: "eu", OPENRIG_SEAT_ENV_KEYS: "MODE,REGION" },
      remove: ["OLD"],
    });
  });

  it.each(["codex", "claude-code"])("a selected %s plugin keeps its interpreter on handover", async runtime => {
    const res = await launcher().createSuccessor({
      node: { id: "node-1", runtime, cwd: "/w", seatProjectDir: "/w" }, departingSessionName: "dev-impl@rig",
    });
    expect(res.ok).toBe(true);
    expect(respawnPane.mock.calls[0]![2].env).toMatchObject({ OPENRIG_NODE: durableNodeExecutable() });
  });

  it("a seat that declares no env clears its managed list including a tracked one-off key", async () => {
    const values: Record<string, string | undefined> = { OPENRIG_SEAT_ENV_KEYS: "OLD,ADDED,ONE_OFF_ONLY", OLD: "before", ADDED: "from partial write" };
    getSessionEnv.mockImplementation(async (_session, key: string) => values[key]);
    await launcher().createSuccessor({ node: { id: "node-1", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
    expect(respawnPane.mock.calls[0]![2].seatEnvironment).toEqual({ set: { OPENRIG_SEAT_ENV_KEYS: "" }, remove: ["OLD", "ADDED", "ONE_OFF_ONLY"] });
  });

  it("hands over with a warning and no removals when the managed environment cannot be read", async () => {
    getSessionEnv.mockRejectedValue(new Error("tmux read failed"));
    const res = await launcher().createSuccessor({ node: { id: "node-1", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
    expect(res).toMatchObject({ ok: true, warnings: [expect.stringMatching(/dev-impl@rig.*dropped environment keys may remain/)] });
    expect(signalPaneProcess).toHaveBeenCalled();
    expect(respawnPane.mock.calls[0]![2].seatEnvironment).toEqual({ set: {}, remove: [] });
  });

  it("a handover carries the member's permission policy forward, not just the launch's folder vars", async () => {
    // SEAT_FOLDER_ENV_NAMES includes OPENRIG_PERMISSION_POLICY, and recordSeatFolderEnvInSession
    // unsets any name the launch env omits - so createSuccessor must carry the policy, or a handover clears it.
    const res = await launcher().createSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w", permissionPolicy: "builtin:locked" },
      departingSessionName: "dev-impl@rig",
    });
    expect(res.ok).toBe(true);
    expect(respawnPane.mock.calls[0]![2].env).toMatchObject({ OPENRIG_PERMISSION_POLICY: "builtin:locked" });
    expect(setSessionEnv).toHaveBeenCalledWith("dev-impl@rig", "OPENRIG_PERMISSION_POLICY", "builtin:locked");
    expect(unsetSessionEnv).not.toHaveBeenCalledWith("dev-impl@rig", "OPENRIG_PERMISSION_POLICY");
  });

  it("a staged runtime-switch successor's env carries the member's permission policy too", async () => {
    const res = await launcher().stageSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w", permissionPolicy: "builtin:locked" },
      canonicalSession: "dev-impl@rig", stagingSession: "openrig-switch-1", occupantGeneration: "gen-1",
      onPaneCreated: () => {}, staged: { prepare: async () => [] },
    });
    expect(res.ok).toBe(true);
    expect(createSession.mock.calls[0]![2]).toMatchObject({ OPENRIG_PERMISSION_POLICY: "builtin:locked" });
  });

  it("a handover carries the member's logical ID forward too - the scoped tmux launch clears env, so it cannot rely on inheriting it", async () => {
    const res = await launcher().createSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w", logicalId: "dev1-impl" },
      departingSessionName: "dev-impl@rig",
    });
    expect(res.ok).toBe(true);
    expect(respawnPane.mock.calls[0]![2].env).toMatchObject({ OPENRIG_AGENT_LOGICAL_ID: "dev1-impl" });
  });

  it("a staged runtime-switch successor's env carries the member's logical ID too", async () => {
    const res = await launcher().stageSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w", logicalId: "dev1-impl" },
      canonicalSession: "dev-impl@rig", stagingSession: "openrig-switch-1", occupantGeneration: "gen-1",
      onPaneCreated: () => {}, staged: { prepare: async () => [] },
    });
    expect(res.ok).toBe(true);
    expect(createSession.mock.calls[0]![2]).toMatchObject({ OPENRIG_AGENT_LOGICAL_ID: "dev1-impl" });
  });

  it("MONEY PROOF (0.5.2-07): the successor's launch binding carries the SPEC-pinned model, not the runtime default", async () => {
    // Boot cheap → hand over → the successor LAUNCH must carry the spec's model. The adapter emits
    // -m/--model from binding.model (51-07 A1); this pins that the handover FEEDS it the spec model.
    // Absent = the founder-designed topology silently drifts from its spec at every handover.
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher().createSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w", model: "gpt-5.4-cheap" },
      departingSessionName: "dev-impl@rig",
    });
    expect(res.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const binding = launchHarness.mock.calls[0]![0] as { model?: string };
    expect(binding.model).toBe("gpt-5.4-cheap");
  });

  it("the successor carries the resolved kernel operational default", async () => {
    const res = await launcher().createSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w", kernelAuthority: true, launchPosture: "full_bypass" },
      departingSessionName: "dev-impl@kernel",
    });
    expect(res.ok).toBe(true);
    expect(launchHarness.mock.calls[0]![0]).toMatchObject({ kernelAuthority: true, launchPosture: "full_bypass" });
  });

  it("the successor keeps the saved non-interruptive rig choice", async () => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher().createSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w", nonInterruptive: true, launchPosture: "full_bypass" },
      departingSessionName: "dev-impl@rig",
    });
    expect(res.ok).toBe(true);
    expect(launchHarness.mock.calls[0]![0]).toMatchObject({ nonInterruptive: true, launchPosture: "full_bypass" });
  });

  it("#75: the successor's launch binding carries the configured effort", async () => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    const res = await launcher().createSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w", effort: "high" },
      departingSessionName: "dev-impl@rig",
    });
    expect(res.ok).toBe(true);
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const binding = launchHarness.mock.calls[0]![0] as { effort?: string };
    expect(binding.effort).toBe("high");
  });

  it("CUTOVER: terminates the retiree then respawns (no -k) into the DEPARTING pane (preserved name, same pane id)", async () => {
    // A SEAT = one durable tmux session; the successor takes over the retiree's EXACT pane so native
    // scrollback survives. The retiree is terminated IN PLACE first (remain-on-exit → graceful SIGTERM),
    // then respawn-pane WITHOUT -k reuses the dead pane (respawn -k would CLEAR scrollback). No fresh
    // new-session, no -h shuffle: the canonical session name is preserved and the pane id is unchanged.
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);

    const res = await launcher().createSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w" },
      departingSessionName: "dev-impl@rig",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected ok");

    // No fresh session — the retiree's pane is reused in place.
    expect(createSession).not.toHaveBeenCalled();
    // The DEPARTING session's pane is resolved (to take it over), then respawned in place.
    expect(listPanes).toHaveBeenCalledWith("dev-impl@rig");
    expect(respawnPane).toHaveBeenCalledTimes(1);
    const [paneTarget, command, opts] = respawnPane.mock.calls[0]!;
    expect(paneTarget).toBe("%42");
    // KI-14: EXPLICIT blank shell — an undefined command re-runs the pane's creation command,
    // which on adopted panes is a full `codex … resume <old-token>` invocation.
    expect(command).toBe("/bin/zsh");
    expect(opts).toMatchObject({ cwd: "/w" });
    // Identity env carries the PRESERVED canonical session name (never a -h successor name) + the
    // daemon session env (self-identify + activity report like a launched seat).
    expect(opts.env).toMatchObject({
      OPENRIG_NODE_ID: "node-1",
      OPENRIG_SESSION_NAME: "dev-impl@rig",
      OPENRIG_RUNTIME: "codex",
      OPENRIG_HOME: "/home",
      HOME: "/daemon-home",
      CODEX_HOME: "/daemon-codex",
    });

    // Retiree terminated IN PLACE before the respawn: remain-on-exit set, then GRACEFUL SIGTERM; the
    // pane went dead on the first probe, so NO forced KILL. respawn happens only after the pane is dead.
    expect(setRemainOnExit).toHaveBeenCalledWith("%42", true);
    expect(signalPaneProcess).toHaveBeenCalledWith("%42", "TERM");
    expect(signalPaneProcess).not.toHaveBeenCalledWith("%42", "KILL");
    expect(setRemainOnExit.mock.invocationCallOrder[0]!).toBeLessThan(signalPaneProcess.mock.invocationCallOrder[0]!);
    expect(respawnPane.mock.invocationCallOrder[0]!).toBeGreaterThan(signalPaneProcess.mock.invocationCallOrder[0]!);

    // launchHarness drives the harness into the SAME preserved session/pane; readiness ran; the
    // launch resume token is captured + returned (persisted at commit by the composer, never here).
    expect(launchHarness).toHaveBeenCalledTimes(1);
    const [binding, launchOpts] = launchHarness.mock.calls[0]!;
    expect(binding).toMatchObject({ tmuxSession: "dev-impl@rig", tmuxPane: "%42", cwd: "/w" });
    expect(launchOpts).toMatchObject({ name: "dev-impl@rig" });
    expect(checkReady).toHaveBeenCalled();
    expect(res.resumeToken).toBe("codex-thread-xyz");
    expect(res.resumeType).toBe("codex_id");
    expect(res.tmuxSession).toBe("dev-impl@rig");
    expect(res.tmuxPane).toBe("%42");
    // Order: resolve departing pane → terminate → respawn in place → launch the harness into it.
    expect(respawnPane.mock.invocationCallOrder[0]!).toBeGreaterThan(listPanes.mock.invocationCallOrder[0]!);
    expect(launchHarness.mock.invocationCallOrder[0]!).toBeGreaterThan(respawnPane.mock.invocationCallOrder[0]!);

    // Recorded as an ACTIVE, UNMANAGED discovery candidate on the PRESERVED name (commit rebinds to it);
    // no binding/session rows are created here — the commit is the sole rebind.
    const row = discoveryRepo.getDiscoveredSession(res.discoveredId);
    expect(row).toMatchObject({ tmuxSession: "dev-impl@rig", tmuxPane: "%42", status: "active", claimedNodeId: null });
    expect(db.prepare("SELECT COUNT(*) AS n FROM bindings").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  it("carries the supplied generation exactly and never lets ambient session env override it", async () => {
    const tmux = { createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}) } as unknown as TmuxAdapter;
    const subject = new SuccessorSessionLauncher(tmux, discoveryRepo, {
      sessionEnv: { OPENRIG_OCCUPANT_GENERATION: "stale-ambient-generation" },
      newId: () => "01ABCDEFG",
      runtimeAdapters: { codex: fakeAdapter("codex") },
      readinessTimeoutMs: 50,
      sleep: async () => {},
      exitPollMs: 1,
      exitTimeoutMs: 5,
    });

    const result = await subject.createSuccessor({
      node: { id: "node-1", runtime: "codex", cwd: "/w" },
      departingSessionName: "dev-impl@rig",
      occupantGeneration: "reserved-generation",
    });

    expect(result.ok).toBe(true);
    expect(respawnPane.mock.calls[0]![2]!.env.OPENRIG_OCCUPANT_GENERATION).toBe("reserved-generation");
  });

  it("CUTOVER forced fallback: retiree survives graceful SIGTERM → bounded SIGKILL, then respawns", async () => {
    listPanes.mockResolvedValue([{ id: "%42", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
    // The pane stays live through the graceful window; only the forced KILL makes it dead.
    let killed = false;
    signalPaneProcess.mockImplementation(async (_p: string, sig: string) => { if (sig === "KILL") killed = true; return { ok: true }; });
    isPaneDead.mockImplementation(async () => killed);

    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-impl@rig" });

    expect(res.ok).toBe(true);
    expect(signalPaneProcess).toHaveBeenCalledWith("%42", "TERM");
    expect(signalPaneProcess).toHaveBeenCalledWith("%42", "KILL"); // graceful failed → forced fallback
    expect(respawnPane).toHaveBeenCalledTimes(1); // respawn only after the pane died (post-KILL)
    expect(launchHarness).toHaveBeenCalledTimes(1);
  });

  describe("#3901: the retiree exits through its own shutdown before its pane is retired", () => {
    function cutover(pane: Pane): SuccessorSessionLauncher {
      pane.session = "dev-impl@rig";
      listPanes.mockResolvedValue([{ id: "%1", index: 0, cwd: "/w", width: 80, height: 24, active: true }]);
      const measured = pane.tmux();
      const tmux = { ...measured, createSession, listPanes, killSession, getDefaultShell, getPaneCommand,
        respawnPane: vi.fn(async (...args: unknown[]) => { pane.effects.push("respawn"); return respawnPane(...args); }) } as unknown as TmuxAdapter;
      return new SuccessorSessionLauncher(tmux, discoveryRepo, { newId: () => "01ABCDEFG",
        runtimeAdapters: { codex: fakeAdapter("codex"), "claude-code": fakeAdapter("claude-code") },
        readinessTimeoutMs: 50, sleep: async () => {}, exitPollMs: 1, exitTimeoutMs: 5, listProcesses: pane.list });
    }

    it("a Claude Code retiree in a shell-backed pane gets TERM itself (not its shell) and is reported graceful", async () => {
      const pane = claudePane();
      const res = await cutover(pane).createSuccessor({ node: { id: "node-1", runtime: "claude-code", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
      expect(res).toMatchObject({ ok: true, retireeExit: "graceful", retireeExitDetail: expect.stringMatching(/^Claude Code exited on TERM in /) });
      // The shell, left at its prompt, is ended only after Claude Code has exited; the respawn needs the pane dead.
      expect(pane.effects).toEqual(["remain-on-exit", "TERM 200", "root HUP", "respawn"]);
    });

    it("a Codex retiree at an empty input box exits through /exit and is reported graceful", async () => {
      const pane = codexPane();
      const res = await cutover(pane).createSuccessor({ node: { id: "node-1", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
      expect(res).toMatchObject({ ok: true, retireeExit: "graceful", retireeExitDetail: expect.stringMatching(/^Codex exited through \/exit in /) });
      expect(pane.effects).toEqual(["remain-on-exit", "type /exit (keys)", "keys Enter", "root HUP", "respawn"]);
    });

    it("an unresponsive retiree is killed at the end of the window and reported forced, before the respawn", async () => {
      const pane = claudePane();
      pane.runtimeIgnores.add("TERM");
      const res = await cutover(pane).createSuccessor({ node: { id: "node-1", runtime: "claude-code", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
      expect(res).toMatchObject({ ok: true, retireeExit: "forced", retireeExitDetail: "Claude Code didn't exit within 0.0 s of TERM and was killed." });
      expect(pane.effects).toEqual(["remain-on-exit", "TERM 200", "KILL 200", "root HUP", "respawn"]);
    });

    // X-F5: a check that can't be made never fails a handover. Only an agent seen running after its KILL does.
    it("a retiree whose exit can't be checked after TERM (the process table unreadable) is stopped at the pane, reported forced, and the handover goes on", async () => {
      const pane = claudePane();
      const rows = pane.list.getMockImplementation()!;
      pane.list.mockImplementation(async () => { if (pane.effects.includes("TERM 200")) throw new Error("table unreadable"); return rows(); });
      const res = await cutover(pane).createSuccessor({ node: { id: "node-1", runtime: "claude-code", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
      expect(res).toMatchObject({ ok: true, retireeExit: "forced", retireeExitDetail: expect.stringMatching(/^Claude Code was sent TERM, but its exit couldn't be checked/) });
      expect(pane.effects).toEqual(["remain-on-exit", "TERM 200", "refused KILL 200", "root TERM", "root KILL", "respawn"]);
    });

    it("a retiree seen still running after its KILL fails the handover before the respawn", async () => {
      const pane = claudePane();
      pane.runtimeIgnores.add("TERM");
      pane.runtimeIgnores.add("KILL");
      const res = await cutover(pane).createSuccessor({ node: { id: "node-1", runtime: "claude-code", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
      expect(res).toMatchObject({ ok: false, code: "retiree_not_terminated", replacementStarted: false });
      expect(pane.effects).not.toContain("respawn");
    });

    // X-F4: the pane's terminal is read as the pane is resolved, and every cutover effect is held to it.
    it("a pane that is another server's by the time of the retiree's TERM is left alone, and the handover stops before the respawn", async () => {
      const pane = claudePane();
      pane.beforeRuntimeEffect = () => { pane.server = { pid: "4001", start: "1764061290" }; };
      const res = await cutover(pane).createSuccessor({ node: { id: "node-1", runtime: "claude-code", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
      expect(res).toMatchObject({ ok: false, code: "guard_target_changed", step: "create_successor", replacementStarted: false });
      expect(pane.effects).toEqual(["remain-on-exit", "refused TERM 200"]);
    });

    it("a pane no longer in the departing session when it is resolved gets no cutover at all", async () => {
      const pane = claudePane();
      const launcher = cutover(pane);
      pane.session = "someone-else";
      const res = await launcher.createSuccessor({ node: { id: "node-1", runtime: "claude-code", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
      expect(res).toMatchObject({ ok: false, code: "pane_unresolved", step: "resolve_pane", replacementStarted: false });
      expect(pane.effects).toEqual([]);
    });
  });

  it("#3253: a handover chooses its path before the retiree is signalled, and a limit never stops it after that", async () => {
    const order: string[] = [];
    const notice = { state: "not_applied", kind: "unsupported", reason: "not Linux", retryable: false, requested: { tasksMax: 256 } };
    const seatProcessLimitsRecoveryPlan = vi.fn(async (nodeId: string) => { order.push("plan"); return nodeId === "n" ? notice : null; });
    const signal = vi.fn(async (...a: unknown[]) => { order.push("signal"); return (signalPaneProcess as any)(...a); });
    // the respawn goes ahead without the limit, with the warning (the adapter's recovery mode), never a refusal
    const respawn = vi.fn(async (...a: unknown[]) => ({ ...(await (respawnPane as any)(...a)), processLimits: notice,
      warnings: ["process_limits requested, not applied: …"] }));
    const tmux = { createSession, listPanes, killSession, respawnPane: respawn, setRemainOnExit, signalPaneProcess: signal, isPaneDead,
      getDefaultShell, getPaneCommand, getSessionEnv, seatProcessLimitsRecoveryPlan } as unknown as TmuxAdapter;
    const l = new SuccessorSessionLauncher(tmux, discoveryRepo, {
      sessionEnv: { OPENRIG_HOME: "/home" }, newId: () => "01ABCDEFG", runtimeAdapters: { codex: fakeAdapter("codex") },
      readinessTimeoutMs: 50, sleep: async () => {}, exitPollMs: 1, exitTimeoutMs: 5,
    });
    const res = await l.createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: true, processLimits: notice });  // the structured warning reaches the caller
    expect(order[0]).toBe("plan");
    expect(respawn).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ processLimitsMode: "recovery" }));
  });

  it("#3253: readiness failure after a respawn without the limit forwards the notice", async () => {
    const notice = { state: "not_applied", kind: "unverified", reason: "the user manager timed out", retryable: true, requested: { tasksMax: 256 } };
    respawnPane.mockResolvedValue({ ok: true, processLimits: notice });
    checkReady.mockResolvedValue({ ready: false, reason: "harness not interactive" });
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: false, step: "start_agent", successorLaunched: true, processLimits: notice });
  });

  it("#3915: a readiness failure after an unreadable environment marker keeps the warnings already raised", async () => {
    getSessionEnv.mockRejectedValue(new Error("tmux read failed"));
    respawnPane.mockResolvedValue({ ok: true, warnings: ["Could not reconcile EXTRA for %7 before respawn."] });
    checkReady.mockResolvedValue({ ready: false, reason: "harness not interactive" });
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: false, step: "start_agent", successorLaunched: true, warnings: [
      expect.stringMatching(/a@r.*dropped environment keys may remain/), "Could not reconcile EXTRA for %7 before respawn."] });
  });

  it("#3253: the staged successor (provider switch) is created in recovery mode and carries the notice, also when it fails", async () => {
    const notice = { state: "not_applied", kind: "unverified", reason: "the user manager timed out", retryable: true, requested: { tasksMax: 256 } };
    const line = "process_limits requested, not applied: the user manager timed out";
    createSession.mockResolvedValue({ ok: true, processLimits: notice, warnings: [line] });
    const stage = () => launcher().stageSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, canonicalSession: "a@r",
      stagingSession: "openrig-switch-1", occupantGeneration: "gen-1", onPaneCreated: () => {}, staged: { prepare: async () => [] } });
    const res = await stage();
    expect(createSession).toHaveBeenCalledWith("openrig-switch-1", "/w", expect.anything(), { processLimitsMode: "recovery" });
    expect(res).toMatchObject({ ok: true, processLimits: notice });
    expect((res as { notes?: string[] }).notes).toContain(line);

    checkReady.mockResolvedValue({ ready: false, reason: "harness not interactive" });
    expect(await stage()).toMatchObject({ ok: false, processLimits: notice });
    // a step after the create that throws keeps it too
    listPanes.mockRejectedValueOnce(new Error("lost server"));
    expect(await stage()).toMatchObject({ ok: false, code: "successor_launch_failed", processLimits: notice });
  });

  it("retiree NEVER exits (survives TERM and KILL) → structured retiree_not_terminated, NO respawn (never clobber a live retiree)", async () => {
    isPaneDead.mockResolvedValue(false); // never becomes dead
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: false, step: "create_successor", code: "retiree_not_terminated" });
    expect(signalPaneProcess).toHaveBeenCalledWith("%7", "TERM");
    expect(signalPaneProcess).toHaveBeenCalledWith("%7", "KILL");
    // The pane never died → we NEVER respawn (respawn over a live retiree would fail/clobber) and never launch.
    expect(respawnPane).not.toHaveBeenCalled();
    expect(launchHarness).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("preserves structured tmux failures when process/pane truth cannot prove cutover", async () => {
    setRemainOnExit.mockResolvedValue({ ok: false, code: "option_failed", message: "remain rejected" });
    signalPaneProcess.mockImplementation(async (_pane: string, signal: string) => ({
      ok: false,
      code: "signal_failed",
      message: `${signal} rejected`,
    }));
    isPaneDead.mockResolvedValue(false);

    const result = await launcher().createSuccessor({
      node: { id: "n", runtime: "codex", cwd: "/w" },
      departingSessionName: "a@r",
    });

    expect(result).toMatchObject({ ok: false, code: "retiree_not_terminated", replacementStarted: false });
    expect((result as { message: string }).message).toContain("remain-on-exit: remain rejected");
    expect((result as { message: string }).message).toContain("TERM: TERM rejected");
    expect((result as { message: string }).message).toContain("KILL: KILL rejected");
  });

  it("marks physical replacement before respawn when remain-on-exit fails but TERM removes the pane", async () => {
    const replacementStarted = vi.fn();
    setRemainOnExit.mockResolvedValue({ ok: false, code: "unknown", message: "option rejected" });
    signalPaneProcess.mockResolvedValue({ ok: true });
    isPaneDead.mockResolvedValue(true); // production adapter: a known-missing pane proves the retiree is gone
    respawnPane.mockResolvedValue({ ok: false, code: "session_not_found", message: "can't find pane" });

    const result = await launcher().createSuccessor({
      node: { id: "n", runtime: "codex", cwd: "/w" },
      departingSessionName: "a@r",
      onReplacementStarted: replacementStarted,
    });

    expect(result).toMatchObject({ ok: false, replacementStarted: true });
    expect(replacementStarted).toHaveBeenCalledTimes(1);
    expect(replacementStarted.mock.invocationCallOrder[0]!).toBeLessThan(respawnPane.mock.invocationCallOrder[0]!);
  });

  it("UNWIND INVARIANT: a failed successor launch NEVER kills the retiree's preserved session — it stays re-wakeable from its session file", async () => {
    // The new safety invariant (cutover): the retiree exits in place; its provider session file is the
    // durable wake target. So when the successor's launch/readiness FAILS after the respawn, unwind must
    // NOT killSession the preserved seat (that would destroy the recoverable state) — it returns a
    // structured start_agent failure and leaves the re-wakeable shell in the pane.
    launchHarness.mockResolvedValue({ ok: false, error: "codex binary not found" });

    const res = await launcher().createSuccessor({
      node: { id: "n", runtime: "codex", cwd: "/w" },
      departingSessionName: "dev-impl@rig",
    });

    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_launch_failed" });
    expect((res as { message: string }).message).toContain("codex binary not found");
    // #2985: the launch itself failed, so no successor was sent into the pane.
    expect(res).not.toHaveProperty("successorLaunched");
    // The preserved seat's session is NEVER killed on unwind (retiree state stays recoverable).
    expect(killSession).not.toHaveBeenCalled();
    // No discovery candidate was committed for a failed successor.
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("#5222: respawns the default shell as a login shell, as a fresh pane starts it, so it reads the same startup files", async () => {
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(res.ok).toBe(true);
    expect(respawnPane).toHaveBeenCalledTimes(1);
    // The command stays the explicit default shell (KI-14); the option starts it with -l.
    expect(respawnPane).toHaveBeenCalledWith("%7", "/bin/zsh", expect.objectContaining({ loginShell: true, processLimitsMode: "recovery" }));
  });

  it("#5222: a successor whose runner never reports ready fails with what its pane printed, not only the timeout", async () => {
    // The real OMP adapter: it types the runner's launch into the pane, then waits for the runner's state for this launch.
    // The pane's shell can't find `node`, so the runner never starts and never writes it.
    const files: Record<string, string> = {};
    const fsOps = {
      readFile: (p: string) => { if (!(p in files)) throw new Error(`ENOENT: ${p}`); return files[p]!; },
      writeFile: (p: string, c: string) => { files[p] = c; },
      exists: (p: string) => p in files,
      mkdirp: () => {},
      listFiles: () => [],
    };
    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const capturePaneContent = vi.fn(async () => "$ /bin/sh '/tmp/launch'\nenv: 'node': No such file or directory\n$ \n");
    const tmux = { createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand,
      getSessionEnv, setSessionEnv, unsetSessionEnv, sendShellCommand, capturePaneContent } as unknown as TmuxAdapter;
    const omp = new OmpRuntimeAdapter({ tmux, fsOps, stateRoot: "/state/omp", runnerEntryPath: "/dist/pi-runner.js", sleep: async () => {} });
    const subject = new SuccessorSessionLauncher(tmux, discoveryRepo, { runtimeAdapters: { omp }, sleep: async () => {}, exitPollMs: 1, exitTimeoutMs: 5 });

    const res = await subject.createSuccessor({ node: { id: "n", runtime: "omp", cwd: "/w" }, departingSessionName: "a@r" });

    expect(sendShellCommand).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_launch_failed", replacementStarted: true });
    expect((res as { message: string }).message).toBe("Successor harness launch failed: omp launch: timed out waiting for the runner to report ready. "
      + `The pane's last lines: "$ /bin/sh '/tmp/launch'" / "env: 'node': No such file or directory" / "$".`);
    // The pane read is the successor's own.
    expect(capturePaneContent).toHaveBeenCalledWith("%7", 40, { joinWrappedLines: true });
    expect(killSession).not.toHaveBeenCalled();
  });

  it("readiness timeout → structured start_agent failure, preserved seat NOT killed, no candidate", async () => {
    checkReady.mockResolvedValue({ ready: false, reason: "harness not interactive" });
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_not_ready" });
    // #2985: the harness launch was sent and only readiness failed: the successor may still come up in this pane.
    expect(res).toMatchObject({ replacementStarted: true, successorLaunched: true, tmuxPane: "%7" });
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  describe("readiness deadline", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
    });

    afterEach(() => vi.useRealTimers());

    function timedLauncher(timeoutMs?: number, readinessSettings?: Pick<SettingsStore, "resolveOne">): SuccessorSessionLauncher {
      const tmux = { createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}) } as unknown as TmuxAdapter;
      return new SuccessorSessionLauncher(tmux, discoveryRepo, {
        runtimeAdapters: { codex: fakeAdapter("codex") },
        readinessTimeoutMs: timeoutMs ?? (readinessSettings ? undefined : 30_000),
        readinessSettings,
        sleep: async (ms) => { vi.setSystemTime(Date.now() + ms); },
      });
    }

    it("OPR.0.7.0.9 (K2): the seat's launch additions reach the successor's launch, fresh and fork", async () => {
      checkReady.mockImplementation(async () => ({ ready: true }));
      const launchAdditions = { agent: "openrig:reviewer", appendSystemPromptFile: "/seat/additions/system-prompt.md", pluginDirs: [],
        pluginChannels: ["plugin:example-channel@example"] }; // #2044: a seat's plugin channels travel with the rest
      for (const forkSource of [undefined, { kind: "native_id" as const, value: "parent-1" }]) {
        launchHarness.mockClear();
        const res = await timedLauncher().createSuccessor({
          node: { id: "n", runtime: "codex", cwd: "/w", launchAdditions }, departingSessionName: "a@r", ...(forkSource ? { forkSource } : {}),
        });
        expect(res.ok).toBe(true);
        const [binding, opts] = launchHarness.mock.calls[0]! as [{ launchAdditions?: unknown }, { forkSource?: unknown }];
        expect(binding.launchAdditions).toEqual(launchAdditions);
        expect(opts.forkSource).toEqual(forkSource);
      }
    });

    it("uses the configured window for successor readiness", async () => {
      checkReady.mockImplementation(async () => ({ ready: Date.now() >= 40_000 }));
      const readinessSettings = {
        resolveOne: () => ({ value: 45, source: "file", defaultValue: 30 }),
      } as unknown as Pick<SettingsStore, "resolveOne">;

      const res = await timedLauncher(undefined, readinessSettings).createSuccessor({
        node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r",
      });

      expect(res.ok).toBe(true);
      expect(Date.now()).toBe(45_000);
    });

    it("falls back to the 30-second window with a warning when the settings read throws", async () => {
      checkReady.mockImplementation(async () => ({ ready: Date.now() >= 20_000 }));
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const readinessSettings = {
        resolveOne: () => { throw new Error("config.json is not valid JSON"); },
      } as unknown as Pick<SettingsStore, "resolveOne">;

      try {
        const res = await timedLauncher(undefined, readinessSettings).createSuccessor({
          node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r",
        });

        expect(res.ok).toBe(true);
        expect(Date.now()).toBe(30_000);
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining("falling back to 30s default"));
      } finally {
        stderr.mockRestore();
      }
    });

    it("accepts a successor ready after 20 seconds within the 30-second allowance", async () => {
      checkReady.mockImplementation(async () => ({ ready: Date.now() >= 20_000 }));

      const res = await timedLauncher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });

      expect(res.ok).toBe(true);
      expect(Date.now()).toBe(30_000);
      expect(discoveryRepo.listDiscovered()).toHaveLength(1);
      expect(killSession).not.toHaveBeenCalled();
    });

    it("waits the full allowance and reports the deadline probe's reason when never ready", async () => {
      const probeTimes: number[] = [];
      checkReady.mockImplementation(async () => {
        probeTimes.push(Date.now());
        return { ready: false, reason: Date.now() < 30_000 ? "starting" : "still starting at deadline" };
      });

      const res = await timedLauncher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });

      expect(Date.now()).toBe(30_000);
      expect(probeTimes).toEqual([0, 1000, 3000, 7000, 15_000, 30_000]);
      expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_not_ready", message: "Successor did not become a ready agent: readiness timeout after 30s: still starting at deadline" });
      expect(discoveryRepo.listDiscovered()).toHaveLength(0);
      expect(killSession).not.toHaveBeenCalled();
    });

    it("uses the remaining time when the allowance is shorter than the initial delay", async () => {
      const probeTimes: number[] = [];
      checkReady.mockImplementation(async () => {
        probeTimes.push(Date.now());
        return { ready: Date.now() >= 250 };
      });

      const res = await timedLauncher(500).createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });

      expect(res.ok).toBe(true);
      expect(Date.now()).toBe(500);
      expect(probeTimes).toEqual([0, 500]);
    });

    it("preserves an attention blocker first observed at the deadline", async () => {
      checkReady.mockImplementation(async () => Date.now() < 30_000
        ? { ready: false, reason: "starting" }
        : { ready: false, code: "trust_gate", reason: "trust prompt" });

      const res = await timedLauncher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });

      expect(Date.now()).toBe(30_000);
      expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_attention_required", message: "Successor did not become a ready agent: trust prompt" });
      expect(discoveryRepo.listDiscovered()).toHaveLength(0);
      expect(killSession).not.toHaveBeenCalled();
    });

    // #5222: the successor's pane is a login shell, which runs its profile before the launch line is typed. A profile that
    // reads the terminal can take that line as its answer, and nothing the check reads before typing tells those apart, so
    // an inline launch (no launch script left to say more) that never became ready names that, beside what the pane showed.
    it("an inline launch that never became ready names a login profile reading the terminal as a possible cause", async () => {
      const capturePaneContent = vi.fn(async () => "Continue? \nready$ \n");
      const tmux = { createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand,
        getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}), stagedLaunchUnread: vi.fn(() => false), capturePaneContent } as unknown as TmuxAdapter;
      const launcher = new SuccessorSessionLauncher(tmux, discoveryRepo, { runtimeAdapters: { codex: fakeAdapter("codex") }, readinessTimeoutMs: 30_000,
        sleep: async (ms) => { vi.setSystemTime(Date.now() + ms); } });
      checkReady.mockImplementation(async () => ({ ready: false, reason: "the runner did not start" }));

      const res = await launcher.createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });

      expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_not_ready" });
      const message = (res as { message: string }).message;
      expect(message).toContain("The successor's shell is a login shell, which runs its profile before OpenRig types the launch line: "
        + "a profile that reads the terminal (a prompt, or a read) can take that line as its input.");
      expect(message).toContain(`The pane's last lines: "Continue?" / "ready$".`);
    });

    it("#4347: a successor whose launch script is still present says its run is unconfirmed, with the pane's last lines", async () => {
      const stagedLaunchUnread = vi.fn(() => true);
      const capturePaneContent = vi.fn(async () => "Update now? [Y/n] /\nbash: bin/sh: No such file or directory\nready$ \n");
      const tmux = { createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand,
        getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}), stagedLaunchUnread, capturePaneContent } as unknown as TmuxAdapter;
      const launcher = new SuccessorSessionLauncher(tmux, discoveryRepo, { runtimeAdapters: { codex: fakeAdapter("codex") }, readinessTimeoutMs: 30_000,
        sleep: async (ms) => { vi.setSystemTime(Date.now() + ms); } });
      // A readiness reason that ends a sentence, as real ones do: the diagnosis follows without a doubled period.
      checkReady.mockImplementation(async () => ({ ready: false, reason: "Waiting to confirm the new Claude process in this pane." }));

      const res = await launcher.createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });

      const session = (stagedLaunchUnread.mock.calls[0] as unknown[] | undefined)?.[0];
      expect(typeof session).toBe("string");
      expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_not_ready",
        message: "Successor did not become a ready agent: readiness timeout after 30s: Waiting to confirm the new Claude process in this pane. OpenRig typed its launch line, "
          + "and its launch script is still present, so OpenRig hasn't confirmed the pane's shell ran it. The shell's startup may still be running or may have taken the typed line as input, or the script may have run and failed to remove itself. The pane's last lines: \"Update now? [Y/n] /\" / "
          + `"bash: bin/sh: No such file or directory" / "ready$". Look at the pane with rig capture ${String(session)}.` });

      // An attention code means the agent ran: nothing is said about the launch line.
      stagedLaunchUnread.mockClear();
      checkReady.mockImplementation(async () => ({ ready: false, code: "trust_gate", reason: "trust prompt" }));
      const attention = await launcher.createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
      expect(attention).toMatchObject({ code: "successor_attention_required", message: "Successor did not become a ready agent: trust prompt" });
      expect(stagedLaunchUnread).not.toHaveBeenCalled();
    });
  });

  it("checkReady THROWS (adapter/socket error) → structured start_agent failure, preserved seat NOT killed, no candidate", async () => {
    // A THROWN readiness probe must not reject createSuccessor with an unstructured error, and — under
    // the cutover invariant — must not kill the preserved seat either.
    checkReady.mockRejectedValue(new Error("tmux socket closed"));
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_readiness_failed" });
    // #2985: the launch was sent before the probe threw, so the successor may still be in the pane.
    expect(res).toMatchObject({ replacementStarted: true, successorLaunched: true, tmuxPane: "%7" });
    expect((res as { message: string }).message).toContain("tmux socket closed");
    expect(checkReady).toHaveBeenCalledTimes(1);
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("#3044: a readiness failure keeps what the launch applied, for the recovery to commit with the successor", async () => {
    const appliedLaunch = { axis: "permission", value: "auto", source: "launch" };
    launchHarness.mockResolvedValue({ ok: true, resumeToken: "t", resumeType: "claude_id", appliedLaunch });
    checkReady.mockRejectedValueOnce(new Error("tmux socket closed"));
    const threw = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(threw).toMatchObject({ ok: false, step: "start_agent", successorLaunched: true, appliedLaunch });
  });

  it("readiness reports attention_required (auth/trust gate) → structured failure, preserved seat NOT killed", async () => {
    checkReady.mockResolvedValue({ ready: false, code: "trust_gate", reason: "trust prompt" });
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: false, step: "start_agent", code: "successor_attention_required" });
    expect(res).toMatchObject({ replacementStarted: true, successorLaunched: true, tmuxPane: "%7" });
    expect(checkReady).toHaveBeenCalledTimes(1);
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  // 0.7.24: with no adapter the launch was refused only after the retiree had ended. It is known before, so it's refused there.
  it.each(["codex", "synth", null])("no runtime adapter for the seat's runtime (%s) → refused before the retiree is touched", async runtime => {
    const tmux = { createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, getSessionEnv, setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}) } as unknown as TmuxAdapter;
    const noAdapter = new SuccessorSessionLauncher(tmux, discoveryRepo, { newId: () => "01ABCDEFG", runtimeAdapters: {}, exitPollMs: 1, exitTimeoutMs: 5 });
    const onReplacementStarted = vi.fn();
    const res = await noAdapter.createSuccessor({ node: { id: "n", runtime, cwd: "/w" }, departingSessionName: "a@r", onReplacementStarted });
    expect(res).toMatchObject({ ok: false, step: "create_successor", code: "successor_runtime_unsupported", replacementStarted: false });
    expect(setRemainOnExit).not.toHaveBeenCalled();
    expect(signalPaneProcess).not.toHaveBeenCalled();
    expect(respawnPane).not.toHaveBeenCalled();
    expect(onReplacementStarted).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  // 0.7.24: a community harness's adapter is made anew at each lookup, so the launch must use the one its preflight passed.
  it("launches with exactly the adapter it preflighted, and returns the launch's conversation provenance", async () => {
    const made: Array<{ preflightLaunch: ReturnType<typeof vi.fn>; launchHarness: ReturnType<typeof vi.fn> }> = [];
    const runtimeAdapters = {} as Record<string, RuntimeAdapter>;
    Object.defineProperty(runtimeAdapters, "synth", { enumerable: true, get: () => {
      const made1 = { runtime: "synth", checkReady, preflightLaunch: vi.fn(async () => ({ ok: true as const })),
        launchHarness: vi.fn(async () => ({ ok: true, resumeToken: "chat-1", resumeType: "community:synth", resumeProvenance: "launcher" })) };
      made.push(made1);
      return made1 as unknown as RuntimeAdapter;
    } });
    const tmux = { listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand } as unknown as TmuxAdapter;
    const subject = new SuccessorSessionLauncher(tmux, discoveryRepo, { runtimeAdapters, readinessTimeoutMs: 50, sleep: async () => {}, exitPollMs: 1, exitTimeoutMs: 5 });
    const result = await subject.createSuccessor({ node: { id: "node-1", runtime: "synth", cwd: "/w" }, departingSessionName: "dev-impl@rig" });
    expect(result).toMatchObject({ ok: true, resumeToken: "chat-1", resumeType: "community:synth", resumeProvenance: "launcher" });
    const preflighted = made.filter(adapter => adapter.preflightLaunch.mock.calls.length > 0);
    expect(preflighted).toHaveLength(1);
    expect(preflighted[0]!.launchHarness).toHaveBeenCalledTimes(1);
    expect(made.flatMap(adapter => adapter.launchHarness.mock.calls)).toHaveLength(1);
  });

  it("respawn-pane failure → structured create_successor failure (no kill, no candidate)", async () => {
    // If the in-place respawn itself fails, there is no successor; return a structured create_successor
    // error and do NOT kill the pane — the seat stays re-wakeable from its session file.
    respawnPane.mockResolvedValue({ ok: false, code: "no_server", message: "no server running" });
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: false, step: "create_successor", code: "no_server" });
    expect((res as { message: string }).message).toContain("no server running");
    expect(launchHarness).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("no resolvable departing pane → structured resolve_pane failure BEFORE any respawn (seat untouched)", async () => {
    listPanes.mockResolvedValue([]);
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: null }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: false, step: "resolve_pane", code: "pane_unresolved" });
    // Nothing was respawned/killed — the live retiree is wholly untouched.
    expect(respawnPane).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("listPanes THROWS → STRUCTURED resolve_pane failure (no rejection), no respawn, seat untouched", async () => {
    listPanes.mockRejectedValue(new Error("socket permission denied"));
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: null }, departingSessionName: "a@r" });
    expect(res).toMatchObject({ ok: false, step: "resolve_pane", code: "pane_probe_failed" });
    expect((res as { message: string }).message).toContain("socket permission denied");
    expect(respawnPane).not.toHaveBeenCalled();
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.listDiscovered()).toHaveLength(0);
  });

  it("cleanup marks the candidate vanished WITHOUT killing the preserved session", async () => {
    // Cutover cleanup unwinds a downstream failure (delivery/verify) — but the successor occupies the
    // retiree's preserved pane, so cleanup must NEVER killSession (that destroys the recoverable seat).
    const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: null }, departingSessionName: "a@r" });
    if (!res.ok) throw new Error("expected ok");
    await launcher().cleanup(res.tmuxSession, res.discoveredId);
    expect(killSession).not.toHaveBeenCalled();
    expect(discoveryRepo.getDiscoveredSession(res.discoveredId)?.status).toBe("vanished");
  });

  describe("KI-14 (5.3 wave-1): fresh must produce a VERIFIED blank shell, never the pane's baked-in command", () => {
    // The live defect (2026-08-22 reinstall wave, four Codex seats): tmux `respawn-pane` WITHOUT a
    // command re-runs the pane's CREATION (or last-respawn) command — and adopted/hand-recovered
    // panes carry `codex … resume <old-token>` as that command, so a "fresh" respawn boots the OLD
    // context while every downstream label reports fresh. These mocks model the real tmux
    // semantics: respawn with no command → the pane re-runs its baked-in codex resume (foreground
    // "node", the codex wrapper); respawn with an explicit shell → the pane is that shell.
    let paneStartCommandRerun: string;
    beforeEach(() => {
      paneStartCommandRerun = "node"; // the baked-in `codex … resume <old>` wrapper
      getDefaultShell.mockResolvedValue("/bin/zsh");
      getPaneCommand.mockImplementation(async () => {
        const call = respawnPane.mock.calls[respawnPane.mock.calls.length - 1];
        const explicit = call?.[1] as string | undefined;
        if (explicit && explicit.length > 0) return explicit.split("/").pop() ?? explicit;
        return paneStartCommandRerun; // tmux re-ran the pane's original command
      });
    });

    it("respawns with an EXPLICIT default shell — never `undefined`, which re-runs the pane's creation command", async () => {
      const res = await launcher().createSuccessor({
        node: { id: "n", runtime: "codex", cwd: "/w" },
        departingSessionName: "dev-guard@rig",
      });
      expect(res.ok).toBe(true);
      // The whole defect: `undefined` here delegates the successor's identity to pane history.
      const [, command] = respawnPane.mock.calls[0]!;
      expect(command).toBe("/bin/zsh");
      // And the launch only proceeded because the pane was VERIFIED to be a shell.
      expect(getPaneCommand).toHaveBeenCalled();
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("a pane that still boots a NON-shell after respawn → structured successor_pane_not_blank; launchHarness NEVER runs; seat preserved", async () => {
      // Hostile/poisoned pane: whatever we respawn, the foreground comes up as the old codex wrapper
      // (e.g. tmux default-command poisoning, or a respawn the server ignored). The fresh contract is
      // a VERIFIED blank slate or a LOUD refusal — never a launch into a resumed context that then
      // gets stamped complete.
      getPaneCommand.mockResolvedValue("node");
      const res = await launcher().createSuccessor({
        node: { id: "n", runtime: "codex", cwd: "/w" },
        departingSessionName: "dev-guard@rig",
      });
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank", step: "create_successor", replacementStarted: true });
      expect((res as { message: string }).message).toContain("node");
      // The old context must never be driven as if it were the fresh successor.
      expect(launchHarness).not.toHaveBeenCalled();
      // Unwind invariant: never kill the preserved seat; no candidate registered.
      expect(killSession).not.toHaveBeenCalled();
      expect(discoveryRepo.listDiscovered()).toHaveLength(0);
    });

    // #5222: the login shell runs its profile first, which can put an initializer in the foreground for a while. That is the selected shell
    // still starting, so the check waits for it (bounded by the readiness timeout); a pane that never becomes a shell still refuses.
    it("a login profile still running its initializer is waited for, then the successor starts", async () => {
      let reads = 0;
      getPaneCommand.mockImplementation(async () => (++reads <= 10 ? "nix-shell" : "zsh"));
      const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-guard@rig" });
      expect(res.ok).toBe(true);
      expect(reads).toBeGreaterThan(10);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    // The profile wait is bounded by elapsed time (the readiness timeout, 50 ms here), reads included: a pane whose every read is slow and
    // never shows the shell is refused within that budget, not after a count of polls each paying its own read.
    it("the profile wait ends at the readiness timeout even when each pane read is slow", async () => {
      getPaneCommand.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve("nix-shell"), 20)));
      const started = Date.now();
      const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-guard@rig" });
      const elapsed = Date.now() - started;
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      expect(elapsed).toBeLessThan(400);
      expect(launchHarness).not.toHaveBeenCalled();
    });

    // The budget bounds the first reads too: with 40 ms reads and a 50 ms budget, a shell that only shows on the second read (about 80 ms in)
    // comes after the budget, so it isn't taken as the blank shell; the refusal comes within the budget's reach.
    it("the first pane reads are bounded by the profile budget too, and a shell seen after it isn't accepted", async () => {
      let reads = 0;
      getPaneCommand.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(++reads === 1 ? "nix-shell" : "zsh"), 40)));
      const started = Date.now();
      const res = await launcher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: "/w" }, departingSessionName: "dev-guard@rig" });
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      expect(Date.now() - started).toBeLessThan(200);
      expect(launchHarness).not.toHaveBeenCalled();
    });

    it("r2 B1 regression: a configured NON-listed default shell (tcsh) is a VALID blank — never a false successor_pane_not_blank after the retiree is gone", async () => {
      // r2's behavioral proof (tmux 3.6a): default-shell /bin/tcsh → pane_current_command "tcsh".
      // The verifier must accept the basename of the shell the launcher ITSELF selected — a
      // hard-coded set rejecting the configured shell refuses a valid blank pane AFTER the
      // destructive cutover already happened.
      getDefaultShell.mockResolvedValue("/bin/tcsh");
      const res = await launcher().createSuccessor({
        node: { id: "n", runtime: "codex", cwd: "/w" },
        departingSessionName: "dev-guard@rig",
      });
      expect(res.ok).toBe(true);
      const [, command] = respawnPane.mock.calls[0]!;
      expect(command).toBe("/bin/tcsh");
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("r2-B1: an arbitrary configured default shell is accepted when the pane comes up as exactly that shell", async () => {
      // The generalization r2 asked for: the launcher chose the respawn command, so the pane
      // reporting that command's basename IS the verified blank slate — for any configured shell,
      // not only the enumerated common set. (Mock semantics: getPaneCommand echoes the basename of
      // the explicit respawn command.)
      getDefaultShell.mockResolvedValue("/opt/oddshells/bin/osh");
      const res = await launcher().createSuccessor({
        node: { id: "n", runtime: "codex", cwd: "/w" },
        departingSessionName: "dev-guard@rig",
      });
      expect(res.ok).toBe(true);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("r2-B1: a login-shell '-' prefix on pane_current_command still reads as the blank shell", async () => {
      getPaneCommand.mockResolvedValue("-zsh");
      const res = await launcher().createSuccessor({
        node: { id: "n", runtime: "codex", cwd: "/w" },
        departingSessionName: "dev-guard@rig",
      });
      expect(res.ok).toBe(true);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("getDefaultShell unavailable → falls back to /bin/sh rather than an undefined respawn", async () => {
      getDefaultShell.mockResolvedValue(null);
      const res = await launcher().createSuccessor({
        node: { id: "n", runtime: "codex", cwd: "/w" },
        departingSessionName: "dev-guard@rig",
      });
      expect(res.ok).toBe(true);
      const [, command] = respawnPane.mock.calls[0]!;
      expect(command).toBe("/bin/sh");
    });
  });

  describe("native Windows: a fresh pane's blank shell is read from its processes", () => {
    // psmux names a pane's command without ".exe" ("pwsh"), a pane started with a private environment first shows
    // its PowerShell loader ("powershell"), and default-shell is the full path to pwsh.exe: the names never match.
    const shellPath = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`;
    const at = (second: number) => `2026-12-21T10:00:0${second}.000Z`;
    const row = (pid: number, ppid: number, exe: string, second: number, args = ""): NativeProcessRow => ({ platform: "win32", pid, ppid,
      command: `"${exe}"${args}`, executablePath: exe, executableName: exe.split("\\").pop()!, startedAt: at(second) });
    const pwsh = row(500, 4, shellPath, 1);
    // The pane's root when psmux starts it with a private environment: OpenRig's own loader, as psmux.ts makes it.
    // The quoted path keeps it from depending on whether that file exists on the machine running the test.
    vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
    const launch = windowsScopedLaunch(`"${shellPath}"`, "", {}, String.raw`C:\Users\a\AppData\Local\Temp\openrig-tmux-send-12-0123abcd-0123-4567-89ab-0123456789ab.txt`,
      true, `OPENRIG_LAUNCH_RECOVERY_${"a".repeat(32)}`);
    vi.unstubAllEnvs();
    const loader = row(400, 4, launch.argv[0]!, 0, " " + launch.argv.slice(1).join(" "));
    const loadedShell = row(500, 400, shellPath, 1);
    let tables: NativeProcessRow[][];
    let consoleProcesses: ReturnType<typeof vi.fn>;
    let getPanePid: ReturnType<typeof vi.fn>;
    let sleep: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      getDefaultShell.mockResolvedValue(shellPath);
      getPaneCommand.mockResolvedValue("powershell");
      tables = [[pwsh]];
      consoleProcesses = vi.fn(async () => [500]);
      getPanePid = vi.fn(async () => 500);
      sleep = vi.fn(async () => {});
    });
    afterEach(() => { vi.restoreAllMocks(); });

    function windowsLauncher(): SuccessorSessionLauncher {
      const tmux = { createSession, listPanes, killSession, respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead,
        getDefaultShell, getPaneCommand, getSessionEnv, setSessionEnv, unsetSessionEnv, getPanePid, isNativeWindows: true } as unknown as TmuxAdapter;
      let read = 0;
      return new SuccessorSessionLauncher(tmux, discoveryRepo, {
        newId: () => "01ABCDEFG",
        runtimeAdapters: { codex: fakeAdapter("codex"), "claude-code": fakeAdapter("claude-code") },
        readinessTimeoutMs: 50, sleep, exitPollMs: 1, exitTimeoutMs: 5,
        listProcesses: async () => tables[Math.min(read++, tables.length - 1)]!,
        consoleProcesses,
      });
    }

    const stage = () => windowsLauncher().stageSuccessor({ node: { id: "n", runtime: "claude-code", cwd: String.raw`C:\w` },
      canonicalSession: "operator-agent@kernel", stagingSession: "openrig-switch-1", occupantGeneration: "gen-1",
      onPaneCreated: () => {}, staged: { prepare: async () => [] } });

    it("an idle pwsh is blank, so a runtime switch's successor starts", async () => {
      // The pane reads as the loader's name, so only the process read can say it's blank.
      const res = await stage();
      expect(res.ok).toBe(true);
      expect(launchHarness).toHaveBeenCalledTimes(1);
      expect(getPanePid).toHaveBeenCalledWith("%7");
      expect(consoleProcesses).toHaveBeenCalledWith(500);
    });

    it("OpenRig's loader with its idle pwsh under it is blank", async () => {
      tables = [[loader, loadedShell]];
      getPanePid.mockResolvedValue(400);
      consoleProcesses.mockResolvedValue([400, 500]);
      const res = await stage();
      expect(res.ok).toBe(true);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("waits, between reads, while the loader is still starting the shell", async () => {
      tables = [[loader], [loader], [loader, loadedShell]];
      getPanePid.mockResolvedValue(400);
      consoleProcesses.mockResolvedValue([400, 500]);
      const res = await stage();
      expect(res.ok).toBe(true);
      expect(sleep).toHaveBeenCalledWith(500);
      expect(launchHarness).toHaveBeenCalledTimes(1);
    });

    it("a process under the shell isn't blank, even outside its console: refused, and nothing is started there", async () => {
      tables = [[pwsh, row(600, 500, String.raw`C:\tools\node.exe`, 2, " x.js")]];
      const res = await stage();
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      expect((res as { message: string }).message).toContain("running powershell, not a blank shell");
      expect(launchHarness).not.toHaveBeenCalled();
    });

    it("another program sharing the pane's console isn't blank either", async () => {
      consoleProcesses.mockResolvedValue([500, 700]);
      const res = await stage();
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      expect(launchHarness).not.toHaveBeenCalled();
    });

    describe("default-shell powershell, as psmux's own documentation sets it", () => {
      const windowsPowerShellPath = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;
      vi.stubEnv("SystemRoot", String.raw`C:\Windows`);
      const ownLaunch = windowsScopedLaunch("powershell", "", {}, String.raw`C:\Users\a\AppData\Local\Temp\openrig-tmux-send-13-0123abcd-0123-4567-89ab-0123456789ab.txt`,
        true, `OPENRIG_LAUNCH_RECOVERY_${"b".repeat(32)}`);
      vi.unstubAllEnvs();
      const ownLoader = row(400, 4, ownLaunch.argv[0]!, 0, " " + ownLaunch.argv.slice(1).join(" "));
      // The loader starts the shell by the name default-shell gives, and Windows resolves it on PATH.
      const started = (pid: number, name: string) => ({ ...row(pid, 400, windowsPowerShellPath, 1), command: `"${name}"` });

      beforeEach(() => {
        getDefaultShell.mockResolvedValue("powershell");
        getPanePid.mockResolvedValue(400);
        consoleProcesses.mockResolvedValue([400, 500]);
      });

      it("a pane named powershell may be the loader itself: the successor waits for the shell the loader starts", async () => {
        tables = [[ownLoader], [ownLoader], [ownLoader, started(500, "powershell")]];
        const res = await stage();
        expect(res.ok).toBe(true);
        expect(sleep).toHaveBeenCalledWith(500);
        expect(launchHarness).toHaveBeenCalledTimes(1);
      });

      it("a child the loader started under another program's name isn't its shell: refused", async () => {
        tables = [[ownLoader, started(500, "pwsh")]];
        const res = await stage();
        expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
        expect(launchHarness).not.toHaveBeenCalled();
      });

      it("an in-place handover's respawned pane passes by its name, as before: its shell runs under -Command, which no process read accepts", async () => {
        // The respawn names the shell as its command, so the loader runs `powershell -Command powershell` (windows-scoped-launch.ts).
        tables = [[ownLoader, { ...started(500, "powershell"), command: `"powershell" -Command powershell` }, { ...started(600, "powershell"), ppid: 500 }]];
        const res = await windowsLauncher().createSuccessor({ node: { id: "n", runtime: "codex", cwd: String.raw`C:\w` },
          departingSessionName: "queue-worker@kernel" });
        expect(res.ok).toBe(true);
        expect(respawnPane.mock.calls[0]![1]).toBe("powershell");
        expect(launchHarness).toHaveBeenCalledTimes(1);
      });
    });

    it("a pane whose name matches a bare default-shell is still accepted by name, on either read, as before", async () => {
      getDefaultShell.mockResolvedValue("pwsh");
      getPaneCommand.mockResolvedValueOnce(null).mockResolvedValue("pwsh");
      tables = [[]];
      const res = await stage();
      expect(res.ok).toBe(true);
      expect(getPanePid).not.toHaveBeenCalled();
    });

    it("after the two name reads, only the processes decide: a later shell name doesn't pass a pane with a process under it", async () => {
      getDefaultShell.mockResolvedValue("pwsh");
      getPaneCommand.mockResolvedValueOnce("powershell").mockResolvedValueOnce("powershell").mockResolvedValue("pwsh");
      tables = [[pwsh, row(600, 500, String.raw`C:\tools\node.exe`, 2, " x.js")]];
      const res = await stage();
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      expect(launchHarness).not.toHaveBeenCalled();
    });

    it("starts no try after ten seconds, even when reads are slow and a sleep runs long", async () => {
      tables = [[]];
      let now = 1_000_000;
      const starts: number[] = [];
      vi.spyOn(Date, "now").mockImplementation(() => now);
      sleep.mockImplementation(async (ms: number) => { now += ms + 200; });
      const cost = [4_000, 4_700];
      getPanePid.mockImplementation(async () => { starts.push(now); now += cost.shift() ?? 4_000; return 500; });
      const res = await stage();
      expect(res).toMatchObject({ ok: false, code: "successor_pane_not_blank" });
      // Counted from the first try: the second ends at 9.4 s, and its 700 ms sleep ends past ten seconds.
      expect(starts.map(start => start - starts[0]!)).toEqual([0, 4_700]);
    });
  });

  // After an account-home switch, a Claude seat whose plan said "no flag (Claude chooses)" came back with
  // --permission-mode acceptEdits. The switch (and a handover) pass the seat's own-mode default to the launcher; the
  // successor's launch binding has to carry it, or the adapter applies the floor's acceptEdits.
  describe("a Claude seat's own-mode default", () => {
    it("carries denied MCP names into a successor launch", async () => {
      const names = ["claude.ai Gmail", "github"];
      const created = await launcher().createSuccessor({
        node: { id: "node-1", runtime: "claude-code", cwd: "/w", claudeDeniedMcpServers: names },
        departingSessionName: "dev-impl@rig",
      });
      expect(created.ok).toBe(true);
      expect(launchHarness.mock.calls[0]?.[0]).toMatchObject({ claudeDeniedMcpServers: names });
    });
    it("carries it on the binding for createSuccessor and stageSuccessor, so the successor launches with no permission flag", async () => {
      const created = await launcher().createSuccessor({
        node: { id: "node-1", runtime: "claude-code", cwd: "/w", launchPosture: "floor", teamPermissionDefault: true, claudeNativeDefault: true },
        departingSessionName: "dev-impl@rig",
      });
      expect(created.ok).toBe(true);
      const first = launchHarness.mock.calls[0]?.[0];
      expect(first).toMatchObject({ nodeId: "node-1", claudeNativeDefault: true });
      expect(claudePostureFlag({}, first.launchPosture, first.permissionMode, first.claudeNativeDefault)).toBe("");

      launchHarness.mockClear();
      const staged = await launcher().stageSuccessor({
        node: { id: "node-1", runtime: "claude-code", cwd: "/w", launchPosture: "floor", teamPermissionDefault: true, claudeNativeDefault: true },
        canonicalSession: "dev-impl@rig",
        stagingSession: "openrig-switch-1",
        occupantGeneration: "gen-1",
        onPaneCreated: () => {},
        staged: { prepare: async () => [] },
      });
      expect(staged.ok).toBe(true);
      const second = launchHarness.mock.calls[0]?.[0];
      expect(second).toMatchObject({ nodeId: "node-1", claudeNativeDefault: true });
      expect(claudePostureFlag({}, second.launchPosture, second.permissionMode, second.claudeNativeDefault)).toBe("");
    });

    it("leaves a seat without it at the floor, as before", async () => {
      const staged = await launcher().stageSuccessor({
        node: { id: "node-1", runtime: "claude-code", cwd: "/w", launchPosture: "floor" },
        canonicalSession: "dev-impl@rig", stagingSession: "openrig-switch-1", occupantGeneration: "gen-1",
        onPaneCreated: () => {}, staged: { prepare: async () => [] },
      });
      expect(staged.ok).toBe(true);
      const binding = launchHarness.mock.calls[0]?.[0];
      expect(binding.claudeNativeDefault).toBeUndefined();
      expect(claudePostureFlag({}, binding.launchPosture, binding.permissionMode, binding.claudeNativeDefault)).toBe("--permission-mode acceptEdits");
    });
  });

  describe("launch_wrapper forwarding", () => {
    it.each(["codex", "claude-code"])("forwards %s node.launchWrapper on binding for createSuccessor and stageSuccessor", async runtime => {
      const created = await launcher().createSuccessor({
        node: { id: "node-1", runtime, cwd: "/w", launchWrapper: ["rtk", "--succ"] },
        departingSessionName: "dev-impl@rig",
      });
      expect(created.ok).toBe(true);
      expect(launchHarness.mock.calls[0]?.[0]).toMatchObject({
        nodeId: "node-1",
        launchWrapper: ["rtk", "--succ"],
      });

      launchHarness.mockClear();
      const staged = await launcher().stageSuccessor({
        node: { id: "node-1", runtime, cwd: "/w", launchWrapper: ["rtk", "--staged"] },
        canonicalSession: "dev-impl@rig",
        stagingSession: "openrig-switch-1",
        occupantGeneration: "gen-1",
        onPaneCreated: () => {},
        staged: { prepare: async () => [] },
      });
      expect(staged.ok).toBe(true);
      expect(launchHarness.mock.calls[0]?.[0]).toMatchObject({
        nodeId: "node-1",
        launchWrapper: ["rtk", "--staged"],
      });
    });
  });

  // A move back to the default login (a staged clear) starts the successor in a new session built from the seat's configured
  // environment. A credential only the predecessor's session holds is never read into it; the daemon's configured default is.
  describe("a staged clear's new session", () => {
    const stage = (l: SuccessorSessionLauncher) => l.stageSuccessor({
      node: { id: "node-1", runtime: "claude-code", cwd: "/w" },
      canonicalSession: "dev-impl@rig",
      stagingSession: "openrig-switch-1",
      occupantGeneration: "gen-1",
      onPaneCreated: () => {},
      staged: { prepare: async () => [], binding: { accountHome: null, accountToken: null } },
    });
    const withDefault = (sessionEnv: Record<string, string>) => new SuccessorSessionLauncher({ createSession, listPanes, killSession,
      respawnPane, setRemainOnExit, signalPaneProcess, isPaneDead, getDefaultShell, getPaneCommand, getSessionEnv,
      setSessionEnv: vi.fn(async () => {}), unsetSessionEnv: vi.fn(async () => {}) } as unknown as TmuxAdapter, discoveryRepo, {
      sessionEnv, newId: () => "01ABCDEFG", runtimeAdapters: { "claude-code": fakeAdapter("claude-code") },
      readinessTimeoutMs: 50, sleep: async () => {}, exitPollMs: 1, exitTimeoutMs: 5 });

    it("never carries a credential only the predecessor's session holds", async () => {
      getSessionEnv.mockImplementation(async (_session: string, key: string) =>
        key === "CLAUDE_CODE_OAUTH_TOKEN" ? "synthetic-predecessor-only" : undefined);
      expect((await stage(launcher())).ok).toBe(true);
      const env = createSession.mock.calls[0]![2] as Record<string, string>;
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(Object.values(env)).not.toContain("synthetic-predecessor-only");
    });

    it("carries the configured default's credential when the daemon forwards one", async () => {
      getSessionEnv.mockImplementation(async (_session: string, key: string) =>
        key === "CLAUDE_CODE_OAUTH_TOKEN" ? "synthetic-predecessor-only" : undefined);
      expect((await stage(withDefault({ OPENRIG_HOME: "/home", HOME: "/daemon-home", CLAUDE_CODE_OAUTH_TOKEN: "synthetic-configured-default" }))).ok).toBe(true);
      const env = createSession.mock.calls[0]![2] as Record<string, string>;
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("synthetic-configured-default");
    });
  });
});
