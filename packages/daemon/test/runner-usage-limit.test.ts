import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { runtimeRungInventory } from "../src/domain/activity-taxonomy.js";
import { activityRoutes, restoredRunnerHookEvidence, restoredUsageLimitEvidence } from "../src/routes/activity.js";
import { RunnerCore } from "../src/adapters/pi-runner.js";
import { readWatchdogUsageLimitState } from "../src/domain/watchdog-usage-limit.js";

// An OMP seat's provider usage limit, from the real runner core through the real activity route, into OpenRig's limit
// state (the seat oracle and the store's held limit) and the watchdog's usage-limit reader. The runner events are
// OMP 19.3.0's (see omp-runner-usage-limit.test.ts).

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const LIMIT_BODY = `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."}}`;

function fixture() {
  const clock = { now: Date.parse("2026-12-17T20:50:40.000Z") };
  const db = createFullTestDb();
  cleanups.push(() => db.close());
  const rigs = new RigRepository(db);
  const node = rigs.addNode(rigs.createRig("usage-limit").id, "dev.a", { runtime: "omp" });
  const sessions = new SessionRegistry(db);
  const session = sessions.registerSession(node.id, "dev-a@usage-limit");
  sessions.updateStatus(session.id, "running");
  const generation = sessions.currentOccupantTenure(node.id)!.generationUuid;
  const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => new Date(clock.now),
    resolveOccupantGeneration: id => sessions.currentOccupantTenure(id)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (id, gen) => sessions.isOccupantGenerationRegistered(id, gen) });
  // The daemon's wiring of the oracle's restore hooks (startup.ts).
  const newOracle = () => new SeatActivityService({ tmux: { readPaneLastActivity: async () => null }, defaultWindowSeconds: 3,
    now: () => new Date(clock.now), restoreHookEvidence: (seat, runtime) => restoredRunnerHookEvidence(store, seat, runtime),
    restoreUsageLimitEvidence: (seat, runtime) => restoredUsageLimitEvidence(store, seat, runtime) });
  let oracle = newOracle();
  oracle.declareRungInventory({ seatNodeId: node.id, sessionName: session.sessionName }, runtimeRungInventory("omp"));
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore" as never, store as never);
    c.set("activityHookToken" as never, "fixture-token" as never);
    c.set("seatActivityService" as never, oracle as never);
    await next();
  });
  app.route("/api/activity", activityRoutes);
  const posts: Record<string, unknown>[] = [];
  const core = new RunnerCore({ sendRpc: () => {}, mirrorLine: () => {}, mirrorAppend: () => {}, writeSidecar: () => {},
    sessionFileExists: () => true, postActivity: payload => { posts.push(payload); }, now: () => new Date(clock.now).toISOString() },
  { sessionName: session.sessionName, nodeId: node.id, generation }, { runtime: "omp" });
  core.start();
  /** OMP's events through the runner; what it posts goes to the daemon's route, as its io sends it. */
  async function omp(...events: Record<string, unknown>[]) {
    for (const event of events) core.handlePiLine(JSON.stringify(event));
    for (const payload of posts.splice(0)) {
      if (!payload.hookEvent) continue;
      const response = await app.request("/api/activity/hooks", { method: "POST",
        headers: { authorization: "Bearer fixture-token", "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      expect(response.status).toBe(200);
    }
  }
  const failure = (wait: string) => ({ role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic",
    model: "claude-example", stopReason: "error", timestamp: clock.now - 3, errorStatus: 429, errorId: 659456,
    errorMessage: `${LIMIT_BODY}${wait}`, duration: 2, completedAt: clock.now });
  /** A run OMP ends on a usage limit it won't retry. */
  const limitedRun = (wait: string) => omp({ type: "agent_start" }, { type: "turn_start" },
    { type: "message_end", message: failure(wait) }, { type: "turn_end", message: failure(wait) },
    { type: "auto_retry_end", success: false, attempt: 1, finalError: "exceeds retry.maxDelayMs" },
    { type: "agent_end", isTerminal: true });
  const nextTurn = () => omp({ type: "agent_start" }, { type: "turn_start" });
  const watchdog = () => readWatchdogUsageLimitState({ db, activity: store, now: () => new Date(clock.now) }, session.sessionName);
  const restart = async () => { oracle = newOracle(); await oracle.pollAllRunningTmuxSeats(db); };
  return { clock, node, session, store, omp, limitedRun, nextTurn, watchdog, restart, state: () => oracle.getSeatState(node.id)! };
}

describe("an OMP seat's typed usage limit", () => {
  it("is the seat's limit state, with its provider and the reset the provider stated, which the watchdog reads", async () => {
    const f = fixture();
    const asOf = new Date(f.clock.now).toISOString(), resetsAt = new Date(f.clock.now + 7_200_000).toISOString();
    await f.limitedRun(" retry-after-ms=7200000");
    expect(f.state()).toMatchObject({ activity: "unknown", needsInput: { count: 0 },
      usageLimit: { rung: "lifecycle-hooks", observedAt: asOf, resetsAt, provider: "anthropic" } });
    const held = f.store.latestHeldUsageLimit({ nodeId: f.node.id, sessionName: f.session.sessionName, runtime: "omp" });
    expect(held).toMatchObject({ rawEvent: "at_limit", rawSubtype: "usage_limit", reason: "usage_limit", resetsAt, limitProvider: "anthropic" });
    expect(f.watchdog()).toMatchObject({ limit: { asOf, resetsAt, provider: "anthropic" } });
    expect(f.watchdog()).not.toHaveProperty("clearedAt");
    // Past the hook's freshness window and across a daemon restart, the limit still holds until its reset.
    f.clock.now += 30 * 60_000;
    await f.restart();
    expect(f.state().usageLimit).toMatchObject({ resetsAt, provider: "anthropic" });
    expect(f.watchdog()?.limit).toMatchObject({ asOf, resetsAt });
    f.clock.now = Date.parse(resetsAt);
    expect(f.watchdog()?.limit).toBeNull();
  });

  it("without a stated reset holds the limit with none, and gives the watchdog no reset to hold a wake to", async () => {
    const f = fixture();
    await f.limitedRun("");
    expect(f.state()).toMatchObject({ activity: "unknown", usageLimit: { resetsAt: null, provider: "anthropic" } });
    expect(f.watchdog()).toMatchObject({ limit: null });
  });

  it("is cleared by the seat's next working turn", async () => {
    const f = fixture();
    await f.limitedRun(" retry-after-ms=7200000");
    const limitAt = f.watchdog()!.limit!.asOf;
    f.clock.now += 1_000;
    await f.nextTurn();
    expect(f.state()).toMatchObject({ activity: "working", usageLimit: null });
    expect(f.store.latestHeldUsageLimit({ nodeId: f.node.id, sessionName: f.session.sessionName, runtime: "omp" })).toBeNull();
    const cleared = f.watchdog()!;
    expect(Date.parse(cleared.clearedAt!)).toBeGreaterThan(Date.parse(limitAt));
    expect(cleared.limit).toBeNull();
    await f.restart();
    expect(f.state().usageLimit ?? null).toBeNull();
  });

  it("keeps an ordinary model error out of the limit state", async () => {
    const f = fixture();
    const auth = { role: "assistant", provider: "anthropic", stopReason: "error", errorStatus: 401, errorId: 16781312,
      errorMessage: "401 authentication_error: invalid x-api-key", completedAt: f.clock.now };
    await f.omp({ type: "agent_start" }, { type: "message_end", message: auth }, { type: "turn_end", message: auth },
      { type: "agent_end", isTerminal: true });
    expect(f.state()).toMatchObject({ needsInput: { count: 1, reason: "runtime_error" } });
    expect(f.state().usageLimit ?? null).toBeNull();
    expect(f.store.latestHeldUsageLimit({ nodeId: f.node.id, sessionName: f.session.sessionName, runtime: "omp" })).toBeNull();
    expect(f.watchdog()?.limit).toBeNull();
  });

  it("keeps a limit's stated reset and provider only on the typed post from the seat's own runtime", async () => {
    const f = fixture();
    const record = (over: Record<string, unknown>) => f.store.recordHookEvent({ sessionName: f.session.sessionName,
      runtime: "omp", hookEvent: "at_limit", subtype: "usage_limit", occurredAt: new Date(f.clock.now).toISOString(),
      resetsAt: new Date(f.clock.now + 60_000).toISOString(), limitProvider: "anthropic", limitAccount: "account-a", ...over });
    const typed = record({});
    expect(typed.ok && typed.activity).toMatchObject({ limitProvider: "anthropic", limitAccount: "account-a",
      resetsAt: new Date(f.clock.now + 60_000).toISOString() });
    for (const over of [{ hookEvent: "Notification", subtype: "runtime_error" }, { runtime: "claude-code" },
      { resetsAt: new Date(f.clock.now - 1).toISOString(), limitProvider: null, limitAccount: null }]) {
      const result = record(over);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.activity.resetsAt ?? null).toBeNull();
      expect(result.activity.limitProvider ?? null).toBeNull();
    }
  });
});
