import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { loadCommunityHarnessPreset } from "../src/domain/community-harness-presets.js";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { contextGrantReceivedKey, judgeContextGrantDelivery, runGrantBootstrapKey, runnerGrantIssuer } from "../src/domain/runner-grant-launch.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { RunnerChannel } from "../src/domain/runner-channel.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { CommunityHarnessRuntimeAdapter } from "../src/adapters/community-harness-runtime-adapter.js";
import { renderWindowsLaunchArgv } from "../src/adapters/windows-launch.js";
import * as activityModule from "../src/routes/activity.js";
import { hookBridgeRoutes } from "../src/routes/hook-bridge.js";
import { createFullTestDb } from "./helpers/test-app.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function presetDir(fields: string): string {
  const dir = mkdtempSync(join(tmpdir(), "context-report-preset-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "ctx.yaml"), `format: 1\nname: ctx\ncommand: ctx-launch\nmaintainer: Example\nlimits: []\n${fields}`);
  return dir;
}

function grantFixture(agentDeclaration: "null" | "zero") {
  const db = createFullTestDb();
  cleanups.push(() => db.close());
  const rigs = new RigRepository(db);
  const rig = rigs.createRig("ctx-rig");
  const node = rigs.addNode(rig.id, "dev.ctx", { runtime: "synth" });
  const sessions = new SessionRegistry(db);
  const session = sessions.registerSession(node.id, "dev-ctx@ctx-rig");
  const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
  if (agentDeclaration === "zero") db.prepare("UPDATE sessions SET agent_app='synth', agent_runner=0 WHERE id=?").run(session.id);
  db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('b',?,'dev-ctx@ctx-rig','%1')").run(node.id);
  const grants = new ActivityGrantStore(db);
  const issued = grants.issue({ nodeId: node.id, generation, issuedBy: "test", scope: "context_report",
    run: { runId: "run-1", sessionId: session.id, binding: { runtime: "synth", runner: 0, pane: "%1", panePid: 101 } } });
  const eventBus = new EventBus(db);
  const store = new AgentActivityStore({ db, eventBus });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore" as never, store as never);
    c.set("sessionRegistry" as never, sessions as never);
    c.set("eventBus" as never, eventBus as never);
    c.set("queueRepo" as never, {} as never);
    await next();
  });
  const guestRoutes = (activityModule as unknown as Record<string, Hono | undefined>).guestActivityRoutes;
  if (!guestRoutes) throw new Error("routes/activity.ts exports no guestActivityRoutes");
  app.route("/api/activity", guestRoutes);
  return { db, grants, issued, session, app, store, sessions, node };
}

describe("community harness context-report opt-in", () => {
  it("parses the field and keeps presets without it unchanged", () => {
    const opted = loadCommunityHarnessPreset("ctx", presetDir("launch_result: true\ncontext_reports: true\n"));
    expect(opted.ok && opted.preset.contextReports).toBe(true);
    const plain = loadCommunityHarnessPreset("ctx", presetDir("launch_result: true\n"));
    expect(plain.ok && plain.preset.contextReports).toBeUndefined();
  });

  it("requires launch_result and refuses runner presets", () => {
    const missing = loadCommunityHarnessPreset("ctx", presetDir("context_reports: true\n"));
    expect(missing.ok).toBe(false);
    expect(!missing.ok && missing.diagnostic.field).toBe("context_reports");
    const runner = loadCommunityHarnessPreset("ctx", presetDir("launch_result: true\nrunner: true\ncontext_reports: true\n"));
    expect(runner.ok).toBe(false);
    expect(!runner.ok && runner.diagnostic.field).toBe("context_reports");
  });
});

