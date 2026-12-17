import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { loadCommunityHarnessPreset } from "../src/domain/community-harness-presets.js";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { runnerGrantIssuer } from "../src/domain/runner-grant-launch.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { RunnerChannel } from "../src/domain/runner-channel.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { CommunityHarnessRuntimeAdapter } from "../src/adapters/community-harness-runtime-adapter.js";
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
});