describe("context-report grant scope", () => {
  it("stores the scope and issues runner 0", () => {
    const f = grantFixture("zero");
    expect(f.grants.get(f.issued.grantId)).toMatchObject({ scope: "context_report", binding: { runner: 0 } });
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    expect(f.grants.standing(f.issued.grantId)).toBe("current");
    expect(f.db.prepare("SELECT agent_runner FROM sessions WHERE id=?").get(f.session.id)).toEqual({ agent_runner: 0 });
  });

  it("activates a non-runner seat with both declarations NULL as runner 0", () => {
    const f = grantFixture("null");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    expect(f.grants.standing(f.issued.grantId)).toBe("current");
    expect(f.db.prepare("SELECT agent_app, agent_runner FROM sessions WHERE id=?").get(f.session.id))
      .toEqual({ agent_app: "synth", agent_runner: 0 });
  });

  it("defaults existing issuance to the runner scope", () => {
    const f = grantFixture("zero");
    const legacy = f.grants.issue({ nodeId: f.issued.nodeId, generation: f.issued.generation, issuedBy: "test" });
    expect(f.grants.get(legacy.grantId)?.scope).toBe("runner");
  });

  it("wraps the launch with context variables only", async () => {
    const f = grantFixture("zero");
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101, setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async () => { env.clear(); }, isNativeWindows: false };
    const launch = await runnerGrantIssuer(f.db, tmux as never)({
      nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1", launchGeneration: f.issued.generation,
    } as never, "synth", "run-1", 0, "context_report");
    const wrapped = launch.wrap("synth-launch");
    expect(wrapped).toContain("OPENRIG_CONTEXT_REPORT_TOKEN");
    expect(wrapped).toContain("OPENRIG_CONTEXT_REPORT_RUN_ID");
    expect(wrapped).not.toContain("OPENRIG_ACTIVITY_HOOK_TOKEN=");
    expect(wrapped).not.toContain("OPENRIG_RUN_ID=");
    expect(wrapped).not.toContain("OPENRIG_OCCUPANT_GENERATION=");
    await launch.finish(true);
  });

  it("retries the acknowledgement write once before giving up, so delivery and its durable evidence don't diverge on one transient tmux failure", async () => {
    const f = grantFixture("zero");
    const tmux = { getPanePid: async () => 101, setSessionEnv: async () => {}, unsetSessionEnv: async () => {}, isNativeWindows: false };
    const launch = await runnerGrantIssuer(f.db, tmux as never)({
      nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1", launchGeneration: f.issued.generation,
    } as never, "synth", "run-1", 0, "context_report");
    const wrapped = launch.wrap("synth-launch");
    const ack = contextGrantReceivedKey(launch.grantId);
    const attempts = wrapped.split(`${ack} 1`).length - 1;
    expect(attempts).toBeGreaterThanOrEqual(2);
    await launch.finish(true);
  });

  it("accepts a context observation and refuses a plain hook", async () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const post = async (body: unknown) => {
      const response = await f.app.request("/api/activity/hooks", { method: "POST",
        headers: { authorization: `Bearer ${f.issued.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const occurredAt = new Date(Date.now() + 1000).toISOString();
    expect(await post({ runId: "run-1", sequence: 1, occurredAt, observations: { context: { usedTokens: 1234 } } }))
      .toMatchObject({ status: 200 });
    expect(await post({ hookEvent: "UserPromptSubmit", subtype: "accepted" }))
      .toMatchObject({ status: 403, body: { code: "grant_scope_insufficient" } });
    expect(await post({ runId: "run-1", sequence: 2, occurredAt, observations: { session: { nativeRef: "x" } } }))
      .toMatchObject({ status: 403, body: { code: "grant_scope_insufficient" } });
  });

  it("refuses a context credential by default on a route added later that never opts in", async () => {
    // A future route built on activityPrincipal's default must refuse a context grant without
    // its author having to remember a per-route scope check: the default itself holds the line.
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("agentActivityStore" as never, f.store as never);
      await next();
    });
    app.post("/later-route", async c => {
      const principal = (activityModule as unknown as { activityPrincipal: typeof import("../src/routes/activity.js").activityPrincipal }).activityPrincipal(
        c, f.store, undefined);
      if ("refused" in principal) return principal.refused;
      return c.json({ ok: true });
    });
    const response = await app.request("/later-route", { method: "POST",
      headers: { authorization: `Bearer ${f.issued.token}` } });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "grant_scope_insufficient" });
  });

  it("refuses the runner channel for a context credential", () => {
    const f = grantFixture("zero");
    expect(() => new RunnerChannel(f.grants, { db: f.db } as never).authenticate(f.issued.token))
      .toThrow(/cannot use the runner channel/);
  });

  it("reads credential_unavailable when an opted-in launch has no grant", () => {
    const dir = mkdtempSync(join(tmpdir(), "context-report-failure-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const presets = join(dir, "community-harnesses");
    mkdirSync(presets);
    writeFileSync(join(presets, "synth.yaml"), "format: 1\nname: synth\ncommand: synth-launch\nmaintainer: Example\nlimits: []\nlaunch_result: true\ncontext_reports: true\n");
    const previous = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = dir;
    try {
      const db = createFullTestDb();
      cleanups.push(() => db.close());
      const rigs = new RigRepository(db);
      const rig = rigs.createRig("failure-rig");
      const node = rigs.addNode(rig.id, "dev.failure", { runtime: "synth" });
      const sessions = new SessionRegistry(db);
      const session = sessions.registerSession(node.id, "dev-failure@failure-rig");
      const store = new ContextUsageStore(db, { stateDir: join(dir, "state"),
        runnerObservations: { getRunnerObservation: () => ({ report: null, reason: "no_data" }) } });
      expect(store.getForNode(node.id, session.sessionName).reason).toBe("credential_unavailable");
    } finally {
      if (previous === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previous;
    }
  });

  it("reads a runner grant's live observation even after the preset edits to context_reports", () => {
    const dir = mkdtempSync(join(tmpdir(), "context-report-edited-preset-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const presets = join(dir, "community-harnesses");
    mkdirSync(presets);
    // The preset on disk now says context_reports: true - as if it were edited after the grant below was issued.
    writeFileSync(join(presets, "synth.yaml"), "format: 1\nname: synth\ncommand: synth-launch\nmaintainer: Example\nlimits: []\nlaunch_result: true\ncontext_reports: true\n");
    const previous = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = dir;
    try {
      const db = createFullTestDb();
      cleanups.push(() => db.close());
      const rigs = new RigRepository(db);
      const rig = rigs.createRig("edited-rig");
      const node = rigs.addNode(rig.id, "dev.edited", { runtime: "synth" });
      const sessions = new SessionRegistry(db);
      const session = sessions.registerSession(node.id, "dev-edited@edited-rig");
      const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
      db.prepare("INSERT INTO bindings (id,node_id,tmux_session,tmux_pane) VALUES ('b',?,'dev-edited@edited-rig','%1')").run(node.id);
      db.prepare("UPDATE sessions SET agent_app='synth', agent_runner=0 WHERE id=?").run(session.id);
      const grants = new ActivityGrantStore(db);
      // Issued with the default ("runner") scope - as if the preset still said runner: true at issue time.
      const issued = grants.issue({ nodeId: node.id, generation, issuedBy: "test",
        run: { runId: "run-1", sessionId: session.id, binding: { runtime: "synth", runner: 0, pane: "%1", panePid: 101 } } });
      expect(grants.activate(issued.grantId)).toBe(true);
      expect(grants.get(issued.grantId)?.scope).toBe("runner");
      const store = new ContextUsageStore(db, { stateDir: join(dir, "state"),
        runnerObservations: { getRunnerObservation: () => ({ report: { grantId: issued.grantId,
          observations: { context: { usedPercentage: 42, windowTokens: 1000 } } } as never }) } });
      const result = store.getForNode(node.id, session.sessionName);
      expect(result.reason).not.toBe("credential_unavailable");
      expect(result.usedPercentage).toBe(42);
    } finally {
      if (previous === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previous;
    }
  });

  it("feeds the watchdog the current reading, including a stale one and a window-less count", () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const store = new AgentActivityStore({ db: f.db, eventBus: new EventBus(f.db) });
    const now = Date.now();
    const recorded = store.recordRunnerObservation(f.issued, { runId: "run-1", sequence: 1,
      occurredAt: new Date(now).toISOString(), observations: { context: { usedTokens: 500_000, windowTokens: 1_000_000 } } });
    expect(recorded.ok).toBe(true);
    const repo = new WatchdogJobsRepository(f.db);
    expect(repo.findContextUsageForSession("dev-ctx@ctx-rig", f.issued.generation))
      .toMatchObject({ usedTokens: 500_000, contextWindowSize: 1_000_000, usedPercentage: 50, fresh: true });

    const stale = new Date(now - 3_600_000).toISOString(), boot = new Date(now - 7_200_000).toISOString();
    f.db.prepare("UPDATE activity_grants SET issued_at=? WHERE grant_id=?").run(stale, f.issued.grantId);
    f.db.prepare("UPDATE occupant_tenures SET boot_at=? WHERE node_id=? AND generation_uuid=?")
      .run(boot, f.issued.nodeId, f.issued.generation);
    const staleRecord = store.recordRunnerObservation(f.issued, { runId: "run-1", sequence: 2,
      occurredAt: stale, observations: { context: { usedTokens: 42 } } });
    expect(staleRecord.ok).toBe(true);
    expect(repo.findContextUsageForSession("dev-ctx@ctx-rig", f.issued.generation))
      .toMatchObject({ usedTokens: 42, contextWindowSize: null, usedPercentage: null, fresh: false, sampledAt: stale });
  });

  it("derives usedTokens from the reported percentage and window when the report omits the count", () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const store = new AgentActivityStore({ db: f.db, eventBus: new EventBus(f.db) });
    const recorded = store.recordRunnerObservation(f.issued, { runId: "run-1", sequence: 1,
      occurredAt: new Date().toISOString(), observations: { context: { usedPercentage: 30, windowTokens: 1_000_000 } } });
    expect(recorded.ok).toBe(true);
    const repo = new WatchdogJobsRepository(f.db);
    expect(repo.findContextUsageForSession("dev-ctx@ctx-rig", f.issued.generation))
      .toMatchObject({ usedPercentage: 30, contextWindowSize: 1_000_000, usedTokens: 300_000 });
  });

  it("rejects a runner report for another node's watchdog target generation", () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const recorded = f.store.recordRunnerObservation(f.issued, { runId: "run-1", sequence: 1,
      occurredAt: new Date().toISOString(), observations: { context: { usedTokens: 700_000 } } });
    expect(recorded.ok).toBe(true);
    const rigs = new RigRepository(f.db);
    const other = rigs.addNode(rigs.createRig("other-rig").id, "dev.other", { runtime: "synth" });
    f.sessions.registerSession(other.id, "dev-other@other-rig");
    const foreignGeneration = f.sessions.currentOccupantTenure(other.id)!.generationUuid;
    const repo = new WatchdogJobsRepository(f.db);
    expect(repo.findContextUsageForSession("dev-ctx@ctx-rig", f.issued.generation)).toMatchObject({ usedTokens: 700_000 });
    expect(repo.findContextUsageForSession("dev-ctx@ctx-rig", foreignGeneration)).toBeNull();
  });

  it("feeds the watchdog a runner report whose generation is the adoption continuation of the live occupant", () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const store = new AgentActivityStore({ db: f.db, eventBus: new EventBus(f.db) });
    const recorded = store.recordRunnerObservation(f.issued, { runId: "run-1", sequence: 1,
      occurredAt: new Date().toISOString(), observations: { context: { usedTokens: 700_000, windowTokens: 1_000_000 } } });
    expect(recorded.ok).toBe(true);
    new SeatIdentityStore(f.db).upsert({ nodeId: f.issued.nodeId, verdict: "verified", evidenceSource: "pane_process", reason: null,
      sessionName: "dev-ctx@ctx-rig", observedAt: new Date().toISOString(),
      evidence: { registeredPane: "%1", observedPid: 101, observedPanePid: 101, observedCommand: "synth", matchedLayer: null } });
    const adoption = f.sessions.registerClaimedSession(f.issued.nodeId, "dev-ctx@ctx-rig", "adopt");
    const live = f.sessions.currentOccupantTenure(f.issued.nodeId)!.generationUuid;
    expect(live).not.toBe(f.issued.generation);
    const repo = new WatchdogJobsRepository(f.db);
    expect(adoption.sessionName).toBe("dev-ctx@ctx-rig");
    expect(repo.findContextUsageForSession("dev-ctx@ctx-rig", live))
      .toMatchObject({ usedTokens: 700_000, contextWindowSize: 1_000_000 });
    expect(repo.findContextUsageForSession("dev-ctx@ctx-rig", f.issued.generation)).toBeNull();
  });

  it("resolves a watchdog target by its canonical name to a seat whose session row keeps a physical name", () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const store = new AgentActivityStore({ db: f.db, eventBus: new EventBus(f.db) });
    const recorded = store.recordRunnerObservation(f.issued, { runId: "run-1", sequence: 1,
      occurredAt: new Date().toISOString(), observations: { context: { usedTokens: 250_000, windowTokens: 1_000_000 } } });
    expect(recorded.ok).toBe(true);
    f.db.prepare("UPDATE sessions SET session_name='custom-shell' WHERE id=?").run(f.session.id);
    f.db.prepare("UPDATE bindings SET tmux_session='custom-shell' WHERE node_id=?").run(f.issued.nodeId);
    const repo = new WatchdogJobsRepository(f.db);
    expect(repo.findContextUsageForSession("dev-ctx@ctx-rig", f.issued.generation))
      .toMatchObject({ usedTokens: 250_000, contextWindowSize: 1_000_000 });
    expect(repo.findContextUsageForSession("custom-shell", f.issued.generation))
      .toMatchObject({ usedTokens: 250_000, contextWindowSize: 1_000_000 });
  });

  it("refuses a context_report credential on every non-context surface", async () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const headers = { authorization: `Bearer ${f.issued.token}`, "Content-Type": "application/json" };
    const guest = (path: string, method = "POST", body?: unknown) => f.app.request(`/api/activity${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const scopeRefusal = async (response: Response) => {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "grant_scope_insufficient" });
    };

    await scopeRefusal(await guest("/hooks", "POST", { eventFamily: "session_identity", runtime: "synth", sessionId: "x", sessionName: "dev-ctx@ctx-rig" }));
    await scopeRefusal(await guest("/hooks", "POST", { runId: "run-1", sequence: 1, occurredAt: new Date().toISOString(), observations: { model: { name: "x" } } }));
    await scopeRefusal(await guest("/hooks", "POST", { runId: "run-1", hookEvent: "Stop" }));
    await scopeRefusal(await guest("/hooks", "POST", { runId: "run-1", result: { ok: true } }));
    await scopeRefusal(await guest("/permission-requests", "POST", {}));
    await scopeRefusal(await guest("/permission-requests/ask-1", "GET"));
    await scopeRefusal(await guest("/permission-requests/ask-1/withdraw", "POST", { reason: "x" }));
    await scopeRefusal(await guest("/permission-requests/ask-1/taken", "POST", { optionId: "allow" }));

    const main = new Hono();
    main.use("*", async (c, next) => {
      c.set("agentActivityStore" as never, f.store as never);
      c.set("activityHookToken" as never, "install-token" as never);
      c.set("sessionRegistry" as never, f.sessions as never);
      c.set("eventBus" as never, new EventBus(f.db) as never);
      c.set("runnerChannel" as never, new RunnerChannel(f.grants, { db: f.db } as never) as never);
      await next();
    });
    const mainRoutes = (activityModule as unknown as Record<string, Hono | undefined>).activityRoutes;
    if (!mainRoutes) throw new Error("routes/activity.ts exports no activityRoutes");
    main.route("/api/activity", mainRoutes);
    f.db.exec("CREATE TABLE IF NOT EXISTS pi_usage_entries (id INTEGER PRIMARY KEY)");
    const mainReq = (path: string, method = "POST", body?: unknown) => main.request(`/api/activity${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

    await scopeRefusal(await mainReq("/runner-channel", "GET"));
    await scopeRefusal(await mainReq("/runner-channel", "POST", { type: "input" }));
    await scopeRefusal(await mainReq("/runner-channel", "POST", { type: "wake" }));
    await scopeRefusal(await mainReq("/runner-channel", "POST", { type: "cancel" }));
    await scopeRefusal(await mainReq("/pi-usage", "POST", { sessionName: "dev-ctx@ctx-rig", piSessionId: "p", facts: [] }));
  });

  it("refuses a context_report credential on every hook-bridge waiter route", async () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const guard = { target: () => ({ nodeId: f.node.id, session: "dev-ctx@ctx-rig" }),
      exclusive: async (_nodeId: string, fn: () => unknown) => fn() };
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("agentActivityStore" as never, f.store as never);
      c.set("activityHookToken" as never, "install-token" as never);
      c.set("sessionRegistry" as never, f.sessions as never);
      c.set("tmuxAdapter" as never, { deliveryGuard: guard } as never);
      c.set("hookBridge" as never, {} as never);
      await next();
    });
    app.route("/api/hook-bridge", hookBridgeRoutes);
    for (const route of ["arm", "poll", "ack", "turn", "expired"]) {
      const response = await app.request(`/api/hook-bridge/${route}`, { method: "POST",
        headers: { authorization: `Bearer ${f.issued.token}`, "Content-Type": "application/json" }, body: "{}" });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: "grant_scope_insufficient" });
    }
  });

  it("revokes an earlier context_report grant at a fresh launch without the opt-in", async () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const dir = presetDir("launch_result: true\n");
    const tmux = { sendShellCommand: async () => ({ ok: true }) };
    const adapter = new CommunityHarnessRuntimeAdapter("ctx", { tmux: tmux as never, presetsDir: () => dir,
      launchResultRoot: () => join(dir, "results"), launchResultWait: { timeoutMs: 40, intervalMs: 10 },
      revokeUnoptedContextGrants: (nodeId: string, reason: string) => f.grants.revokeContextScopeForNode(nodeId, reason) });
    const result = await adapter.launchHarness({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", launchGeneration: "g2" } as never,
      { name: "dev-ctx@ctx-rig" });
    expect(result.ok).toBe(true);
    const grant = f.grants.get(f.issued.grantId);
    expect(grant?.revokedAt).toBeTruthy();
    expect(grant?.revokeReason).toBe("preset_opt_out");
  });

  it("revokes an earlier context_report grant at a fresh named-conversation launch without the opt-in", async () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const dir = presetDir("names_conversation: true\n");
    const tmux = { sendShellCommand: async () => ({ ok: true }) };
    const adapter = new CommunityHarnessRuntimeAdapter("ctx", { tmux: tmux as never, presetsDir: () => dir,
      revokeUnoptedContextGrants: (nodeId: string, reason: string) => f.grants.revokeContextScopeForNode(nodeId, reason) });
    const result = await adapter.launchHarness({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", launchGeneration: "g2" } as never,
      { name: "dev-ctx@ctx-rig" });
    expect(result.ok).toBe(true);
    const grant = f.grants.get(f.issued.grantId);
    expect(grant?.revokedAt).toBeTruthy();
    expect(grant?.revokeReason).toBe("preset_opt_out");
  });

  it("preserves the incumbent's credential when a staged successor may still be abandoned", async () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const dir = presetDir("launch_result: true\n");
    const adapter = new CommunityHarnessRuntimeAdapter("ctx", {
      tmux: { sendShellCommand: async () => ({ ok: true }) } as never,
      presetsDir: () => dir, launchResultRoot: () => join(dir, "results"),
      launchResultWait: { timeoutMs: 40, intervalMs: 10 },
      revokeUnoptedContextGrants: (nodeId: string, reason: string) => f.grants.revokeContextScopeForNode(nodeId, reason),
    });
    const result = await adapter.launchHarness({
      nodeId: f.issued.nodeId, tmuxSession: "staging-ctx@ctx-rig", tmuxPane: "%2", launchGeneration: "successor-generation",
      runtimeSwitchFrom: { runtime: "synth", session: "dev-ctx@ctx-rig", pane: "%1", generation: f.issued.generation },
    } as never, { name: "staging-ctx@ctx-rig" });
    expect(result.ok).toBe(true);
    expect(f.grants.get(f.issued.grantId)?.revokedAt).toBeNull();
  });

  it("keeps this launch's context credential through a late identity so the seat can report", async () => {
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const home = mkdtempSync(join(tmpdir(), "ctx-late-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const previousHome = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = home;
    cleanups.push(() => { if (previousHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previousHome; });
    const dir = presetDir("launch_result: true\ncontext_reports: true\n");
    const resultsRoot = join(home, "state", "launch-results");
    const captured: { file?: string; attempt?: string; grantId?: string; token?: string } = {};
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_s: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_s: string, key: string) => { env.delete(key); },
      isNativeWindows: false,
      sendShellCommand: async (_session: string, command: string) => {
        captured.file = /OPENRIG_LAUNCH_RESULT='([^']+)'/.exec(command)?.[1];
        captured.attempt = /OPENRIG_LAUNCH_ATTEMPT=(\S+)/.exec(command)?.[1];
        return { ok: true };
      } };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const adapter = new CommunityHarnessRuntimeAdapter("ctx", { tmux: tmux as never, presetsDir: () => dir,
      launchResultRoot: () => resultsRoot, launchResultWait: { timeoutMs: 40, intervalMs: 10 },
      runnerGrants: async (...args) => {
        const launch = await issuer(...args);
        captured.grantId = launch.grantId;
        captured.token = env.values().next().value;
        return launch;
      } });
    const result = await adapter.launchHarness({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, { name: "dev-ctx@ctx-rig" });
    expect(result.ok).toBe(true);
    const keptFile = (result as { launchResultFile?: string }).launchResultFile;
    expect(keptFile).toBeTruthy();
    const launchGrant = captured.grantId ? f.grants.get(captured.grantId) : null;
    expect(launchGrant?.grantId).not.toBe(f.issued.grantId);
    expect(launchGrant).toMatchObject({ nodeId: f.node.id, scope: "context_report",
      runId: captured.attempt, revokedAt: null, binding: { runtime: "ctx", runner: 0, pane: "%1" } });
    expect(launchGrant?.activatedAt).toBeTruthy();
    f.sessions.recordLaunchResultFile(f.session.id, keptFile!);
    writeFileSync(keptFile!, JSON.stringify({ format: 1, attempt: captured.attempt, harness: "ctx", nativeRef: "ctx-late", producer: "test" }));
    expect(await f.sessions.fillLateLaunchRecord(f.session.id, "ctx")).toBe(true);
    expect(f.grants.activeForNode(f.issued.nodeId)?.grantId).toBe(captured.grantId);
    const reported = await f.app.request("/api/activity/hooks", { method: "POST",
      headers: { authorization: `Bearer ${captured.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ runId: launchGrant!.runId, sequence: 1,
        occurredAt: new Date().toISOString(), observations: { context: { usedTokens: 1234, windowTokens: 1_000_000 } } }) });
    expect(reported.status).toBe(200);
    const store = new AgentActivityStore({ db: f.db, eventBus: new EventBus(f.db) });
    const usage = new ContextUsageStore(f.db, { stateDir: "/unused", runnerObservations: store })
      .getForNode(f.issued.nodeId, "dev-ctx@ctx-rig");
    expect(usage).toMatchObject({ availability: "known", source: "runner_reported", reporter: "harness",
      currentUsage: "1234", contextWindowSize: 1_000_000, sampledAt: launchGrant!.runId ? expect.any(String) : null });
  });

  it("keeps a delivered context credential that a successful launch already bound", async () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    // The launch shell acknowledged the delivery, and finish(true) keeps that acknowledgement.
    const env = new Map<string, string>([[contextGrantReceivedKey(f.issued.grantId), "1"]]);
    const tmux = { getSessionEnv: async (_session: string, key: string) => env.get(key),
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); } };
    expect(await judgeContextGrantDelivery(f.db, tmux as never, f.issued.nodeId)).toBe("delivered");
    expect(f.grants.get(f.issued.grantId)?.revokedAt).toBeNull();
    expect(f.grants.standing(f.issued.grantId)).toBe("current");
  });

  it("keeps the acknowledgement across a successful launch so a later late bind still sees delivery", async () => {
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const launch = await runnerGrantIssuer(f.db, tmux as never)({
      nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1", launchGeneration: f.issued.generation,
    } as never, "ctx", "run-1", 0, "context_report");
    env.set(contextGrantReceivedKey(launch.grantId), "1");
    launch.dispatched();
    await launch.finish(true);

    // A successful launch no longer erases the only evidence that the credential arrived.
    expect(env.get(contextGrantReceivedKey(launch.grantId))).toBe("1");
    expect(await judgeContextGrantDelivery(f.db, tmux as never, f.node.id, "dev-ctx@ctx-rig")).toBe("delivered");
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();
    // The record is durable: a second pass still sees the delivery and keeps the same healthy grant.
    expect(env.get(contextGrantReceivedKey(launch.grantId))).toBe("1");
    expect(await judgeContextGrantDelivery(f.db, tmux as never, f.node.id, "dev-ctx@ctx-rig")).toBe("delivered");
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();
    expect(f.grants.standing(launch.grantId)).toBe("current");
  });

  it("never attributes one grant's acknowledgement to another", async () => {
    const f = grantFixture("zero");
    expect(f.grants.activate(f.issued.grantId)).toBe(true);
    const env = new Map<string, string>([[contextGrantReceivedKey(f.issued.grantId), "1"]]);
    const tmux = { getSessionEnv: async (_session: string, key: string) => env.get(key),
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); } };
    // A newer grant for the same node whose own delivery was never acknowledged.
    const newer = f.grants.issue({ nodeId: f.issued.nodeId, generation: f.issued.generation, issuedBy: "test",
      scope: "context_report",
      run: { runId: "run-2", sessionId: f.session.id, binding: { runtime: "synth", runner: 0, pane: "%1", panePid: 101 } } });
    expect(await judgeContextGrantDelivery(f.db, tmux as never, f.issued.nodeId)).toBe("not_delivered");
    expect(f.grants.get(f.issued.grantId)?.revokedAt).toBeNull();
    expect(f.grants.get(newer.grantId)?.revokeReason).toBe("credential_not_received");
    // The delivered grant keeps its own record even though a sibling was revoked in the same pass.
    expect(env.get(contextGrantReceivedKey(f.issued.grantId))).toBe("1");
  });

  it("judges a late identity's delivery before it binds the credential", async () => {
    const f = grantFixture("zero");
    const home = mkdtempSync(join(tmpdir(), "openrig-late-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    vi.stubEnv("OPENRIG_HOME", home);
    const dir = join(home, "state", "launch-results", "dev-ctx@ctx-rig");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "att-1.json");
    writeFileSync(file, JSON.stringify({ format: 1, attempt: "att-1", harness: "ctx", nativeRef: "ctx-late", producer: "test" }));
    f.sessions.recordLaunchResultFile(f.session.id, file);
    // The acknowledgement never arrived, and reading it yields before the bind is allowed to proceed.
    const tmux = { getSessionEnv: async () => { await Promise.resolve(); return undefined; }, unsetSessionEnv: async () => {} };
    f.sessions.judgeContextGrantDelivery = (nodeId: string) => judgeContextGrantDelivery(f.db, tmux as never, nodeId);
    expect(await f.sessions.fillLateLaunchRecord(f.session.id, "ctx")).toBe(true);
    // A credential that never reached the runner is revoked before the bind, so it is never activated.
    expect(f.grants.get(f.issued.grantId)?.revokedAt).toBeTruthy();
    expect(f.grants.get(f.issued.grantId)?.activatedAt).toBeNull();
  });

  it("keeps a successor's delivered credential after a handover creates a new session row for the same generation", async () => {
    const f = grantFixture("zero");
    const generation = f.sessions.currentOccupantTenure(f.node.id)!.generationUuid;
    // Real tmux: the acknowledgement lives only in the session it was written to, never in another session's env.
    const envBySession = new Map<string, Map<string, string>>();
    envBySession.set(f.session.sessionName, new Map([[contextGrantReceivedKey(f.issued.grantId), "1"]]));
    const tmux = {
      getSessionEnv: async (session: string, key: string) => envBySession.get(session)?.get(key),
      unsetSessionEnv: async (session: string, key: string) => { envBySession.get(session)?.delete(key); },
    };
    // A handover continues the SAME occupant generation in a NEW session row (a pane swap at cutover) -
    // the acknowledgement above never moves with it, same as a real tmux environment never would.
    f.sessions.registerSession(f.node.id, "dev-ctx2@ctx-rig", "handover", generation);
    // One binding per node: the pane swap re-points the existing binding at the new committed session.
    f.db.prepare("UPDATE bindings SET tmux_session='dev-ctx2@ctx-rig', tmux_pane='%2' WHERE node_id=?").run(f.node.id);
    // Thread any session bindLateIdentity passes through, the same as the real startup.ts wiring would.
    f.sessions.judgeContextGrantDelivery = (nodeId: string, session?: string) =>
      judgeContextGrantDelivery(f.db, tmux as never, nodeId, session);
    const home = mkdtempSync(join(tmpdir(), "openrig-handover-late-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    vi.stubEnv("OPENRIG_HOME", home);
    const dir = join(home, "state", "launch-results", f.session.sessionName);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "att-1.json");
    writeFileSync(file, JSON.stringify({ format: 1, attempt: "att-1", harness: "ctx", nativeRef: "ctx-late", producer: "test" }));
    f.sessions.recordLaunchResultFile(f.session.id, file);
    // Judged by the staging session's own row, the delivered credential must survive a cutover that moved
    // "current" to a different session row of the same generation - a judgment by node alone, discarding
    // which session actually issued and acknowledged this grant, would wrongly revoke it as never received.
    expect(await f.sessions.fillLateLaunchRecord(f.session.id, "ctx")).toBe(true);
    // Kept pending (a pane swap's new pane genuinely doesn't match this grant's own), but never revoked -
    // the credential was delivered, and only that fact is what this judgment may decide.
    expect(f.grants.get(f.issued.grantId)?.revokedAt).toBeNull();
    expect(f.grants.get(f.issued.grantId)?.revokeReason).toBeNull();
  });

  it("keeps a context credential whose acknowledgement could not be read", async () => {
    const f = grantFixture("zero");
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async () => { env.clear(); },
      getSessionEnv: async () => { throw new Error("tmux read failed"); },
      isNativeWindows: false };
    const launch = await runnerGrantIssuer(f.db, tmux as never)({
      nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1", launchGeneration: f.issued.generation,
    } as never, "synth", "run-1", 0, "context_report");
    await launch.finish(true);
    // An unreadable acknowledgement is not evidence of non-delivery, so the grant is kept.
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();
  });

  it("keeps the launch successful and names context reporting when grant issuance fails", async () => {
    const dir = presetDir("launch_result: true\ncontext_reports: true\n");
    const tmux = { sendShellCommand: async (_session: string, command: string) => {
      const file = /OPENRIG_LAUNCH_RESULT='([^']+)'/.exec(command)?.[1];
      const attempt = /OPENRIG_LAUNCH_ATTEMPT=(\S+)/.exec(command)?.[1];
      if (file && attempt) writeFileSync(file, JSON.stringify({ format: 1, attempt, harness: "ctx", nativeRef: "ctx-chat", producer: "test" }));
      return { ok: true };
    } };
    const adapter = new CommunityHarnessRuntimeAdapter("ctx", { tmux: tmux as never, presetsDir: () => dir,
      launchResultRoot: () => join(dir, "results"), runnerGrants: (async () => { throw new Error("issuance failed"); }) as never });
    const result = await adapter.launchHarness({ nodeId: "n1", tmuxSession: "dev-ctx@ctx-rig", launchGeneration: "g1" } as never,
      { name: "dev-ctx@ctx-rig" });
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual(["Context reporting unavailable for this launch."]);
    expect(JSON.stringify(result)).not.toContain("install-token");
  });

  it("revokes the grant and reports credential_unavailable when the credential never arrived", async () => {
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const home = mkdtempSync(join(tmpdir(), "ctx-unreceived-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const presets = join(home, "community-harnesses");
    mkdirSync(presets);
    writeFileSync(join(presets, "ctx.yaml"), "format: 1\nname: ctx\ncommand: ctx-launch\nmaintainer: Example\nlimits: []\nlaunch_result: true\ncontext_reports: true\n");
    const previousHome = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = home;
    cleanups.push(() => { if (previousHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previousHome; });
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    // No delivery acknowledgement: the shell never read the private value.
    launch.dispatched();
    await launch.finish(true);
    const grant = f.grants.get(launch.grantId);
    expect(grant?.revokedAt).toBeTruthy();
    expect(grant?.revokeReason).toBe("credential_not_received");
    expect(f.grants.activeForNode(f.node.id)).toBeNull();
    const store = new ContextUsageStore(f.db, { stateDir: "/unused",
      runnerObservations: { getRunnerObservation: () => ({ report: null, reason: "no_data" }) } });
    expect(store.getForNode(f.node.id, "dev-ctx@ctx-rig").reason).toBe("credential_unavailable");
  });

  it("keeps the grant and its delivery acknowledgement when the credential arrived", async () => {
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    const marker = `OPENRIG_CONTEXT_GRANT_RECEIVED_${launch.grantId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
    // The launch shell read the private value and acknowledged the delivery.
    env.set(marker, "1");
    launch.dispatched();
    await launch.finish(true);
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();
    expect(f.grants.activeForNode(f.node.id)?.grantId).toBe(launch.grantId);
    // The acknowledgement is the durable record of delivery, so a successful launch keeps it.
    expect(env.get(marker)).toBe("1");
  });

  it("revokes the grant when the launch succeeded but no delivery was acknowledged", async () => {
    // A harness that is ready implies its launch shell ran, so the acknowledgement must be
    // present. Its absence means the credential never reached the runner, whatever the
    // shell reported.
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    launch.dispatched();
    await launch.finish(true);
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeTruthy();
    expect(f.grants.get(launch.grantId)?.revokeReason).toBe("credential_not_received");
    expect(f.grants.activeForNode(f.node.id)).toBeNull();
  });

  it("keeps the bootstrap key in tmux while the identity is still unconfirmed, for a shell that hasn't read it yet", async () => {
    // The wrap script may not have run yet (a staged/typed dispatch, a slow-starting preset). Clearing the
    // bootstrap key here, before that shell gets its one chance to read it, would make a genuinely-delivered
    // credential look never-received to the late bind - a false negative caused by our own cleanup timing,
    // not an actual launch failure.
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    const bootstrapKey = runGrantBootstrapKey(launch.grantId);
    expect(env.has(bootstrapKey)).toBe(true);
    launch.dispatched();
    await launch.finish(false, { identityUnconfirmed: true });
    // Still here: a shell that starts later can still read it.
    expect(env.has(bootstrapKey)).toBe(true);
  });

  it("keeps the grant and leaves the acknowledgement in place when the identity is still unconfirmed", async () => {
    // Delivery is undecided: the shell may not have run yet. The grant stays, and the
    // acknowledgement state is left alone so a late identity can still judge it.
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    launch.dispatched();
    await launch.finish(false, { identityUnconfirmed: true });
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();
    expect(f.grants.activeForNode(f.node.id)?.grantId).toBe(launch.grantId);
  });

  it("binds a late identity when the credential was acknowledged, and revokes it when it was not", async () => {
    // The late identity is where a kept context credential activates. An acknowledgement
    // present means the credential arrived, so it binds; an absent one means it never did,
    // and the grant is revoked rather than bound to a seat that cannot report.
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    const ack = contextGrantReceivedKey(launch.grantId);
    launch.dispatched();
    await launch.finish(false, { identityUnconfirmed: true });
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();

    // The acknowledgement arrives after the unconfirmed finish.
    env.set(ack, "1");
    const judge = async () => { await judgeContextGrantDelivery(f.db, tmux as never, f.node.id, "dev-ctx@ctx-rig"); };
    await judge();
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();
    expect(f.grants.activeForNode(f.node.id)?.grantId).toBe(launch.grantId);
  });

  it("fillLateLaunchRecord bounds cleanup even when no late record ever arrives", async () => {
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    const bootstrapKey = runGrantBootstrapKey(launch.grantId);
    launch.dispatched();
    await launch.finish(false, { identityUnconfirmed: true });
    expect(env.has(bootstrapKey)).toBe(true);
    f.sessions.judgeContextGrantDelivery = (nodeId) => judgeContextGrantDelivery(f.db, tmux as never, nodeId, "dev-ctx@ctx-rig").then(() => {});
    // No launch-result file is ever recorded: the launcher truly never supplies an identity, not just slowly.
    const issuedAt = Date.parse(f.grants.get(launch.grantId)!.issuedAt);
    const stillEarly = () => new Date(issuedAt + 5 * 60_000);
    expect(await f.sessions.fillLateLaunchRecord(f.session.id, "ctx", stillEarly)).toBe(false);
    expect(env.has(bootstrapKey)).toBe(true);
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();
    const pastBound = () => new Date(issuedAt + 11 * 60_000);
    expect(await f.sessions.fillLateLaunchRecord(f.session.id, "ctx", pastBound)).toBe(true);
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeTruthy();
    expect(f.grants.get(launch.grantId)?.revokeReason).toBe("credential_not_received");
    expect(env.has(bootstrapKey)).toBe(false);
  });

  it("fillLateLaunchRecord's overdue bound never activates a grant via reconciliation when delivery can't be confirmed", async () => {
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    // Never dispatched or activated through a real launch - exactly the shape reconcileBinding's
    // own pane/runtime match would pick up on its own, with no judgment behind it yet.
    const pending = f.grants.issue({ nodeId: f.issued.nodeId, generation: f.issued.generation, issuedBy: "test",
      scope: "context_report", run: { runId: "run-2", sessionId: f.session.id,
        binding: { runtime: "ctx", runner: 0, pane: "%1", panePid: 101 } } });
    f.sessions.judgeContextGrantDelivery = () => Promise.reject(new Error("tmux unreachable")).catch(() => "unknown" as const);
    const issuedAt = Date.parse(pending.issuedAt);
    const pastBound = () => new Date(issuedAt + 11 * 60_000);
    expect(await f.sessions.fillLateLaunchRecord(f.session.id, "ctx", pastBound)).toBe(true);
    // The judgment couldn't confirm anything either way, so the grant stays exactly as it was:
    // neither activated (an unconfirmed credential never grants authority) nor revoked (an
    // unreadable acknowledgement is not evidence of non-delivery either).
    expect(f.grants.get(pending.grantId)?.activatedAt).toBeNull();
    expect(f.grants.get(pending.grantId)?.revokedAt).toBeNull();
  });

  it("judgeContextGrantDelivery never revokes a staged successor's grant against the incumbent's session", async () => {
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    // A staged successor's grant: its own generation, no managed session row yet (per
    // runnerGrantIssuer's own comment - "no managed row until cutover").
    const successorGrant = f.grants.issue({ nodeId: f.issued.nodeId, generation: "successor-gen", issuedBy: "test",
      scope: "context_report", run: { runId: "run-2", binding: { runtime: "ctx", runner: 0, pane: "%1", panePid: 202 } } });
    const env = new Map<string, string>();
    const tmux = { getSessionEnv: async (_session: string, key: string) => env.get(key),
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); } };
    // Checked against the incumbent's own session, which never holds the successor's ack.
    expect(await judgeContextGrantDelivery(f.db, tmux as never, f.issued.nodeId, "dev-ctx@ctx-rig")).toBe("not_delivered");
    expect(f.grants.get(f.issued.grantId)?.revokedAt).toBeTruthy();
    // The successor's own grant is untouched: a different generation, scoped out of this judgment.
    expect(f.grants.get(successorGrant.grantId)?.revokedAt).toBeNull();
  });

  it("revokes a kept context credential at the late bind when it was never delivered", async () => {
    // No acknowledgement: the credential never reached the runner. A late identity must not
    // bind it to a seat that cannot report.
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    const bootstrapKey = runGrantBootstrapKey(launch.grantId);
    launch.dispatched();
    await launch.finish(false, { identityUnconfirmed: true });
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();
    expect(env.has(bootstrapKey)).toBe(true);

    // No acknowledgement ever arrives.
    expect(await judgeContextGrantDelivery(f.db, tmux as never, f.node.id, "dev-ctx@ctx-rig")).toBe("not_delivered");
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeTruthy();
    expect(f.grants.get(launch.grantId)?.revokeReason).toBe("credential_not_received");
    expect(f.grants.activeForNode(f.node.id)).toBeNull();
    // A settled grant drops its acknowledgement, so no stale ACK outlives the grant it describes.
    expect(env.has(contextGrantReceivedKey(launch.grantId))).toBe(false);
    // A never-delivered credential doesn't leak its raw token in the tmux session forever either.
    expect(env.has(bootstrapKey)).toBe(false);
  });

  it("keeps an activated kept context credential whose delivery was acknowledged", async () => {
    const f = grantFixture("null");
    f.db.prepare("UPDATE nodes SET runtime='ctx' WHERE id=?").run(f.node.id);
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    launch.dispatched();
    env.set(contextGrantReceivedKey(launch.grantId), "1");
    await launch.finish(false, { identityUnconfirmed: true });

    // The shell acknowledged the delivery, so the late bind keeps this credential.
    expect(await judgeContextGrantDelivery(f.db, tmux as never, f.node.id, "dev-ctx@ctx-rig")).toBe("delivered");
    expect(f.grants.get(launch.grantId)?.revokedAt).toBeNull();
  });

  it("writes the unreceived marker in the POSIX context script when the private value is absent", async () => {
    const f = grantFixture("null");
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: false };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    const marker = `OPENRIG_CONTEXT_GRANT_RECEIVED_${launch.grantId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
    // The launch side is what writes the acknowledgement: after a successful read and
    // removal, the credential is delivered, and the shell says so before exec.
    const wrapped = launch.wrap("ctx-launch");
    expect(wrapped).toContain(marker);
    // The acknowledgement write belongs to the SUCCESS branch.
    expect(wrapped).toContain("else printf");
    const successBranch = wrapped.slice(0, wrapped.indexOf("else printf"));
    expect(successBranch).toContain(`${marker} 1`);
    // The failure branch must not claim a delivery.
    expect(wrapped.slice(wrapped.indexOf("else printf"))).not.toContain(marker);
  });

  it("writes the unreceived marker in the native-Windows context step when the private value is absent", async () => {
    const f = grantFixture("null");
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: true };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    const marker = `OPENRIG_CONTEXT_GRANT_RECEIVED_${launch.grantId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;
    // The native path has its own context-report step, and it must acknowledge the
    // delivery the same way: otherwise a Windows launch that never received the
    // credential leaves the grant standing.
    const wrapped = launch.wrap(renderWindowsLaunchArgv([process.execPath, "-e", "process.stdout.write('ok')"]));
    expect(wrapped).toContain(marker);
    const successBranch = wrapped.slice(0, wrapped.indexOf("} else {"));
    expect(successBranch).toContain(marker);
    expect(wrapped.slice(wrapped.indexOf("} else {"))).not.toContain(marker);
  });

  it("keeps the native context step's error preference from aborting the launch", async () => {
    const f = grantFixture("null");
    const env = new Map<string, string>();
    const tmux = { getPanePid: async () => 101,
      setSessionEnv: async (_session: string, key: string, value: string) => { env.set(key, value); },
      unsetSessionEnv: async (_session: string, key: string) => { env.delete(key); },
      getSessionEnv: async (_session: string, key: string) => env.get(key),
      isNativeWindows: true };
    const issuer = runnerGrantIssuer(f.db, tmux as never);
    const launch = await issuer({ nodeId: f.issued.nodeId, tmuxSession: "dev-ctx@ctx-rig", tmuxPane: "%1",
      launchGeneration: f.issued.generation } as never, "ctx", "run-1", 0, "context_report");
    const wrapped = launch.wrap(renderWindowsLaunchArgv([process.execPath, "-e", "process.stdout.write('ok')"]));
    // Native stderr under 'Stop' aborts the launch, so the acknowledgement write and the
    // key cleanup run with 'Continue' and the prior value is restored right after.
    const ackWrite = wrapped.indexOf("OPENRIG_CONTEXT_GRANT_RECEIVED_");
    expect(ackWrite).toBeGreaterThan(-1);
    // The scope around the acknowledgement write is 'Continue', and 'Stop' is restored
    // right after it, so a native command's stderr cannot abort the launch.
    const scopeBefore = wrapped.lastIndexOf("$ErrorActionPreference = 'Continue'", ackWrite);
    const scopeAfter = wrapped.indexOf("$ErrorActionPreference = 'Stop'", ackWrite);
    expect(scopeBefore).toBeGreaterThan(-1);
    expect(scopeAfter).toBeGreaterThan(ackWrite);
    // And the key cleanup is inside a 'Continue' scope too: native stderr while removing
    // the private key must not abort the launch.
    const cleanup = wrapped.indexOf("'-r'");
    expect(cleanup).toBeGreaterThan(-1);
    const cleanupScope = wrapped.lastIndexOf("$ErrorActionPreference = 'Continue'", cleanup);
    expect(cleanupScope).toBeGreaterThan(-1);
    expect(wrapped.lastIndexOf("$ErrorActionPreference = 'Stop'", cleanup)).toBeLessThan(cleanup);
  });
});
