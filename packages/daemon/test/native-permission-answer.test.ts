// Slice 15: a person answers a seat's own Claude Code permission prompt from where they are. The prompt's PermissionRequest
// hook submits it on the runner permission route as a native ask; these cells drive that route, the queue, Mission
// Control's answer route and the activity hook ingress as the daemon wires them, and the real hook process against them
// over HTTP. PM's acceptance list: a clear yes and no, a matching / non-matching / unclear condition, a late answer, a
// missing person, a concurrent terminal answer, a restart, two surfaces; and the runner path unchanged beside it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { runWakeLadderTick, PROMPT_ALERT_TAG } from "../src/domain/queue-wake-ladder.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { activityRoutes } from "../src/routes/activity.js";
import { queueRoutes } from "../src/routes/queue.js";
import { attentionRoutes } from "../src/routes/attention.js";
import type { AttentionRead } from "../src/attention-surface.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { createStuckSweepStatus, runStuckSweep } from "../src/domain/queue-stuck-sweep.js";
import { nativeAskHoldsPrompt, openStagedAsk, withdrawStagedSuccessorAsks } from "../src/domain/runner-permissions.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const require = createRequire(import.meta.url);
const relay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  claudeToolCallFingerprint: (sessionId: string, agentId: string | null, tool: string, input: unknown) => string | null };
const HOOK_SCRIPT = fileURLToPath(new URL("../assets/plugins/openrig-core/hooks/scripts/permission-answer.cjs", import.meta.url));
const hook = require("../assets/plugins/openrig-core/hooks/scripts/permission-answer.cjs") as { WINDOW_SECONDS: number };

const PERSON = "ada@external", OTHER_PERSON = "dana@external", SEAT = "dev-impl@perm-rig", INSTALL = "install-token";
const DECIDER = "lead@perm-rig", ROUTE = "conversation-0123456789ab@kernel", OTHER_ROUTE = "conversation-ba9876543210@kernel";
const CONVERSATION = "claude-session-1";
const COMMAND = { command: "git push origin docs", description: "Push the docs branch" };
const person = (id: string) => ({ entityId: id, class: "human" as const, displayName: id, address: `${id}@external`,
  connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "unused", role: "primary" as const, handle: `U${id.toUpperCase()}` }],
  prefs: { deliveryClass: "A" as const } });
const LONG_PERSON_WORDS = '  Please keep my whole explanation, including "quotes" and \\paths.\r\n'
  + "This paragraph gives the agent context for my answer. ".repeat(50)
  + "\n\nOnly if it's the test file — keep the other files untouched. 🐈\n  ";
const NATIVE_OPTIONS = [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
const RUNNER_OPTIONS = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }];

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture(options: { owner?: string | null; people?: string[]; decider?: string | null; stopping?: Promise<void>; studioUrl?: string } = {}) {
  const people = { ok: true as const, entities: (options.people ?? ["ada"]).map(person) };
  const db = createAllMigrationsTestDb();
  cleanups.push(() => db.close());
  const bus = new EventBus(db);
  const rigs = new RigRepository(db);
  const rig = rigs.createRig("perm-rig");
  const node = rigs.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
  const sessions = new SessionRegistry(db);
  const occupy = (kind?: "handover") => {
    const session = sessions.registerSession(node.id, SEAT, kind);
    sessions.updateStatus(session.id, "running");
  };
  occupy();
  const queueRepo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => people,
    transport: { send: async () => ({ ok: true, verified: true, sent: true }) },
    ...(options.decider !== undefined ? { permissionDecider: () => options.decider ? { session: options.decider } : null } : {}) });
  if (options.decider !== undefined) queueRepo.attachOutbox(new OutboxHandler(db));
  const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo, actionLog: new MissionControlActionLog(db) });
  const store = new AgentActivityStore({ db, eventBus: bus,
    resolveOccupantGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (id, generation) => sessions.isOccupantGenerationRegistered(id, generation) });
  const stream = new StreamStore(db, bus);
  // A person is chosen for the seat unless a case says otherwise (`owner: null`): a native prompt asks the chosen person or
  // the work's return route, never the default person by implication.
  const owner = options.owner === undefined ? PERSON : options.owner;
  if (owner) db.prepare("UPDATE nodes SET permissions_to = ? WHERE id = ?").run(owner, node.id);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore" as never, store as never);
    c.set("activityHookToken" as never, INSTALL as never);
    c.set("sessionRegistry" as never, sessions as never);
    c.set("eventBus" as never, bus as never);
    c.set("queueRepo" as never, queueRepo as never);
    c.set("rigRepo" as never, rigs as never);
    c.set("missionControlWriteContract" as never, contract as never);
    c.set("streamStore" as never, stream as never);
    if (options.stopping) c.set("daemonStopping" as never, options.stopping as never);
    if (options.studioUrl) c.set("studioUrl" as never, (() => options.studioUrl) as never);
    await next();
  });
  app.route("/api/activity", activityRoutes);
  app.route("/api/mission-control", missionControlRoutes());
  app.route("/api/queue", queueRoutes());
  app.route("/api/attention", attentionRoutes());

  const generation = () => sessions.currentOccupantTenure(node.id)!.generationUuid;
  const json = async (response: Response) => ({ status: response.status, body: await response.json() as Record<string, unknown> });
  const auth = { authorization: `Bearer ${INSTALL}`, "Content-Type": "application/json" };
  const post = async (path: string, body: unknown, headers: Record<string, string> = auth) =>
    json(await app.request(path, { method: "POST", headers, body: JSON.stringify(body) }));
  let invocations = 0;
  /** The seat's Claude Code PermissionRequest hook submits its prompt, as permission-answer.cjs does. */
  const submit = async (overrides: Record<string, unknown> = {}, action: Record<string, unknown> = {}) => {
    const invocation = `invocation-${++invocations}`;
    const tool = String(action.tool ?? "Bash"), input = action.input ?? COMMAND, agent = (action.agent as string | null | undefined) ?? null;
    return post("/api/activity/permission-requests", { sessionName: SEAT, nodeId: node.id,
      generation: "generation" in overrides ? overrides.generation : generation(), runtime: "claude-code",
      nativeHook: "claude-code", nativeRef: CONVERSATION, turnId: invocation, requestId: invocation, holdSeconds: hook.WINDOW_SECONDS,
      action: { tool, input, agent, callFingerprint: relay.claudeToolCallFingerprint(CONVERSATION, agent, tool, input) },
      toolCall: { title: tool, kind: tool }, options: NATIVE_OPTIONS, occurredAt: new Date().toISOString(), ...overrides });
  };
  /** A runner seat's own request, unchanged by this slice. */
  const submitRunner = async (overrides: Record<string, unknown> = {}) => post("/api/activity/permission-requests", { sessionName: SEAT,
    nodeId: node.id, generation: generation(), nativeRef: "conversation-1", turnId: "1", requestId: "7",
    toolCall: { title: "Edit src/app.ts", kind: "edit" }, options: RUNNER_OPTIONS, occurredAt: "2026-10-30T05:00:00.000Z", ...overrides });
  const read = async (askId: string) => json(await app.request(`/api/activity/permission-requests/${askId}?waitSeconds=0`, { headers: auth }));
  const readWaiting = async (askId: string, seconds: number) =>
    json(await app.request(`/api/activity/permission-requests/${askId}?waitSeconds=${seconds}`, { headers: auth }));
  const withdraw = (askId: string, reason: string) => post(`/api/activity/permission-requests/${askId}/withdraw`, { reason });
  const taken = (askId: string, optionId: string) => post(`/api/activity/permission-requests/${askId}/taken`, { optionId });
  /** A person answers in Steering: one offered option, or their words. */
  const answer = (askId: string, choice: { optionId?: string; decision?: string }, actor = PERSON) => post("/api/mission-control/action",
    { verb: "answer", qitemId: askId, actorSession: actor, ...(choice.optionId ? { questionId: "permission", optionId: choice.optionId } : {}),
      ...(choice.decision ? { decision: choice.decision } : {}) }, { "Content-Type": "application/json", "X-OpenRig-Session": actor });
  const act = (qitemId: string, verb: string, actor = PERSON) => post("/api/mission-control/action", { verb, qitemId, actorSession: actor },
    { "Content-Type": "application/json", "X-OpenRig-Session": actor });
  /** `rig seat decide-permission`, from the agent at `decider` (an outside conversation sends no seat header). */
  const decide = (askId: string, optionId: string, decider: string | null, extra: Record<string, unknown> = {}) =>
    post(`/api/activity/permission-requests/${askId}/decide`, { optionId, reason: "", ...extra },
      { "Content-Type": "application/json", ...(decider ? { "X-OpenRig-Session": decider } : {}) });
  /** The seat's activity relay reports a completed Claude tool batch, with its calls' fingerprints. */
  const batch = (calls: Array<{ tool?: string; input?: unknown }>, agent: string | null = null) => post("/api/activity/hooks", {
    runtime: "claude-code", sessionName: SEAT, nodeId: node.id, generation: generation(), hookEvent: "PostToolBatch", hookAgentId: agent,
    occurredAt: new Date().toISOString(),
    toolCallFingerprints: calls.map((call) => relay.claudeToolCallFingerprint(CONVERSATION, agent, call.tool ?? "Bash", call.input ?? COMMAND)) });
  /** Work the person's conversation handed to the seat, with its return route (`rig queue create --return-route auto`):
   *  in progress, or still pending when the seat never claimed it. */
  const routedWork = async (route = ROUTE, state: "in-progress" | "pending" = "in-progress") => {
    const item = await queueRepo.create({ sourceSession: "someone outside a seat", destinationSession: SEAT, body: "Update the docs",
      returnRoute: route, returnRouteBasis: "issued", nudge: false });
    if (state === "in-progress") queueRepo.update({ qitemId: item.qitemId, actorSession: SEAT, state: "in-progress" });
    // Rows made in one millisecond would tie on their creation time; space them so "newest" is the last one made.
    await new Promise((resolve) => setTimeout(resolve, 5));
    return item.qitemId;
  };
  /** A seat's `rig queue create`, through the queue's create route as that seat. */
  const createAs = (sender: string, body: Record<string, unknown>) => post("/api/queue/create", { nudge: false, ...body },
    { "Content-Type": "application/json", "X-OpenRig-Session": sender });
  const notes = (qitemId: string) => queueRepo.listTransitions(qitemId).map((t) => t.transitionNote ?? "");
  const asks = () => queueRepo.list({ limit: 100 }).filter((row) => row.tags?.includes("runner-permission"));
  const rowsTo = (destination: string) => (db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE destination_session = ?").get(destination) as { n: number }).n;
  const permits = () => stream.list({ hintTag: "runner-permission-permit", limit: 100 });
  /** Studio's Needs you: the open card for an ask, or, with `opened`, the card read by id (as History opens it). */
  const card = async (askId: string, opened = false) => {
    const read = await (await app.request(`/api/attention?kind=action${opened ? `&item=${encodeURIComponent(`queue:${askId}`)}` : ""}`)).json() as AttentionRead;
    return opened ? read.detail?.item : read.items.find((item) => item.id === `queue:${askId}`);
  };
  return { db, app, post, node, queueRepo, generation, submit, submitRunner, read, readWaiting, withdraw, taken, answer, act, decide, batch, routedWork,
    createAs, notes, asks, rowsTo, permits, card, relaunch: () => occupy("handover") };
}

const askIdOf = (submitted: { body: Record<string, unknown> }) => String(submitted.body.askId);
/** A time as the ask's record writes it: to the second, in UTC. */
const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

describe("a clear yes or no from the person", () => {
  it.each([
    ["clicks Allow once", { optionId: "allow" }, "allow"],
    ["replies just yes", { decision: "yes" }, "allow"],
    ["clicks Deny", { optionId: "deny" }, "deny"],
    ["replies just no", { decision: "no" }, "deny"],
  ])("when the person %s, it is their own answer, relayed with no agent in between", async (_case, choice, optionId) => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "pending", sourceSession: SEAT, destinationSession: PERSON });
    expect(await f.answer(askId, choice)).toMatchObject({ status: 200 });
    const read = await f.read(askId);
    expect(read.body).toMatchObject({ state: "answered", optionId, native: { hook: "claude-code", answeredAs: "person", by: PERSON } });
    expect(String((read.body.native as { message: string }).message)).toContain(optionId === "allow" ? "Allowed once by ada@external" : "Denied by ada@external");
    // No receiving agent was asked to decide a clear answer, and the person wasn't asked to confirm it.
    expect(f.rowsTo(DECIDER)).toBe(0);
  });

  it("takes Steering's Approve and Deny as the person's own yes and no", async () => {
    const f = fixture({ decider: DECIDER });
    const approved = askIdOf(await f.submit());
    expect(await f.act(approved, "approve")).toMatchObject({ status: 200 });
    expect((await f.read(approved)).body).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "person" } });
    const denied = askIdOf(await f.submit());
    expect(await f.act(denied, "deny")).toMatchObject({ status: 200 });
    expect((await f.read(denied)).body).toMatchObject({ state: "answered", optionId: "deny", native: { answeredAs: "person" } });
    expect(f.rowsTo(DECIDER)).toBe(0);
  });
});

describe("words and conditions go to the receiving agent, which judges the exact action", () => {
  it("keeps an ask-back and a further handoff holding until the current chain closes", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { decision: "yes, for that request" });
    const first = f.db.prepare("SELECT qitem_id FROM queue_items WHERE handed_off_from = ?").get(askId) as { qitem_id: string };
    const { created: second } = await f.queueRepo.handoff({ qitemId: first.qitem_id, fromSession: DECIDER,
      toSession: "other@perm-rig", nudge: false });
    f.db.prepare("UPDATE queue_items SET state = 'blocked' WHERE qitem_id = ?").run(second.qitemId);
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    // The same forwarding form that the native resolver supports on older queue records.
    f.db.prepare("UPDATE queue_items SET state = 'done', closure_reason = 'handed_off_to' WHERE qitem_id = ?").run(first.qitem_id);
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    f.queueRepo.update({ qitemId: second.qitemId, actorSession: "other@perm-rig", state: "done", closureReason: "no-follow-on" });
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
  });

  it("uses the newest addressed successor, including equal-time ties, instead of an older open branch", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    const old = await f.queueRepo.create({ sourceSession: PERSON, destinationSession: DECIDER, body: "old branch", nudge: false });
    f.db.prepare("UPDATE queue_items SET handed_off_from = ?, state = 'blocked' WHERE qitem_id = ?").run(askId, old.qitemId);
    await f.answer(askId, { decision: "yes, for that request" });
    f.db.prepare("UPDATE queue_items SET ts_created = ? WHERE handed_off_from = ?").run("2026-01-01T00:00:00.000Z", askId);
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    await f.decide(askId, "allow", DECIDER);
    expect(f.queueRepo.getById(old.qitemId)?.state).toBe("blocked");
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
  });

  it("keeps an unrepresented handoff holding, still bounded by the original answer window", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { decision: "yes, for that request" });
    f.db.prepare("UPDATE queue_items SET state = 'handed-off', handed_off_to = ? WHERE handed_off_from = ?")
      .run("receiver@elsewhere@other-host", askId);
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    const by = f.queueRepo.getById(askId)!.tags!.find(tag => tag.startsWith("permission-answer-by:"))!;
    const deadline = Date.parse(by.slice("permission-answer-by:".length));
    expect(nativeAskHoldsPrompt(f.db, SEAT, deadline)).toBe(true);
    expect(nativeAskHoldsPrompt(f.db, SEAT, deadline + 1)).toBe(false);
    expect(nativeAskHoldsPrompt(f.db, SEAT, Number.NaN)).toBe(false);
  });

  it("lets a later bare prompt alert reach the existing orchestrator after the word answer is decided", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { decision: "yes, for that request" });
    let now = new Date();
    let episode = "native-ask", prompt = now.toISOString();
    const attemptWake = vi.fn(async (_qitemId: string, _destination: string, _occurrence?: string) => "delivered-ack-pending");
    const tick = () => runWakeLadderTick({ db: f.db, queueRepo: f.queueRepo, now, attemptWake,
      resolveOrchestrator: () => DECIDER, readPromptState: (destination) => destination === SEAT ? "blocked" : "clear", log: () => {},
      readPermissionPrompts: () => [{ destination: SEAT, episode, state: "blocked",
        prompt, observedAt: now.toISOString(), evidenceRef: "fixture prompt" }] });
    const alerts = () => f.queueRepo.list({ limit: 100 }).filter(row => row.tags?.includes(PROMPT_ALERT_TAG));
    await tick();
    expect(alerts()).toHaveLength(0);
    await f.decide(askId, "allow", DECIDER);
    episode = "later-prompt";
    prompt = new Date(now.getTime() + 5 * 60_000).toISOString();
    now = new Date(now.getTime() + 10 * 60_000);
    await tick();
    expect(alerts()).toEqual([expect.objectContaining({ destinationSession: DECIDER, state: "pending" })]);
    expect(attemptWake).toHaveBeenCalledWith(expect.any(String), DECIDER, expect.any(String));
    expect(attemptWake.mock.calls.some(call => call[1] === SEAT)).toBe(false); // wake the owner, never type into the native prompt
  });

  it("does not let newer decided handoffs hide an older ask that still takes an answer", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    const by = new Date(Date.now() + 3600_000).toISOString();
    const tags = JSON.stringify(["runner-permission", "permission-native-hook:claude-code", `permission-answer-by:${by}`]);
    const put = f.db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session,
      state, body, tags, handed_off_to, handed_off_from) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?)`);
    f.db.transaction(() => { for (let n = 0; n < 25; n++) {
      const id = `qitem-closed-native-${n}`, at = new Date(Date.now() + n + 1000).toISOString();
      put.run(id, at, at, SEAT, PERSON, "handed-off", tags, DECIDER, null);
      put.run(`${id}-decider`, at, at, PERSON, DECIDER, "done", null, null, id);
    } })();
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    await f.answer(askId, { optionId: "allow" });
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
  });

  it("keeps the longest answer window inclusive at its boundary and excludes expired history", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit({ holdSeconds: 86400 }));
    const by = f.queueRepo.getById(askId)!.tags!.find(tag => tag.startsWith("permission-answer-by:"))!;
    const deadline = Date.parse(by.slice("permission-answer-by:".length));
    expect(nativeAskHoldsPrompt(f.db, SEAT, deadline)).toBe(true);
    expect(nativeAskHoldsPrompt(f.db, SEAT, deadline + 1)).toBe(false);
    expect(nativeAskHoldsPrompt(f.db, SEAT, Number.NaN)).toBe(false);
    expect(nativeAskHoldsPrompt(f.db, SEAT, Number.POSITIVE_INFINITY)).toBe(false);
    // This is a valid old ask: both creation and its one-day answer window are in the past.
    const old = new Date(deadline - 3 * 86400_000).toISOString();
    f.db.prepare("UPDATE queue_items SET ts_created = ?, tags = ? WHERE qitem_id = ?")
      .run(old, JSON.stringify(["runner-permission", "permission-native-hook:claude-code", "permission-answer-by:" + new Date(deadline - 2 * 86400_000).toISOString()]), askId);
    expect(nativeAskHoldsPrompt(f.db, SEAT, deadline)).toBe(false);
  });

  it("keeps holding an ask passed on with handoff-and-complete until its colleague's row closes, here or on another host", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    const { created } = await f.queueRepo.handoffAndComplete({ qitemId: askId, fromSession: PERSON, toSession: "other@perm-rig", nudge: false });
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "done", closureReason: "handed_off_to" });
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    f.queueRepo.update({ qitemId: created.qitemId, actorSession: "other@perm-rig", state: "done", closureReason: "no-follow-on" });
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
    // The cross-host form closes the source done too, with no successor on this host: it holds until answer-by.
    const remote = askIdOf(await f.submit({ requestId: "req-remote" }));
    f.db.prepare("UPDATE queue_items SET state = 'done', closure_reason = 'handed_off_to', handed_off_to = ? WHERE qitem_id = ?")
      .run("receiver@elsewhere", remote);
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    const by = f.queueRepo.getById(remote)!.tags!.find(tag => tag.startsWith("permission-answer-by:"))!;
    expect(nativeAskHoldsPrompt(f.db, SEAT, Date.parse(by.slice("permission-answer-by:".length)) + 1)).toBe(false);
  });

  it("releases the prompt-alert hold after a word answer is decided on its handoff", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    await f.answer(askId, { decision: "yes, for that request" });
    expect(f.queueRepo.getById(askId)?.state).toBe("handed-off");
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    await f.decide(askId, "allow", DECIDER, { reason: "the action meets the answer" });
    expect(f.queueRepo.getById(askId)?.state).toBe("handed-off");
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
  });

  it("allows the action when it meets the person's condition, as the agent's judgment", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    // The person's receipt says what the record keeps: their words as theirs, and the decision as the agent's judgment.
    expect(await f.answer(askId, { decision: "yes, as long as it's the docs branch" })).toMatchObject({ status: 200, body: { answer: {
      message: `Your words on ${askId} went to ${DECIDER}, the receiving agent, which judges whether this exact action meets them. Its decision`
        + ` is recorded as its judgment, not your own answer, with your words as you gave them. ${SEAT}'s prompt waits until then, and is also open in the seat's terminal.` } } });
    expect(f.rowsTo(DECIDER)).toBe(1);
    // The receiving agent is told to judge the condition itself, and to ask back only when it can't tell: a condition it
    // can judge isn't a reason for a second round with the person.
    const told = f.queueRepo.list({ limit: 100 }).find((row) => row.destinationSession === DECIDER)!.body;
    expect(told).toContain("A condition is theirs to set and yours to judge: when this exact action plainly meets it, allow it; when it plainly doesn't, take the reject option with their words in your reason.");
    expect(told).toContain("If you can't tell what they meant, or whether this exact action meets their condition, ask them back");
    expect(told).not.toContain("unclear or conditional");
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    const decided = await f.decide(askId, "allow", DECIDER, { reason: "it pushes the docs branch, which is their condition" });
    expect(decided.body).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "agent", by: DECIDER,
      said: "yes, as long as it's the docs branch" } });
    expect(String((decided.body.native as { message: string }).message)).toMatch(/^Allowed once: lead@perm-rig, deciding on the person's answer, judged that this exact action meets it/);
  });

  // The person is told who decides ("Your answer went to … to decide; … is waiting"). That note stayed open after the receiving agent
  // decided, still saying the seat was waiting.
  it("closes the person's note that their words went to the receiving agent once that agent decides", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { decision: "yes, as long as it's the docs branch" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const noticeId = `qitem-runner-permission-passed-${askId.replace(/^qitem-runner-permission-/, "")}`;
    expect(f.queueRepo.getById(noticeId)).toMatchObject({ state: "pending", humanIntent: "update", destinationSession: PERSON });
    await f.decide(askId, "allow", DECIDER, { reason: "it pushes the docs branch, which is their condition" });
    expect(f.queueRepo.getById(noticeId)).toMatchObject({ state: "done" });
    expect(f.notes(noticeId).at(-1)).toBe(`runner-permission-decided-closes-note: ${DECIDER} decided ${askId} (allow), so this note is closed.`);
    // Deciding again changes nothing, and the note stays closed once.
    await f.decide(askId, "deny", DECIDER, { reason: "again" });
    expect(f.notes(noticeId).filter((note) => note.startsWith("runner-permission-decided-closes-note"))).toHaveLength(1);
  });

  // The note is keyed by the row the person answered; a decision can name any row of the request's handoff line (the root, which the
  // note itself prints in its "rig seat decide-permission <id>", or the live successor). Each closes that note once.
  it("closes the note whichever row of the request's handoff line the decision names: its root, or its live successor", async () => {
    for (const by of ["root", "live"] as const) {
      const f = fixture({ decider: DECIDER });
      const root = askIdOf(await f.submit());
      const { created: passed } = await f.queueRepo.handoff({ qitemId: root, fromSession: PERSON, toSession: OTHER_PERSON, nudge: false });
      const sent = await f.answer(passed.qitemId, { decision: "yes, as long as it's the docs branch" }, OTHER_PERSON);
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const noticeId = `qitem-runner-permission-passed-${passed.qitemId.replace(/^qitem-runner-permission-/, "")}`;
      const notice = f.queueRepo.getById(noticeId) ?? f.queueRepo.list({ limit: 200 }).find((row) => row.humanIntent === "update" && row.destinationSession === OTHER_PERSON);
      expect(notice).toMatchObject({ state: "pending", humanIntent: "update" });
      const live = f.queueRepo.list({ limit: 200 }).find((row) => row.destinationSession === DECIDER && row.handedOffFrom === passed.qitemId);
      const named = by === "root" ? root : live!.qitemId;
      expect((await f.decide(named, "allow", DECIDER, { reason: "it pushes the docs branch" })).body).toMatchObject({ state: "answered" });
      expect(f.queueRepo.getById(notice!.qitemId), `decided by the ${by} id`).toMatchObject({ state: "done" });
      expect(f.notes(notice!.qitemId).filter((note) => note.startsWith("runner-permission-decided-closes-note"))).toHaveLength(1);
    }
  });

  it("denies the action with the person's words when it doesn't meet them, as the agent's judgment and not the person's no", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { decision: "only to a branch, never main" });
    await f.decide(askId, "deny", DECIDER, { reason: "it pushes to main" });
    const read = await f.read(askId);
    expect(read.body).toMatchObject({ state: "answered", optionId: "deny", native: { answeredAs: "agent", by: DECIDER } });
    const message = String((read.body.native as { message: string }).message);
    expect(message).toContain("judged that this exact action doesn't meet it (it pushes to main)");
    expect(message).toContain("not the person's own no");
    expect(message).toContain('The person said: "only to a branch, never main"');
  });

  it("decides nothing on unclear words: the ask waits, then ends with its window, and a decision after that is too late", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { decision: "hmm, what does it push?" });
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    // The receiving agent's task says to ask back on words that aren't clear.
    const task = f.queueRepo.list({ limit: 100 }).find((row) => row.destinationSession === DECIDER)!;
    expect(task.body).toMatch(/ask/i);
    expect((await f.withdraw(askId, "answer_window_ended")).body).toMatchObject({ state: "withdrawn" });
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answer_window_ended" } });
    const late = await f.decide(askId, "allow", DECIDER);
    expect(late.body).toMatchObject({ state: "withdrawn", native: { unchanged: true } });
    expect(f.notes(askId).some((note) => note.startsWith("runner-permission-decided"))).toBe(false);
  });
});

describe("no one to ask: nothing is decided, and the native prompt carries on", () => {
  it.each([
    ["no person is registered", { people: [] as string[] }],
    ["several people are registered and none is the default", { owner: null, people: ["ada", "dana"] }],
    ["the default person is registered, but no one is chosen for the seat and its work has no return route", { owner: null, people: ["ada"] }],
    ["the seat's chosen person is no longer registered", { owner: "gone@external", people: [] as string[] }],
    ["the chosen person is unavailable while a different default person is registered", { owner: "gone@external", people: ["ada"] }],
  ])("asks no one and permits nothing when %s", async (_case, options) => {
    const f = fixture(options);
    const submitted = await f.submit();
    expect(submitted).toMatchObject({ status: 200, body: { ok: true, state: "not_asked" } });
    expect(String(submitted.body.reason)).toMatch(/Nothing was decided: Claude Code's own prompt stays open in the seat's terminal\.$/);
    expect(f.asks()).toHaveLength(0);
    expect(f.permits()).toHaveLength(0);
  });

  it("doesn't ask the default person by implication, so the seat's prompt escalation isn't held back", async () => {
    const f = fixture({ owner: null, people: ["ada"] });
    const submitted = await f.submit();
    expect(submitted).toMatchObject({ status: 200, body: { ok: true, state: "not_asked" } });
    expect(String(submitted.body.reason)).toContain("No one is chosen for this seat (rig seat set-permissions-to) and its work identifies no unambiguous return route on this host, so no one is asked by implication; the prompt goes through the seat's usual escalation instead");
    expect(f.asks()).toHaveLength(0);
    expect(f.rowsTo(PERSON)).toBe(0);
    // No open native ask, so the wake ladder's prompt alert and routed relay aren't held.
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
    // A runner's own request still goes to the default person, as before.
    const runner = await f.submitRunner();
    expect(runner).toMatchObject({ status: 200 });
    expect(f.queueRepo.getById(askIdOf(runner))).toMatchObject({ destinationSession: PERSON });
  });

  it("refuses nothing on a seat whose operator opted in to refusing runner requests: the native prompt stays", async () => {
    const f = fixture({ owner: "deny" });
    expect(await f.submit()).toMatchObject({ status: 200, body: { state: "not_asked" } });
  });

  it("leaves the runner path as it was: no one to ask still permits a runner's request, and --deny still refuses it", async () => {
    expect(await fixture({ people: [] }).submitRunner()).toMatchObject({ status: 200, body: { state: "permitted", optionId: "allow" } });
    expect(await fixture({ owner: "deny" }).submitRunner()).toMatchObject({ status: 409, body: { code: "denied_by_seat" } });
  });
});

describe("the person's own conversation, through the return route of the work the seat is running", () => {
  it.each(["pending", "blocked", "unrouted", "own", "mixed"] as const)("current work: %s work never selects an unrelated native-question recipient", async (shape) => {
    const f = fixture({ owner: null, people: [] });
    const work = await f.routedWork(ROUTE, shape === "pending" ? "pending" : "in-progress");
    if (shape === "blocked") {
      const wait = await f.queueRepo.create({ sourceSession: SEAT, destinationSession: DECIDER, body: "wait", nudge: false });
      f.queueRepo.update({ qitemId: work, actorSession: SEAT, state: "blocked", blockedOn: wait.qitemId });
    } else if (shape === "unrouted") {
      const other = await f.queueRepo.create({ sourceSession: DECIDER, destinationSession: SEAT, body: "other", nudge: false });
      f.queueRepo.claim({ qitemId: other.qitemId, destinationSession: SEAT });
    } else if (shape === "own" || shape === "mixed") {
      await f.routedWork(shape === "own" ? SEAT : OTHER_ROUTE);
    }
    expect((await f.submit()).body).toMatchObject({ state: "not_asked" });
    expect(f.asks()).toHaveLength(0);
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
  });

  it.each(["handoff", "complete"] as const)("current work: recent %s fallback survives, but any new active work excludes it", async (form) => {
    const f = fixture({ owner: null, people: [] });
    const goal = await f.routedWork();
    const input = { qitemId: goal, fromSession: SEAT, toSession: DECIDER, nudge: false };
    if (form === "handoff") await f.queueRepo.handoff(input); else await f.queueRepo.handoffAndComplete(input);
    const before = await f.submit();
    expect(before.body).toMatchObject({ askedOf: ROUTE });
    expect(f.queueRepo.getById(askIdOf(before))?.body).toContain("was handed off");
    const other = await f.queueRepo.create({ sourceSession: DECIDER, destinationSession: SEAT, body: "new work", nudge: false });
    // Unclaimed unrouted work does not change the existing fallback.
    expect((await f.submit()).body).toMatchObject({ askedOf: ROUTE });
    f.queueRepo.claim({ qitemId: other.qitemId, destinationSession: SEAT });
    expect((await f.submit()).body).toMatchObject({ state: "not_asked" });
  });

  it.each(["park-first", "delegate-first"] as const)("current work: %s delegation, nested review, native answer and result return keep their separate recipients", async (order) => {
    const f = fixture({ owner: null, people: [] });
    const goal = await f.queueRepo.create({ sourceSession: ROUTE, destinationSession: DECIDER, body: "goal", nudge: false,
      returnRoute: ROUTE, returnRouteBasis: "issued" });
    f.queueRepo.claim({ qitemId: goal.qitemId, destinationSession: DECIDER });
    const childId = "qitem-current-delegation";
    if (order === "park-first") f.queueRepo.update({ qitemId: goal.qitemId, actorSession: DECIDER, state: "blocked", blockedOn: `external:delegation/${childId}` });
    const delegated = await f.createAs(DECIDER, { qitemId: childId, destinationSession: SEAT, body: "build",
      ...(order === "park-first" ? { returnRoute: f.queueRepo.getById(goal.qitemId)!.returnRoute } : {}) });
    expect(delegated.body).toMatchObject({ returnRoute: ROUTE, returnRouteBasis: order === "park-first" ? "named" : "inherited" });
    f.queueRepo.update({ qitemId: goal.qitemId, actorSession: DECIDER, state: "blocked", blockedOn: childId });
    expect(f.queueRepo.getById(childId)?.returnRoute).toBe(ROUTE);
    f.queueRepo.claim({ qitemId: childId, destinationSession: SEAT });
    const nested = await f.createAs(SEAT, { destinationSession: "nested-review@team", body: "review", returnRoute: ROUTE });
    expect(nested.body).toMatchObject({ returnRoute: ROUTE, destinationSession: "nested-review@team" });
    const result = await f.queueRepo.handoffAndComplete({ qitemId: String(nested.body.qitemId), fromSession: "nested-review@team", toSession: SEAT,
      body: "review result", nudge: false });
    expect(result.created).toMatchObject({ destinationSession: SEAT, returnRoute: ROUTE });
    const submitted = await f.submit();
    expect(submitted.body).toMatchObject({ askedOf: ROUTE });
    const askId = askIdOf(submitted);
    expect(f.queueRepo.getById(askId)?.destinationSession).toBe(ROUTE);
    expect((await f.decide(askId, "allow", ROUTE, { relay: true, personSaid: "yes" })).body).toMatchObject({ state: "answered", optionId: "allow" });
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", optionId: "allow" });
    const back = await f.queueRepo.handoffAndComplete({ qitemId: childId, fromSession: SEAT, toSession: DECIDER, body: "built", nudge: false });
    expect(back.created).toMatchObject({ destinationSession: DECIDER, returnRoute: ROUTE });
    const done = await f.queueRepo.handoffAndComplete({ qitemId: back.created.qitemId, fromSession: DECIDER, toSession: ROUTE, body: "goal result", nudge: false });
    expect(done.created.destinationSession).toBe(ROUTE);
  });

  it("owns the ask, which shows the exact action and how to relay the answer", async () => {
    const f = fixture({ people: [] });
    const work = await f.routedWork();
    const submitted = await f.submit();
    expect(submitted.body).toMatchObject({ askedOf: ROUTE });
    const ask = f.queueRepo.getById(askIdOf(submitted))!;
    expect(ask).toMatchObject({ destinationSession: ROUTE, state: "pending" });
    expect(ask.tags).toContain("permission-asked:return-route");
    expect(ask.body).toContain(`${SEAT}'s in-progress work (${work}) all carries this return route`);
    expect(ask.body).toContain("git push origin docs");
    expect(ask.body).toContain(`rig seat decide-permission ${ask.qitemId} --option allow --relay --person-said`);
    expect(ask.body).toContain("Never decide without their answer");
  });

  // Slice 03: a person who already told their agent how to handle actions like this one isn't asked again for each prompt
  // (in a 0.7.26 first-user session, four "stop asking" requests were followed by 13, 10, 6 and 1 prompts), and "stop asking" is read for what
  // they mean: routine work they've allowed, a lasting setting (from the next launch), or pausing the work.
  it("lets a standing instruction that covers the action decide it, and says what each meaning of 'stop asking' leads to", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const ask = f.queueRepo.getById(askIdOf(await f.submit()))!;
    expect(ask.body).toContain("Ask your person, showing them the action above, unless they've already told you how to handle actions like it.");
    expect(ask.body).toContain("If their earlier words clearly cover it, decide it under them without asking again (`--option allow`, or `--option deny` if their words say no)");
    expect(ask.body).toContain(`--person-said='<their earlier words, exactly>'\`, and tell them what you decided. If they don't clearly cover it, ask.`);
    // A standing answer lives only in the conversation it was given in, so the person is offered to keep it for the seat
    // (read-only and scratch-run choices didn't survive a new conversation).
    expect(ask.body).toContain(`The first time you decide under their words, ask them: "Do you want me to keep that for <agent> from now on, so it doesn't ask again in a new conversation?" On their yes, keep it for ${SEAT} with \`rig seat set-permissions ${SEAT} --rules <file>\`, scoped exactly as they said it`);
    expect(ask.body).toContain("Never decide without their answer or a standing instruction of theirs that covers this action.");
    expect(ask.body).toContain("which applies at the seat's next managed launch or resume, not to this prompt, and needs their explicit choice; never restart a seat for it");
    expect(ask.body).toContain("or pausing or stopping the work (do that, rather than muting the prompts)");
  });

  // With Studio on, a seat's prompt is already a card in the person's Needs you, but this ask told the operator to ask the
  // person, so it filed a second decision and the person saw two cards for one prompt. With Studio ready, the ask points the
  // person to the card and still records an answer given to the agent.
  it("with Studio ready, points the person to the prompt's card in Needs you instead of asking again, and still takes their answer", async () => {
    const f = fixture({ people: [], studioUrl: "http://127.0.0.1:35701" });
    await f.routedWork();
    const ask = f.queueRepo.getById(askIdOf(await f.submit()))!;
    expect(ask.body).toContain("Studio's Needs you already shows this prompt to your person as a card, with the action above: don't ask about it again or file a decision for it.");
    expect(ask.body).toContain("\"<agent> is waiting for your OK to run <command>. It's in Needs you in Studio (http://127.0.0.1:35701/needs), or answer in its terminal.\"");
    // A remote person can use existing Serve/Funnel addresses; don't override discovery with an unconditional no-link cue.
    expect(ask.body).toContain("That address opens only on this computer");
    expect(ask.body).toContain("rig ui open --json");
    expect(ask.body).toContain("rig context get reference/studio-local-install.md");
    expect(ask.body).toContain("If that lookup offers no address for their situation, leave the link out:");
    expect(ask.body).not.toContain("For anyone else, or when you can't tell where they are, leave it out");
    expect(ask.body).not.toContain("Ask your person, showing them the action above");
    expect(ask.body).toContain(`rig seat decide-permission ${ask.qitemId} --option allow --relay --person-said`);
    expect(ask.body).toContain("Never decide without their answer or a standing instruction of theirs that covers this action.");
  });

  // A route that names a seat (a front door's own seat) makes the ask a task for that seat, not a card in Needs you, so it
  // isn't told the card exists: it asks its person, as it does without Studio.
  it("with Studio ready, a route that names a seat isn't told the prompt is a card: it asks its person", async () => {
    const f = fixture({ people: [], studioUrl: "http://127.0.0.1:35701" });
    // The front door's own seat, a seat of the team, as the route, as a front door's create records it (basis caller).
    const rigId = (f.db.prepare("SELECT id FROM rigs WHERE name = 'perm-rig'").get() as { id: string }).id;
    const frontNode = new RigRepository(f.db).addNode(rigId, "front.door", { runtime: "claude-code" });
    new SessionRegistry(f.db).registerSession(frontNode.id, "front-door@perm-rig");
    const work = await f.queueRepo.create({ sourceSession: "front-door@perm-rig", destinationSession: SEAT, body: "Update the docs",
      returnRoute: "front-door@perm-rig", returnRouteBasis: "caller", nudge: false });
    f.queueRepo.update({ qitemId: work.qitemId, actorSession: SEAT, state: "in-progress" });
    const ask = f.queueRepo.getById(askIdOf(await f.submit()))!;
    expect(ask.destinationSession).toBe("front-door@perm-rig");
    expect(ask.body).not.toContain("Studio's Needs you already shows this prompt");
    expect(ask.body).toContain("Ask your person, showing them the action above, unless they've already told you how to handle actions like it.");
  });

  it("with Studio behind a sign-in door, links its Needs you at the door's address with no local-only warning", async () => {
    const f = fixture({ people: [], studioUrl: "https://studio.example.com" });
    await f.routedWork();
    const ask = f.queueRepo.getById(askIdOf(await f.submit()))!;
    expect(ask.body).toContain("\"<agent> is waiting for your OK to run <command>. It's in Needs you in Studio (https://studio.example.com/needs), or answer in its terminal.\"");
    expect(ask.body).not.toContain("opens only on this computer");
  });

  // The person's words reach the decision as data. In double quotes, a backtick or $( in them would run as a command before
  // rig records them, so the ask says so before its first command, and the quoting it names keeps them literal in a real shell.
  it("tells the agent to pass the person's words without shell interpretation, before any command it shows", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const ask = f.queueRepo.getById(askIdOf(await f.submit()))!;
    const rule = "**Their words go to OpenRig as data, never through the shell.** The openrig plugin's `rig_seat_decide_permission` tool takes them as they are.";
    expect(ask.body).toContain(rule);
    expect(ask.body).toContain("keep their words and your reason in single quotes, as below, and write each `'` inside them as `'\\''`.");
    expect(ask.body.indexOf(rule)).toBeLessThan(ask.body.indexOf("--relay --person-said"));
    expect(ask.body).not.toMatch(/--(person-said|reason) "/);
    const words = "don't ask about `echo ran` or $(echo ran), and Bob's \"tests\" are fine";
    const quoted = `'${words.split("'").join("'\\''")}'`;
    expect(execFileSync("sh", ["-c", `printf '%s' ${quoted}`], { encoding: "utf8" })).toBe(words);
    // The = form keeps the words attached to their option as one argument, whatever they begin with.
    expect(ask.body).toContain("--relay --person-said='<their exact words>'");
    expect(execFileSync("sh", ["-c", `printf '%s' --person-said='-n don'\\''t stop'`], { encoding: "utf8" })).toBe("--person-said=-n don't stop");
  });

  // Root's F1: the conversation's agent relays its person's yes or no, which OpenRig didn't get from them. The answer takes
  // effect as before; the record says who relayed it and that it's unconfirmed, never the person's own answer.
  it("records a relayed yes or no as relayed by the conversation's agent, unconfirmed, and the hook's deny carries the words it reports", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const allowed = askIdOf(await f.submit());
    expect((await f.decide(allowed, "allow", null, { relay: true, personSaid: "yes" })).body).toMatchObject({ state: "answered",
      optionId: "allow", native: { answeredAs: "relayed", by: "someone outside a seat", reported: "yes" } });
    const denied = askIdOf(await f.submit());
    const read = (await f.decide(denied, "deny", ROUTE, { relay: true, personSaid: "no, use the test script" })).body;
    expect(read).toMatchObject({ state: "answered", optionId: "deny", native: { answeredAs: "relayed", by: ROUTE, reported: "no, use the test script" } });
    expect(read.native).not.toHaveProperty("said");
    expect((read.native as { message: string }).message).toBe(`Denied: ${ROUTE} relayed this as the person's answer (unconfirmed: OpenRig didn't get this answer from them). ${ROUTE} reports they said: "no, use the test script"`);
    expect(f.notes(denied).at(-1)).toBe(`runner-permission-decided as relayed by ${ROUTE}, unconfirmed (OpenRig didn't get this answer from the person): deny; the decider reported they said "no, use the test script"`);
  });

  // claude8: the seat still held two review results it never claimed, on the first conversation's route, when a second
  // address handed it the fix it was running. With two routes the ask went to the default person, none was registered,
  // and the prompt reached no one.
  it("asks the conversation whose work the seat is running when its open work carries several routes", async () => {
    const f = fixture({ people: [] });
    await f.routedWork(ROUTE, "pending");
    await f.routedWork(ROUTE, "pending");
    const running = await f.routedWork(OTHER_ROUTE);
    const submitted = await f.submit();
    expect(submitted.body).toMatchObject({ ok: true, askedOf: OTHER_ROUTE });
    const ask = f.queueRepo.getById(askIdOf(submitted))!;
    expect(ask.tags).toContain("permission-asked:return-route");
    expect(ask.body).toContain(`${SEAT}'s in-progress work (${running}) all carries this return route; this identifies a conversation to ask, not which task caused the prompt`);
  });

  // 0.7.26 C4 run2: the builder gave out the review as a new row naming its own address as the route, so all six of the
  // reviewer's prompts were asked of the builder, a seat that never answered them. Given out without a route, the review
  // keeps the goal's, and the reviewer's prompt asks the person's conversation. A seat naming itself keeps that choice,
  // which may be the person's, and its create says whose route it isn't.
  it("asks the person's conversation for a reviewer's prompt in work the builder gave out, unless the builder named itself", async () => {
    const person = fixture({ owner: null });
    const goal = await person.queueRepo.create({ sourceSession: ROUTE, destinationSession: DECIDER, body: "Build it, then have it reviewed",
      returnRoute: ROUTE, returnRouteBasis: "issued", nudge: false });
    person.queueRepo.update({ qitemId: goal.qitemId, actorSession: DECIDER, state: "in-progress" });
    const review = await person.createAs(DECIDER, { destinationSession: SEAT, body: "Review the diff" });
    expect(review.body).toMatchObject({ returnRoute: ROUTE, returnRouteBasis: "inherited" });
    person.queueRepo.claim({ qitemId: String(review.body.qitemId), destinationSession: SEAT });
    const asked = await person.submit();
    expect(asked.body).toMatchObject({ ok: true, askedOf: ROUTE });
    expect(person.queueRepo.getById(askIdOf(asked))!.tags).toContain("permission-asked:return-route");

    const builder = fixture({ owner: null });
    const held = await builder.queueRepo.create({ sourceSession: ROUTE, destinationSession: DECIDER, body: "Build it, then have it reviewed",
      returnRoute: ROUTE, returnRouteBasis: "issued", nudge: false });
    builder.queueRepo.update({ qitemId: held.qitemId, actorSession: DECIDER, state: "in-progress" });
    const named = await builder.createAs(DECIDER, { destinationSession: SEAT, body: "Review the diff", returnRoute: DECIDER });
    expect(named.body).toMatchObject({ returnRoute: DECIDER, returnRouteBasis: "named" });
    expect(named.body.advisories).toContainEqual(expect.objectContaining({ code: "return_route_own_address" }));
    builder.queueRepo.claim({ qitemId: String(named.body.qitemId), destinationSession: SEAT });
    expect((await builder.submit()).body).toMatchObject({ ok: true, askedOf: DECIDER });
  });

  it("takes unambiguous work in progress over pending work, never a newest open row", async () => {
    const started = fixture({ owner: null });
    await started.routedWork(ROUTE);
    await started.routedWork(OTHER_ROUTE, "pending");
    expect((await started.submit()).body).toMatchObject({ askedOf: ROUTE });
    const waiting = fixture({ owner: null });
    await waiting.routedWork(ROUTE, "pending");
    await waiting.routedWork(OTHER_ROUTE, "pending");
    const submitted = await waiting.submit();
    expect(submitted.body).toMatchObject({ state: "not_asked" });
    expect(waiting.asks()).toHaveLength(0);
  });

  it("asks no one when the work the seat is running names a conversation on another host and no one is chosen, and a chosen person comes first", async () => {
    const remote = fixture({ owner: null });
    await remote.routedWork(ROUTE, "pending");
    await remote.routedWork("conversation-0123456789ab@kernel@host-b");
    expect((await remote.submit()).body).toMatchObject({ state: "not_asked" });
    expect(remote.asks()).toHaveLength(0);
    const chosen = fixture({ owner: OTHER_PERSON, people: ["ada", "dana"] });
    await chosen.routedWork(ROUTE);
    await chosen.routedWork(OTHER_ROUTE);
    expect((await chosen.submit()).body).toMatchObject({ askedOf: OTHER_PERSON });
  });

  it("never reads a queue close as an approval: a native ask closed without an answer is unanswered", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    f.queueRepo.update({ qitemId: askId, actorSession: ROUTE, state: "done", closureReason: "no-follow-on", resolution: "yes" });
    expect((await f.read(askId)).body).toMatchObject({ state: "unanswered", native: { hook: "claude-code" } });
    expect(f.permits()).toHaveLength(0);
  });

  // The prompt is the person's question too, so it's also in their Needs you, shown with OpenRig's options. Its card once
  // had no answer, so the person could only go to the seat's terminal: it's answerable there now (the cells below), and the
  // conversation still decides it as before.
  it("is marked as the person's question with its options, answerable in their Needs you, and still decided in the conversation", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    expect(f.queueRepo.getById(askId)).toMatchObject({ destinationSession: ROUTE, humanIntent: "decision",
      humanQuestions: [{ id: "permission", options: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }] }] });
    expect(await f.card(askId)).toMatchObject({ askedIn: "conversation", asker: SEAT, recipient: null,
      answer: { verb: "answer", actorSession: "human@host" },
      humanQuestions: [{ id: "permission", options: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }] }] });
    expect((await f.decide(askId, "allow", ROUTE, { relay: true, personSaid: "yes" })).body).toMatchObject({ state: "answered", optionId: "allow" });
  });

  it("stays a plain task when the work's route names a seat rather than the person's conversation", async () => {
    const builder = fixture({ owner: null });
    const held = await builder.queueRepo.create({ sourceSession: ROUTE, destinationSession: DECIDER, body: "Build it, then have it reviewed",
      returnRoute: ROUTE, returnRouteBasis: "issued", nudge: false });
    builder.queueRepo.update({ qitemId: held.qitemId, actorSession: DECIDER, state: "in-progress" });
    await builder.createAs(DECIDER, { qitemId: "qitem-plain-review", destinationSession: SEAT, body: "Review the diff", returnRoute: DECIDER });
    // A seat takes its route only from work it has in progress (main's #4917), so the review is the seat's current work.
    builder.queueRepo.claim({ qitemId: "qitem-plain-review", destinationSession: SEAT });
    const asked = await builder.submit();
    expect(asked.body).toMatchObject({ ok: true, askedOf: DECIDER });
    const ask = builder.queueRepo.getById(askIdOf(asked))!;
    expect(ask.humanIntent ?? null).toBeNull();
    expect(ask.humanQuestions ?? null).toBeNull();
  });

  it("refuses --relay on a runner's request, which records the deciding agent", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submitRunner());
    expect(await f.decide(askId, "allow", DECIDER, { relay: true })).toMatchObject({ status: 400, body: { code: "relay_unsupported" } });
  });
});

// A seat's prompt sent to the person's own conversation once showed in Needs you with no answer, so the person
// was sent to the seat's terminal. Their pick on that card, of one of OpenRig's options or a plain yes or no, is their own
// answer, as on a chosen person's ask: the hook reads it, and the card says who answered. After the prompt ends, a pick is
// refused with its own code, so Studio can send them to the terminal.
describe("the person answers their conversation's prompt from its Needs you card", () => {
  const answersTo = (f: ReturnType<typeof fixture>, askId: string) => f.queueRepo.list({ limit: 100 }).filter((row) => row.replyTo === askId);

  it("takes a pick of an offered option as the person's own answer: the hook reads it, and the card says who answered", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const picked = await f.answer(askId, { optionId: "allow" }, "human@host");
    expect(picked).toMatchObject({ status: 200, body: { verb: "answer", answer: { outcome: "answered" } } });
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "person", by: "human@host" } });
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "done", humanAnswers: { permission: "allow" } });
    // The hook reads the answer on the ask itself: no reply row goes to the seat.
    expect(answersTo(f, askId)).toHaveLength(0);
    expect(await f.card(askId)).toBeUndefined();
    const opened = await f.card(askId, true);
    expect(opened).toMatchObject({ askedIn: "conversation", answered: { place: "studio", by: "human@host", answeredAs: "person" } });
    expect(opened).not.toHaveProperty("answer");
    expect(opened!.answered).not.toHaveProperty("reported");
    // A second pick: told it was answered, never a second decision.
    expect(await f.answer(askId, { optionId: "deny" }, "human@host")).toMatchObject({ status: 409, body: { error: "qitem_already_terminal", answeredIn: "studio" } });
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", optionId: "allow" });
  });

  it("takes a plain yes or no in words as the person's own answer, with their words", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const denied = askIdOf(await f.submit());
    expect((await f.answer(denied, { decision: "No." }, "human@host")).status).toBe(200);
    expect((await f.read(denied)).body).toMatchObject({ state: "answered", optionId: "deny", native: { answeredAs: "person", said: "No." } });
    expect(await f.card(denied, true)).toMatchObject({ answered: { place: "studio", answeredAs: "person", said: "No." } });
    expect(answersTo(f, denied)).toHaveLength(0);
  });

  it("records other words as the person's answer and delivers them to their conversation's agent to judge; they allow or deny nothing", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const words = "only if it's the docs branch";
    const sent = await f.answer(askId, { decision: words }, "human@host");
    expect(sent).toMatchObject({ status: 200, body: { verb: "answer", answer: { outcome: "answered", judging: true } } });
    // Recorded as the person's answer: their typed reply on the ask, and the close's words, so the card shows what they wrote.
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "done", resolution: words,
      humanAnswers: { permission: { kind: "typed-reply", text: words } } });
    const opened = await f.card(askId, true);
    expect(opened).toMatchObject({ askedIn: "conversation", answered: { place: "studio", by: "human@host", words, answeredAs: "words", said: words } });
    expect(opened!.humanAnswers).toMatchObject({ permission: { kind: "typed-reply", text: words } });   // never an option picked for them
    // Nothing was allowed or denied: the seat's hook still waits for a decision.
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    // Delivered to the conversation's agent as the person's message: who answered, then their words, and how to decide.
    const delivered = answersTo(f, askId);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ sourceSession: "human@host", destinationSession: ROUTE, qitemId: sent.body.createdQitemId });
    expect(delivered[0]!.body).toContain(`human@host answered ${SEAT}'s permission prompt ${askId} from Studio's Needs you, in their own words:\n\n${words}\n`);
    expect(delivered[0]!.body).toContain(`rig seat decide-permission ${askId} --option allow`);
    // The conversation's agent judges and decides: its decision is what the hook takes, with the person's words kept theirs.
    expect((await f.decide(askId, "deny", ROUTE, { reason: "it pushes main, not the docs branch", personSaid: words })).body).toMatchObject({ state: "answered", optionId: "deny" });
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", optionId: "deny", native: { answeredAs: "agent", said: words } });
    // A second answer from the card: told it was answered, never a second message or decision.
    expect(await f.answer(askId, { decision: "actually yes" }, "human@host")).toMatchObject({ status: 409, body: { error: "qitem_already_terminal", answeredIn: "studio" } });
    expect(answersTo(f, askId)).toHaveLength(1);
  });

  it("ends the person's undecided words when the prompt is answered in the seat's terminal: a later decision is too late", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const words = "only if it's the docs branch";
    expect((await f.answer(askId, { decision: words }, "human@host")).status).toBe(200);
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    // The seat's terminal answers the prompt before the conversation's agent decides: its tool batch names that exact call.
    await f.batch([{}]);
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "done", resolution: words });
    expect(f.notes(askId).at(-1)).toMatch(/^runner-permission-withdrawn reason=answered_in_terminal: /);
    // The agent's decision now is too late, and nothing is recorded as if it applied.
    expect((await f.decide(askId, "allow", ROUTE, { reason: "it's the docs branch", personSaid: words })).body)
      .toMatchObject({ state: "withdrawn", native: { unchanged: true, why: "answered_in_terminal" } });
    expect(f.notes(askId).some((note) => note.startsWith("runner-permission-decided"))).toBe(false);
    // The card keeps the person's words, and says the prompt ended in the terminal before anyone decided on them.
    expect(await f.card(askId, true)).toMatchObject({ answered: { place: "studio", answeredAs: "words", said: words, ended: "answered_in_terminal" } });
    // A second batch settles nothing more.
    await f.batch([{}]);
    expect(f.notes(askId).filter((note) => note.startsWith("runner-permission-withdrawn"))).toHaveLength(1);
  });

  // The seat's prompts come one at a time, so its next prompt means this one was answered or cancelled in its terminal. Words still
  // waiting on the conversation's agent used to stay open through that next prompt: a decision arriving before the tool batch was
  // recorded as if it applied, and the batch then recorded a completion after that allow.
  it("ends the person's undecided words when the seat's next prompt comes: a late decision is too late, and the batch claims no completion", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const words = "only if it's the docs branch";
    expect((await f.answer(askId, { decision: words }, "human@host")).status).toBe(200);
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    const next = askIdOf(await f.submit({}, { input: { command: "npm run build" } }));
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "prompt_moved_on" } });
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "done", resolution: words });
    expect(f.notes(askId).at(-1)).toMatch(/^runner-permission-withdrawn reason=prompt_moved_on: /);
    expect((await f.decide(askId, "allow", ROUTE, { reason: "it's the docs branch", personSaid: words })).body)
      .toMatchObject({ state: "withdrawn", native: { unchanged: true, why: "prompt_moved_on" } });
    expect(f.notes(askId).some((note) => note.startsWith("runner-permission-decided"))).toBe(false);
    await f.batch([{}]);
    expect(f.notes(askId).some((note) => note.startsWith("runner-permission-tool-completed"))).toBe(false);
    expect(f.notes(askId).filter((note) => note.startsWith("runner-permission-withdrawn"))).toHaveLength(1);
    expect(await f.card(askId, true)).toMatchObject({ answered: { place: "studio", answeredAs: "words", said: words, ended: "prompt_moved_on" } });
    // The next prompt is untouched.
    expect((await f.read(next)).body).toMatchObject({ state: "pending" });
  });

  // A seat's decided asks never crowd an open one out of the moved-on read: its subagents' 20 decided prompts, then the main agent's next
  // prompt, still withdraw the main agent's open one (the words-closed ones are found by their own close, not among the 20 newest).
  it("withdraws the main agent's open ask at its next prompt however many of its subagents' asks were decided since", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const open = askIdOf(await f.submit());
    for (let i = 0; i < 20; i++) {
      const sub = askIdOf(await f.submit({}, { agent: "sub-1", input: { command: `ls ${i}` } }));
      expect((await f.decide(sub, "allow", ROUTE, { reason: "a listing" })).body).toMatchObject({ state: "answered" });
    }
    expect((await f.read(open)).body).toMatchObject({ state: "pending" });
    askIdOf(await f.submit({}, { input: { command: "npm run build" } }));
    expect((await f.read(open)).body).toMatchObject({ state: "withdrawn", native: { why: "prompt_moved_on" } });
  });

  // A conversation agent whose held-message quota is full still gets the row (its wake is recorded as not retained), so the words
  // are kept and queued; the receipt says the agent wasn't notified, never that it has them.
  it("says the words were queued but the agent wasn't notified when its wake couldn't be kept", async () => {
    const f = fixture({ people: [], decider: DECIDER });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const words = "only if it's the docs branch";
    const full = vi.spyOn(f.queueRepo as unknown as { stageWakeIntent: (...args: unknown[]) => void }, "stageWakeIntent").mockImplementation(() => {
      throw Object.assign(new Error("Held-message quota is full. Retire a specific held message to release active quota; no input was written."), { code: "retained_quota_full" });
    });
    const sent = await f.answer(askId, { decision: words }, "human@host");
    full.mockRestore();
    expect(sent).toMatchObject({ status: 200, body: { verb: "answer", answer: { outcome: "answered", judging: true } } });
    const delivered = String(sent.body.createdQitemId);
    expect(f.queueRepo.getById(delivered)).toMatchObject({ destinationSession: ROUTE, lastNudgeResult: expect.stringMatching(/^failed:wake not retained:/) });
    expect((sent.body.answer as { message?: string }).message).toBe(`Your words were recorded and queued for your conversation with the team as ${delivered}, but its agent wasn't notified: too many messages are already waiting for it. Your words alone allowed or denied nothing.`);
    // Nothing else changes: the prompt still waits on a decision.
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    // With its wake kept, the receipt is as before.
    const other = askIdOf(await f.submit({}, { input: { command: "npm run build" } }));
    const kept = await f.answer(other, { decision: words }, "human@host");
    expect((kept.body.answer as { message?: string }).message).toMatch(/^Your words went to your conversation with the team as /);
  });

  it("keeps a prompt whose words wait on the conversation's agent held as an open one: no second alert, and a staged switch still waits", async () => {
    const f = fixture({ people: [], decider: DECIDER });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const now = new Date();
    const tick = () => runWakeLadderTick({ db: f.db, queueRepo: f.queueRepo, now, attemptWake: vi.fn(async () => "delivered-ack-pending" as const),
      resolveOrchestrator: () => DECIDER, readPromptState: (destination) => destination === SEAT ? "blocked" : "clear", log: () => {},
      readPermissionPrompts: () => [{ destination: SEAT, episode: "native-words", state: "blocked", prompt: now.toISOString(), observedAt: now.toISOString(), evidenceRef: "fixture" }] });
    const alerts = () => f.queueRepo.list({ limit: 100 }).filter((row) => row.tags?.includes(PROMPT_ALERT_TAG));
    await tick();
    expect(alerts()).toHaveLength(0);
    expect((await f.answer(askId, { decision: "only for docs" }, "human@host")).status).toBe(200);
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "done" });
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    expect(openStagedAsk(f.db, f.node.id, f.generation())?.askId).toBe(askId);
    await tick();
    expect(alerts()).toHaveLength(0);
    // Once the conversation's agent decides, the prompt isn't held for OpenRig any more.
    expect((await f.decide(askId, "deny", ROUTE, { reason: "it isn't the docs branch" })).body).toMatchObject({ state: "answered" });
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
    expect(openStagedAsk(f.db, f.node.id, f.generation())).toBeNull();
  });

  it("keeps a prompt whose words wait on the conversation's agent held however many ordinary notes follow the words", async () => {
    const f = fixture({ people: [], decider: DECIDER });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    expect((await f.answer(askId, { decision: "only for docs" }, "human@host")).status).toBe(200);
    const row = f.queueRepo.getById(askId)!;
    for (let i = 0; i < 60; i++) f.queueRepo.update({ qitemId: askId, actorSession: row.sourceSession, state: "done", transitionNote: `an ordinary note ${i}` });
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    expect(openStagedAsk(f.db, f.node.id, f.generation())?.askId).toBe(askId);
    expect((await f.decide(askId, "deny", ROUTE, { reason: "it isn't the docs branch" })).body).toMatchObject({ state: "answered" });
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
  });

  it("ends a prompt whose words wait on the conversation's agent once its window passes, if its hook's withdrawal was lost", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    expect((await f.answer(askId, { decision: "only for docs" }, "human@host")).status).toBe(200);
    const past = f.queueRepo.getById(askId)!.tags!.map((tag) => tag.startsWith("permission-answer-by:") ? `permission-answer-by:${new Date(Date.now() - 120_000).toISOString()}` : tag);
    f.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(past), askId);
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answer_window_ended" } });
    expect((await f.decide(askId, "allow", ROUTE, { reason: "the action meets the words" })).body)
      .toMatchObject({ state: "withdrawn", native: { unchanged: true, why: "answer_window_ended" } });
    expect(f.notes(askId).some((note) => note.startsWith("runner-permission-decided"))).toBe(false);
    expect(f.queueRepo.getById(askId)!.humanAnswers?.permission).toMatchObject({ kind: "typed-reply", text: "only for docs" });
    expect(await f.card(askId, true)).toMatchObject({ answered: { answeredAs: "words", ended: "answer_window_ended" } });
  });

  it("records a staged switch's end on a prompt whose words wait on the conversation's agent: a later decision reaches no one", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    expect((await f.answer(askId, { decision: "only for docs" }, "human@host")).status).toBe(200);
    expect(withdrawStagedSuccessorAsks(f.db, f.queueRepo, f.node.id, f.generation(), "The switch was stopped.")).toBe(1);
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "done", resolution: "only for docs" });
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "runtime_switch_ended" } });
    expect((await f.decide(askId, "allow", ROUTE)).body).toMatchObject({ state: "withdrawn", native: { unchanged: true } });
  });

  it("says a retried words answer, reconciled from its record, is still the conversation's to judge", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const expectedRevision = f.queueRepo.decisionRevision(f.queueRepo.getById(askId)!);
    const send = () => f.app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "human@host" },
      body: JSON.stringify({ verb: "answer", qitemId: askId, actorSession: "human@host", decision: "only if docs", expectedRevision, auditNotes: { operationId: "words-retry-01" } }) });
    const first = await send();
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ answer: { outcome: "answered", judging: true } });
    const retry = await send();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ reconciled: true, answer: { outcome: "answered", judging: true } });
    expect(answersTo(f, askId)).toHaveLength(1);
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
  });

  // A retry Core reconciled from its record said judging only: the "wasn't notified" warning and its message were lost, so a retried
  // receipt read as if the agent had the words. The replay now carries both from what Core recorded (the words' row and its wake), and
  // Core's card for the prompt says the same, so a caller that checks the card instead of sending again agrees. Nothing is sent twice.
  it("control: a retried words answer whose agent wasn't notified says so again, from Core's record, and the card says it too", async () => {
    const f = fixture({ people: [], decider: DECIDER });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const expectedRevision = f.queueRepo.decisionRevision(f.queueRepo.getById(askId)!);
    const send = () => f.app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "human@host" },
      body: JSON.stringify({ verb: "answer", qitemId: askId, actorSession: "human@host", decision: "only if docs", expectedRevision, auditNotes: { operationId: "words-retry-02" } }) });
    const full = vi.spyOn(f.queueRepo as unknown as { stageWakeIntent: (...args: unknown[]) => void }, "stageWakeIntent").mockImplementation(() => {
      throw Object.assign(new Error("Held-message quota is full. Retire a specific held message to release active quota; no input was written."), { code: "retained_quota_full" });
    });
    const first = await send();
    full.mockRestore();
    const firstBody = await first.json() as { createdQitemId: string; answer: { message?: string } };
    expect(firstBody).toMatchObject({ answer: { outcome: "answered", judging: true, notNotified: true } });
    const retry = await send();
    expect(retry.status).toBe(200);
    const retried = await retry.json() as { answer?: { message?: string } };
    expect(retried).toMatchObject({ reconciled: true, answer: { outcome: "answered", judging: true, notNotified: true } });
    expect(retried.answer?.message).toBe(firstBody.answer.message);
    // Sent once: one row to the conversation, and its wake tried once.
    expect(answersTo(f, askId)).toHaveLength(1);
    expect(await f.card(askId, true)).toMatchObject({ answered: { answeredAs: "words", notNotified: true } });
    // With its wake kept, neither the replay nor the card says it.
    const other = askIdOf(await f.submit({}, { input: { command: "npm run build" } }));
    const rev2 = f.queueRepo.decisionRevision(f.queueRepo.getById(other)!);
    const send2 = () => f.app.request("/api/mission-control/action", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "human@host" },
      body: JSON.stringify({ verb: "answer", qitemId: other, actorSession: "human@host", decision: "only if docs", expectedRevision: rev2, auditNotes: { operationId: "words-retry-03" } }) });
    expect((await send2()).status).toBe(200);
    const kept = await (await send2()).json() as { answer?: { notNotified?: boolean; message?: string } };
    expect(kept).toMatchObject({ reconciled: true, answer: { judging: true } });
    expect(kept.answer).not.toHaveProperty("notNotified");
    expect(kept.answer?.message).toMatch(/^Your words went to your conversation with the team as /);
    expect((await f.card(other, true))!.answered).not.toHaveProperty("notNotified");
  });

  it("never lets the person's words press a permission button: words that merely mention yes or allow stay undecided", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    for (const words of ["yes, but only on the docs branch", "allow it if the tests pass", "Allow once"]) {
      const askId = askIdOf(await f.submit());
      expect((await f.answer(askId, { decision: words }, "human@host")).status).toBe(200);
      expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
      expect(f.queueRepo.getById(askId)!.humanAnswers).toEqual({ permission: { kind: "typed-reply", text: words, placement: "first-unanswered", unansweredCount: 0 } });
      expect(f.notes(askId).some((note) => note.startsWith("runner-permission-decided"))).toBe(false);
    }
  });

  it("refuses a pick after the prompt ended, with prompt_ended: answered in the terminal, or past its window", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const inTerminal = askIdOf(await f.submit());
    expect((await f.withdraw(inTerminal, "answered_in_terminal")).status).toBe(200);
    expect(await f.card(inTerminal)).toBeUndefined();
    const late = await f.answer(inTerminal, { optionId: "allow" }, "human@host");
    expect(late).toMatchObject({ status: 409, body: { error: "prompt_ended", askedIn: "conversation" } });
    expect(String(late.body.message)).toMatch(/^Too late: /);
    const pastWindow = askIdOf(await f.submit());
    const ask = f.queueRepo.getById(pastWindow)!;
    const past = ask.tags!.map((tag) => tag.startsWith("permission-answer-by:") ? `permission-answer-by:${new Date(Date.now() - 120_000).toISOString()}` : tag);
    f.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(past), pastWindow);
    expect(await f.card(pastWindow)).not.toHaveProperty("answer");
    expect(await f.answer(pastWindow, { optionId: "allow" }, "human@host")).toMatchObject({ status: 409, body: { error: "prompt_ended" } });
    expect((await f.read(pastWindow)).body).toMatchObject({ state: "withdrawn", native: { why: "answer_window_ended" } });
  });

  it("says on the card when the conversation's agent decided: a relay, or its own judgment, with the words it reports", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const relayed = askIdOf(await f.submit());
    await f.decide(relayed, "allow", ROUTE, { relay: true, personSaid: "yes" });
    expect(await f.card(relayed, true)).toMatchObject({ answered: { place: "conversation", by: ROUTE, answeredAs: "relayed", reported: "yes" } });
    const judged = askIdOf(await f.submit());
    await f.decide(judged, "allow", ROUTE, { reason: "it's the docs branch they named", personSaid: "push the docs branch, nothing else" });
    const card = await f.card(judged, true);
    expect(card).toMatchObject({ answered: { by: ROUTE, answeredAs: "agent", reported: "push the docs branch, nothing else" } });
    expect(card!.answered).not.toHaveProperty("said");
  });
});

// Root's F1 (2026-11-26): the record keeps apart an answer OpenRig received from the person, an agent's report of the
// person's words (--relay, --person-said), and an agent's own decision on them. Nothing is refused for it: the transport
// session is attribution, not proof of a person, so no caller, header or missing header makes a report the person's own.
describe("who decided what: the person's own answer, a relay and an agent's judgment stay apart", () => {
  const UNCONFIRMED = "relayed this as the person's answer (unconfirmed: OpenRig didn't get this answer from them)";

  it.each([
    ["the ask's own addressee, the conversation", ROUTE, "allow"],
    ["a call with no seat header", null, "allow"],
    ["a caller whose header names the registered person", PERSON, "allow"],
    ["the seat whose prompt it is (a deny: no seat approves its own call here)", SEAT, "deny"],
  ])("reads a relay from %s as relayed and unconfirmed, never the person's own answer", async (_case, caller, optionId) => {
    const f = fixture({ owner: null, people: ["ada"] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const by = caller ?? "someone outside a seat";
    const read = (await f.decide(askId, optionId, caller, { relay: true, personSaid: optionId === "allow" ? "yes" : "no" })).body;
    // The answer takes effect as it did: only the record changed.
    expect(read).toMatchObject({ state: "answered", optionId, native: { answeredAs: "relayed", by, reported: optionId === "allow" ? "yes" : "no" } });
    const message = String((read.native as { message: string }).message);
    expect(message).toBe(`${optionId === "allow" ? "Allowed once" : "Denied"}: ${by} ${UNCONFIRMED}. ${by} reports they said: "${optionId === "allow" ? "yes" : "no"}"`);
    expect(message).not.toContain("the person's own answer");
    expect(f.notes(askId).at(-1)).toMatch(new RegExp(`^runner-permission-decided as relayed by ${by.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, unconfirmed `));
    expect(JSON.stringify((await f.read(askId)).body)).not.toContain('"answeredAs":"person"');
  });

  it("says so when a relay carries none of the person's words", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const read = (await f.decide(askId, "allow", ROUTE, { relay: true })).body;
    expect(read).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "relayed", by: ROUTE } });
    expect(read.native).not.toHaveProperty("said");
    expect(read.native).not.toHaveProperty("reported");
    expect((read.native as { message: string }).message).toBe(`Allowed once: ${ROUTE} ${UNCONFIRMED}, with none of their words.`);
  });

  it.each(["native", "runner"] as const)("personSaid keeps complete multiline words on a %s decision", async (kind) => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await (kind === "native" ? f.submit() : f.submitRunner()));
    const read = (await f.decide(askId, kind === "native" ? "deny" : "reject", DECIDER,
      { reason: "the action changes another file", personSaid: LONG_PERSON_WORDS })).body;
    await new Promise<void>((resolve) => setImmediate(resolve)); // Let the decision notification finish before fixture cleanup.
    expect(LONG_PERSON_WORDS.length).toBeGreaterThan(1000);
    expect(read).toMatchObject({ state: "answered" });
    const note = f.notes(askId).find((value) => value.startsWith("runner-permission-decided"))!;
    expect(note).toContain(`the decider reported they said ${kind === "native" ? JSON.stringify(LONG_PERSON_WORDS) : `"${LONG_PERSON_WORDS}"`}`);
    if (kind === "native") {
      expect(read.native).toMatchObject({ answeredAs: "agent", reported: LONG_PERSON_WORDS });
      expect((read.native as { message: string }).message).toContain(JSON.stringify(LONG_PERSON_WORDS));
      expect((await f.read(askId)).body.native).toEqual(read.native);
      expect(f.queueRepo.getById(askId)?.resolution).toContain(JSON.stringify(LONG_PERSON_WORDS));
    }
  });

  it.each(["native", "runner"] as const)("personSaid preserves a %s qualified answer through the deciding agent", async (kind) => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await (kind === "native" ? f.submit() : f.submitRunner()));
    const words = LONG_PERSON_WORDS.trim();
    await f.answer(askId, { decision: words });
    const task = f.queueRepo.list({ limit: 100 }).find((row) => row.destinationSession === DECIDER)!;
    expect(task.body).toContain(words);
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    const read = (await f.decide(askId, "allow", DECIDER, { reason: "it edits only the test file", personSaid: words })).body;
    await new Promise<void>((resolve) => setImmediate(resolve)); // Let the decision notification finish before fixture cleanup.
    expect(read).toMatchObject({ state: "answered", optionId: "allow" });
    const note = f.notes(task.qitemId).find((value) => value.startsWith("runner-permission-decided"))!;
    expect(note).toContain(`the person wrote ${kind === "native" ? JSON.stringify(words) : `"${words}"`}`);
    expect(note).not.toContain("the decider reported they said");
    if (kind === "native") {
      expect(read.native).toMatchObject({ answeredAs: "agent", said: words });
      expect(read.native).not.toHaveProperty("reported");
      expect((read.native as { message: string }).message).toContain(JSON.stringify(words));
    }
  });

  it("keeps an agent's judgment on the words it reports as its judgment, with the words as its report", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const read = (await f.decide(askId, "deny", ROUTE, { reason: "it pushes to main", personSaid: "only on a branch" })).body;
    expect(read).toMatchObject({ state: "answered", optionId: "deny", native: { answeredAs: "agent", by: ROUTE, reported: "only on a branch" } });
    expect(read.native).not.toHaveProperty("said");
    expect((read.native as { message: string }).message).toBe(`Not allowed: ${ROUTE}, deciding on the person's answer, judged that this exact action`
      + ` doesn't meet it (it pushes to main). That's its judgment, not the person's own no. ${ROUTE} reports they said: "only on a branch"`);
    expect(f.notes(askId).at(-1)).toBe(`runner-permission-decided by ${ROUTE}, an agent, not the person: deny, because "it pushes to main";`
      + ` the decider reported they said "only on a branch"`);
  });

  it("keeps a recorded answer the person's own: a later relay of the opposite answer changes nothing", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { optionId: "allow" });
    for (const caller of [DECIDER, null, PERSON]) {
      expect((await f.decide(askId, "deny", caller, { relay: true, personSaid: "no" })).body).toMatchObject({ state: "answered", optionId: "allow",
        native: { unchanged: true, answeredAs: "person", by: PERSON, message: `Allowed once by ${PERSON} in OpenRig: their own answer.` } });
    }
    expect(f.notes(askId).some((note) => note.startsWith("runner-permission-decided"))).toBe(false);
  });

  it("keeps the person's recorded words theirs when the receiving agent relays other words, and records both", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { decision: "only to a branch, never main" });
    const read = (await f.decide(askId, "allow", DECIDER, { relay: true, personSaid: "yes" })).body;
    expect(read).toMatchObject({ state: "answered", optionId: "allow",
      native: { answeredAs: "relayed", by: DECIDER, said: "only to a branch, never main", reported: "yes" } });
    expect((read.native as { message: string }).message).toBe(`Allowed once: ${DECIDER} ${UNCONFIRMED}.`
      + ` The person said: "only to a branch, never main" ${DECIDER} reports they said: "yes"`);
    // The person's own words stay on the ask they answered, apart from the decision recorded on the agent's row.
    expect(f.queueRepo.getById(askId)!.humanAnswers).toMatchObject({ permission: { kind: "typed-reply", text: "only to a branch, never main" } });
  });

  it("keeps a kept answer's words the person's own through a direct decision on the same row", async () => {
    const f = fixture({ decider: null });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { decision: "fine, but \"docs\" only; nothing else" });
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    const read = (await f.decide(askId, "allow", DECIDER, { reason: "it pushes the docs branch", personSaid: "fine, but \"docs\" only; nothing else" })).body;
    // The decision fills the row's answer slot with its option (the shared contract); the record keeps the words as theirs.
    expect(f.queueRepo.getById(askId)!.humanAnswers).toMatchObject({ permission: "allow" });
    expect(read).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "agent", by: DECIDER, said: "fine, but \"docs\" only; nothing else" } });
    expect(read.native).not.toHaveProperty("reported");
  });

  it("doesn't read an ask someone closed as denied as the person's own answer", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    f.queueRepo.update({ qitemId: askId, actorSession: ROUTE, state: "done", closureReason: "denied", resolution: "not now" });
    const read = (await f.read(askId)).body;
    expect(read).toMatchObject({ state: "answered", optionId: "deny", native: { by: ROUTE, message: `Denied: ${ROUTE} closed this ask as denied in OpenRig: "not now"` } });
    expect(read.native).not.toHaveProperty("answeredAs");
    expect(read.native).not.toHaveProperty("said");
  });

  it("records a runner decider's --person-said as its report, beside the words the person gave", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submitRunner());
    await f.answer(askId, { decision: "yes, but only the test file" });
    expect((await f.decide(askId, "allow", DECIDER, { reason: "it edits the test file", personSaid: "yes" })).body).toMatchObject({ state: "answered" });
    const decided = f.queueRepo.list({ limit: 100 }).flatMap((row) => f.notes(row.qitemId)).find((note) => note.startsWith("runner-permission-decided"))!;
    expect(decided).toBe(`runner-permission-decided by ${DECIDER}, an agent, not the person: allow, because it edits the test file;`
      + ` the person wrote "yes, but only the test file"; the decider reported they said "yes"`);
  });
});

describe("a late, concurrent or stale answer stays what it is", () => {
  it("takes a terminal Yes from the exact call's completion: the ask is already answered there, and a later answer is too late", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    // Another call, or the same call from a subagent, doesn't settle it.
    await f.batch([{ input: { command: "ls" } }]);
    await f.batch([{}], "subagent-1");
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    await f.batch([{ input: { command: "ls" } }, {}]);
    const settled = (await f.read(askId)).body;
    expect(settled).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
    // The batch says the call resolved, not that it ran (a terminal No resolves it too).
    expect(settled.native).not.toHaveProperty("toolCompleted");
    expect(f.notes(askId).at(-1)).toContain("reported a tool call with exactly this input resolved in the same conversation, without an answer from here");
    const late = await f.answer(askId, { optionId: "deny" });
    expect(late.status).toBe(409);
    expect(JSON.stringify(late.body)).toContain("Too late: the prompt ended in the seat's terminal: it was answered or cancelled there");
    expect((await f.decide(askId, "deny", DECIDER)).body).toMatchObject({ state: "withdrawn", native: { unchanged: true, why: "answered_in_terminal" } });
  });

  it("takes a terminal No or Esc from the hook's own withdrawal, which a runner's request doesn't accept", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    expect((await f.withdraw(askId, "answered_in_terminal")).body).toMatchObject({ state: "withdrawn" });
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
    const runnerAsk = askIdOf(await f.submitRunner());
    expect(await f.withdraw(runnerAsk, "answered_in_terminal")).toMatchObject({ status: 400, body: { code: "invalid_permission_request" } });
  });

  it("ends an ask its hook never withdrew once its window has passed", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    const ask = f.queueRepo.getById(askId)!;
    const past = ask.tags!.map((tag) => tag.startsWith("permission-answer-by:") ? `permission-answer-by:${new Date(Date.now() - 120_000).toISOString()}` : tag);
    f.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(past), askId);
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
    const late = await f.answer(askId, { optionId: "allow" });
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answer_window_ended" } });
  });

  it("reads a restarted seat's earlier ask as stale, and decides nothing on it", async () => {
    const f = fixture();
    const before = f.generation();
    const askId = askIdOf(await f.submit());
    f.relaunch();
    expect((await f.read(askId)).body).toMatchObject({ state: "stale" });
    expect((await f.decide(askId, "allow", DECIDER)).body).toMatchObject({ state: "stale", native: { unchanged: true } });
    // The old occupant's hook can't open a new one.
    expect(await f.submit({ generation: before })).toMatchObject({ status: 409, body: { code: "stale_generation" } });
  });

  // #4405 round 6: with the install token, a registered generation isn't called stale while the current one is unknown.
  it("answers a registered generation 503 while the seat's current generation is unknown, and asks nothing", async () => {
    const f = fixture();
    const generation = f.generation();
    const mark = (unknown: 0 | 1) => f.db.prepare("UPDATE sessions SET occupant_tenure_unknown = ? WHERE node_id = ?").run(unknown, f.node.id);
    mark(1);
    expect(await f.submit({ generation })).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
    expect(f.asks()).toHaveLength(0);
    expect(await f.submit({ generation: "11111111-1111-4111-8111-111111111111" })) // unregistered: stale_generation, as before
      .toMatchObject({ status: 409, body: { code: "stale_generation" } });
    mark(0);
    expect(askIdOf(await f.submit({ generation }))).toMatch(/^qitem-/);
  });

  it("after a real failed mint, the predecessor's generation is answered 503, not stale_generation", async () => {
    const f = fixture();
    const before = f.generation();
    f.db.exec("CREATE TRIGGER fail_mint BEFORE INSERT ON occupant_tenures BEGIN SELECT RAISE(ABORT, 'mint refused'); END;");
    f.relaunch();
    expect(await f.submit({ generation: before })).toMatchObject({ status: 503, body: { code: "generation_resolver_error" } });
    expect(f.asks()).toHaveLength(0);
  });

  it("lets the first answer win when two surfaces answer, and tells the second one it was already answered", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { optionId: "allow" });
    const second = await f.decide(askId, "deny", DECIDER);
    expect(second.body).toMatchObject({ state: "answered", optionId: "allow", native: { unchanged: true, by: PERSON } });
    expect(f.notes(askId).some((note) => note.startsWith("runner-permission-decided"))).toBe(false);
    const other = askIdOf(await f.submit());
    await f.decide(other, "deny", DECIDER, { relay: true });
    const click = await f.answer(other, { optionId: "allow" });
    expect(click.status).toBe(409);
    expect((await f.read(other)).body).toMatchObject({ state: "answered", optionId: "deny" });
  });
});

// claude10 (21:55Z and 22:22Z): the person answered a prompt still open on the seat's screen after the hook's five-minute
// window, and OpenRig refused it as too late. The hook now takes an answer for as long as the prompt is open (a day at most):
// an answer to that same prompt is carried, and one to a prompt that ended or changed is still too late.
describe("an answer that comes after five minutes, while the same prompt is still open", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.parse("2026-11-25T21:49:40.000Z")); });
  afterEach(() => { vi.useRealTimers(); });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  /** claude10's second late answer came 7 min 44 s after its ask (22:14:47 to 22:22:31Z): past the old window and its grace. */
  const LATE = 7 * 60_000 + 44_000;

  it("carries the person's relayed yes, recorded as relayed and unconfirmed, and the hook takes it", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    later(LATE);
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    const decided = await f.decide(askId, "allow", ROUTE, { relay: true, personSaid: "Option 1, yes" });
    expect(decided.body).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "relayed", by: ROUTE, reported: "Option 1, yes",
      hookLastRead: isoSeconds(Date.now()) } });
    // Its hook is reading the ask, so the reply reads as it always has.
    expect(decided.body.native).not.toHaveProperty("notReached");
    expect((await f.taken(askId, "allow")).body).toMatchObject({ state: "answered", native: { taken: true } });
  });

  // Orch-advisor's must-fix: a hook killed outright (an OOM kill, say) while its Claude Code lives on leaves its ask open for
  // the rest of its day. An answer to it is recorded, but nothing takes it to the prompt, so the reply says so plainly.
  it("says an answer to an ask its hook stopped reading hasn't reached the prompt, records it all the same, and refuses nothing", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    later(10_000);
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" }); // the hook's last read before it was killed
    const lastRead = isoSeconds(Date.now());
    later(LATE);
    const decided = (await f.decide(askId, "allow", ROUTE, { relay: true, personSaid: "yes" })).body;
    expect(decided).toMatchObject({ ok: true, state: "answered", optionId: "allow", native: { answeredAs: "relayed", by: ROUTE, reported: "yes", hookLastRead: lastRead } });
    expect((decided.native as { notReached: string }).notReached).toBe(`It hasn't reached ${SEAT}'s prompt: the seat's permission hook hasn't`
      + ` read this ask since ${lastRead}, so nothing has taken the answer there (the hook may have been stopped). Check the seat`
      + ` (rig capture ${SEAT}): if its prompt is still open, an answer in its terminal reaches it.`);
    expect(f.notes(askId).filter((note) => note.startsWith("runner-permission-decided"))).toHaveLength(1);
    // A second answer is told the first one counts, and still that it hasn't reached the prompt.
    expect((await f.decide(askId, "deny", ROUTE, { relay: true, personSaid: "no" })).body).toMatchObject({ state: "answered", optionId: "allow",
      native: { unchanged: true, notReached: expect.stringContaining(`It hasn't reached ${SEAT}'s prompt`) } });
    // A hook that does read it again (one that had stalled, say) takes it as usual, and then nothing says it hasn't.
    expect((await f.taken(askId, "allow")).body).toMatchObject({ state: "answered", native: { taken: true } });
    expect((await f.read(askId)).body.native).not.toHaveProperty("notReached");
  });

  it("tells a person who answers in Steering that their answer hasn't reached the prompt when its hook isn't reading", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    later(LATE);
    const answered = await f.answer(askId, { optionId: "allow" });
    expect(answered).toMatchObject({ status: 200, body: { answer: { message: `Your answer on ${askId} is recorded as yours. It hasn't reached`
      + ` ${SEAT}'s prompt: the seat's permission hook hasn't read this ask since ${isoSeconds(Date.now() - LATE)}, so nothing has taken`
      + ` the answer there (the hook may have been stopped). Check the seat (rig capture ${SEAT}): if its prompt is still open, an answer in its terminal reaches it.` } } });
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "person" } });
    // While its hook reads, the receipt is as it was.
    const reading = askIdOf(await f.submit());
    expect(((await f.answer(reading, { optionId: "deny" })).body.answer as { message: string }).message)
      .toBe(`Your answer on ${reading} is recorded as yours, and goes to ${SEAT}'s own prompt as soon as its permission hook reads it. The prompt is also open in the seat's terminal, and the first answer counts; the request's record says when the hook took yours.`);
  });

  it("keeps a late no a no, with the person's words for the seat's agent", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    later(LATE);
    const read = (await f.decide(askId, "deny", ROUTE, { relay: true, personSaid: "No, remove the trailer" })).body;
    expect(read).toMatchObject({ state: "answered", optionId: "deny", native: { answeredAs: "relayed" } });
    expect((read.native as { message: string }).message).toBe(`Denied: ${ROUTE} relayed this as the person's answer (unconfirmed: OpenRig didn't get this answer from them). ${ROUTE} reports they said: "No, remove the trailer"`);
  });

  it("tells a second late answer that the first one counts, and writes nothing", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    later(LATE);
    await f.decide(askId, "deny", ROUTE, { relay: true, personSaid: "no" });
    later(60_000);
    expect((await f.decide(askId, "allow", ROUTE, { relay: true, personSaid: "yes" })).body)
      .toMatchObject({ state: "answered", optionId: "deny", native: { unchanged: true } });
    expect(f.notes(askId).filter((note) => note.startsWith("runner-permission-decided"))).toHaveLength(1);
  });

  it("is still too late for a prompt that ended in the terminal: a No or Esc there, or a Yes whose call resolved", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const refused = askIdOf(await f.submit());
    await f.withdraw(refused, "answered_in_terminal");
    later(LATE);
    expect((await f.decide(refused, "allow", ROUTE, { relay: true, personSaid: "yes" })).body)
      .toMatchObject({ state: "withdrawn", native: { unchanged: true, why: "answered_in_terminal" } });
    const allowed = askIdOf(await f.submit());
    await f.batch([{}]);
    later(LATE);
    expect((await f.decide(allowed, "deny", ROUTE, { relay: true, personSaid: "no" })).body)
      .toMatchObject({ state: "withdrawn", native: { unchanged: true, why: "answered_in_terminal" } });
    expect([...f.notes(refused), ...f.notes(allowed)].some((note) => note.startsWith("runner-permission-decided"))).toBe(false);
  });

  it("never gives a changed prompt the old answer: the new prompt is its own ask, still waiting", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const first = askIdOf(await f.submit());
    await f.batch([{}]); // the first prompt was answered in the terminal, and the seat moved on
    later(1000);
    const next = askIdOf(await f.submit({}, { input: { command: "git push --force origin main", description: "Force-push main" } }));
    later(LATE);
    expect((await f.decide(first, "allow", ROUTE, { relay: true, personSaid: "yes" })).body).toMatchObject({ state: "withdrawn", native: { unchanged: true } });
    expect((await f.read(next)).body).toMatchObject({ state: "pending" });
    expect(f.notes(next).some((note) => note.startsWith("runner-permission-decided"))).toBe(false);
  });

  it("answers in the window exactly as before", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    later(60_000);
    expect((await f.decide(askId, "allow", ROUTE, { relay: true, personSaid: "yes" })).body).toMatchObject({ state: "answered", optionId: "allow",
      native: { answeredAs: "relayed", by: ROUTE } });
  });

  // OpenRig's relay task for a seat's prompt tells the conversation to type the answer into the seat itself, so it waits for
  // as long as the conversation's ask takes an answer.
  it("holds the seat's prompt alert while the ask still takes an answer, past five minutes, and lets it go once the prompt ends", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    later(LATE);
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    expect(f.queueRepo.getById(askId)!.body).toContain("(24 hours)");
    await f.withdraw(askId, "answered_in_terminal");
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
  });

  it("still ends an ask its hook never withdrew once its own window has passed", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    later(hook.WINDOW_SECONDS * 1000 + 120_000);
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answer_window_ended" } });
  });
});

describe("truthful outcome states", () => {
  it("records that the hook took the answer apart from the answer itself, and the tool's completion apart from both", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    expect((await f.taken(askId, "allow")).body).toMatchObject({ state: "pending" });
    expect(f.notes(askId).some((note) => note.startsWith("runner-permission-taken-by-hook"))).toBe(false);
    await f.answer(askId, { optionId: "allow" });
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", native: { answeredAs: "person" } });
    expect((await f.read(askId)).body.native).not.toHaveProperty("taken");
    expect((await f.taken(askId, "allow")).body).toMatchObject({ state: "answered", native: { taken: true } });
    await f.taken(askId, "allow");
    const takenNotes = f.notes(askId).filter((note) => note.startsWith("runner-permission-taken-by-hook"));
    expect(takenNotes).toHaveLength(1);
    expect(takenNotes[0]).toContain("Whether Claude Code applied it isn't seen by OpenRig");
    expect((await f.read(askId)).body.native).not.toHaveProperty("toolCompleted");
    await f.batch([{}]);
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", native: { taken: true, toolCompleted: true } });
    expect(f.notes(askId).filter((note) => note.startsWith("runner-permission-tool-completed"))).toHaveLength(1);
  });

  it("records no completion for a denied call: Claude's batch names it, but it didn't run", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { optionId: "deny" });
    await f.taken(askId, "deny");
    await f.batch([{}]);
    const read = (await f.read(askId)).body;
    expect(read).toMatchObject({ state: "answered", optionId: "deny", native: { taken: true } });
    expect(read.native).not.toHaveProperty("toolCompleted");
    expect(f.notes(askId).some((note) => note.startsWith("runner-permission-tool-completed"))).toBe(false);
  });

  it("shows the exact action with credential-looking text redacted before it's stored, and says so", async () => {
    const f = fixture();
    const secret = "sk-ABCDEFGHIJ0123456789abcdef";
    const askId = askIdOf(await f.submit({}, { input: { command: `curl -H "Authorization: Bearer ${secret}" https://example.test` } }));
    const row = JSON.stringify(f.db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(askId));
    expect(row).not.toContain(secret);
    const ask = f.queueRepo.getById(askId)!;
    expect(ask.body).toContain("[REDACTED]");
    expect(ask.body).toContain("with text that looks like a credential shown as [REDACTED]");
    expect(ask.body).toContain("OpenRig changes nothing in the request");
  });

  it("holds the seat's prompt alert only while a native ask takes an answer", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true);
    await f.withdraw(askId, "answer_window_ended");
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
    await f.submitRunner();
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
  });
});

describe("the real hook process against the real routes", () => {
  async function served(f: ReturnType<typeof fixture>, fetch = f.app.fetch) {
    let server: ReturnType<typeof serve> | undefined;
    const port = await new Promise<number>((ready) => { server = serve({ fetch, port: 0, hostname: "127.0.0.1" }, (info) => ready(info.port)); });
    cleanups.push(() => new Promise<void>((done) => server!.close(() => done())));
    return port;
  }
  /** Run permission-answer.cjs as Claude Code does, with the seat's environment; resolves with its stdout and exit code. */
  function runHook(f: ReturnType<typeof fixture>, port: number, input: Record<string, unknown>, onStart?: (child: ReturnType<typeof spawn>) => void) {
    const child = spawn(process.execPath, [HOOK_SCRIPT], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(),
      OPENRIG_URL: `http://127.0.0.1:${port}`, OPENRIG_ACTIVITY_HOOK_TOKEN: INSTALL, OPENRIG_SESSION_NAME: SEAT, OPENRIG_NODE_ID: f.node.id,
      OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: f.generation() }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stdin.end(JSON.stringify({ hook_event_name: "PermissionRequest", session_id: CONVERSATION, tool_name: "Bash", tool_input: COMMAND,
      permission_mode: "default", ...input }));
    onStart?.(child);
    return new Promise<{ stdout: string; code: number | null }>((done) => child.on("exit", (code) => done({ stdout, code })));
  }
  const openAsk = async (f: ReturnType<typeof fixture>) => {
    for (let i = 0; i < 200; i++) {
      const open = f.asks().find((row) => row.state === "pending");
      if (open) return open.qitemId;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("no ask opened");
  };

  it("returns the person's Allow once to Claude Code, after recording that the hook took it", async () => {
    const f = fixture();
    const port = await served(f);
    const run = runHook(f, port, {});
    const askId = await openAsk(f);
    await f.answer(askId, { optionId: "allow" });
    const { stdout, code } = await run;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    expect((await f.read(askId)).body).toMatchObject({ native: { taken: true } });
  });

  it("returns a Deny with the person's words as Claude Code's message", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const port = await served(f);
    const run = runHook(f, port, {});
    const askId = await openAsk(f);
    const decided = await f.decide(askId, "deny", ROUTE, { relay: true, personSaid: "no, run the test script first" });
    const { stdout } = await run;
    expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny",
      message: `Denied: ${ROUTE} relayed this as the person's answer (unconfirmed: OpenRig didn't get this answer from them). ${ROUTE} reports they said: "no, run the test script first"` } } });
    // Decided while the hook reads: the reply reads as it always has.
    expect(decided.body).toMatchObject({ state: "answered", optionId: "deny" });
    expect(decided.body.native).not.toHaveProperty("notReached");
  });

  it("personSaid reaches the real permission hook whole in a multiline denial", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const port = await served(f);
    const run = runHook(f, port, {});
    const askId = await openAsk(f);
    const decided = await f.decide(askId, "deny", ROUTE, { relay: true, personSaid: LONG_PERSON_WORDS });
    const { stdout, code } = await run;
    expect(code).toBe(0);
    expect(decided.body.native).toMatchObject({ answeredAs: "relayed", reported: LONG_PERSON_WORDS });
    const output = JSON.parse(stdout).hookSpecificOutput.decision;
    expect(output).toEqual({ behavior: "deny", message: `Denied: ${ROUTE} relayed this as the person's answer`
      + ` (unconfirmed: OpenRig didn't get this answer from them). ${ROUTE} reports they said: ${JSON.stringify(LONG_PERSON_WORDS)}` });
    expect(JSON.parse(output.message.slice(output.message.indexOf("reports they said: ") + "reports they said: ".length))).toBe(LONG_PERSON_WORDS);
  });

  it("returns a conditional judgment through the real hook without calling it the person's own yes", async () => {
    const f = fixture({ decider: DECIDER });
    const port = await served(f);
    const run = runHook(f, port, {});
    const askId = await openAsk(f);
    await f.answer(askId, { decision: "yes, as long as it is the docs branch" });
    const decided = await f.decide(askId, "allow", DECIDER, { reason: "this exact action uses the docs branch" });
    expect(decided.body).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "agent", by: DECIDER } });
    const { stdout, code } = await run;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    expect((await f.read(askId)).body).toMatchObject({ native: { taken: true, answeredAs: "agent", said: "yes, as long as it is the docs branch" } });
  });

  it("says an answer hasn't reached the prompt when the hook was killed outright while its Claude Code lives on", async () => {
    const f = fixture({ people: [] });
    await f.routedWork();
    const port = await served(f);
    let child: ReturnType<typeof spawn> | undefined;
    const run = runHook(f, port, {}, (started) => { child = started; });
    const askId = await openAsk(f);
    // An OOM kill, say: no signal handler runs, so nothing withdraws the ask, and this process (its Claude Code) lives on.
    child!.kill("SIGKILL");
    expect((await run).stdout).toBe("");
    // Two minutes on, with no read from the hook since it was killed.
    vi.useFakeTimers({ toFake: ["Date"] });
    cleanups.push(() => { vi.useRealTimers(); });
    vi.setSystemTime(Date.now() + 2 * 60_000);
    const decided = (await f.decide(askId, "allow", ROUTE, { relay: true, personSaid: "yes" })).body;
    expect(decided).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "relayed",
      notReached: expect.stringContaining(`It hasn't reached ${SEAT}'s prompt: the seat's permission hook hasn't read this ask since`) } });
    expect(decided.native).not.toHaveProperty("taken");
  });

  it("exits with no decision when no one can be asked, leaving Claude Code's own prompt", async () => {
    const f = fixture({ people: [] });
    const port = await served(f);
    const { stdout, code } = await runHook(f, port, {});
    expect({ stdout, code }).toEqual({ stdout: "", code: 0 });
    expect(f.asks()).toHaveLength(0);
  });

  it("withdraws its ask as answered in the terminal when Claude Code ends it (a terminal No or Esc), with no decision", async () => {
    const f = fixture();
    const port = await served(f);
    let child: ReturnType<typeof spawn> | undefined;
    const run = runHook(f, port, {}, (started) => { child = started; });
    const askId = await openAsk(f);
    child!.kill("SIGTERM");
    const { stdout, code } = await run;
    expect({ stdout, code }).toEqual({ stdout: "", code: 0 });
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
  });

  const hookLog = (pid: number) => {
    try { return readFileSync(join(tmpdir(), `openrig-permission-answer-${process.getuid?.() ?? "user"}`, "permission-answer.log"), "utf8")
      .split("\n").filter(line => line.includes(`pid=${pid} `)).join("\n"); } catch { return ""; }
  };
  const stoppedOrRecorded = async (child: ReturnType<typeof spawn>) => {
    // Old code exits before learning the ID; fixed code records the signal and waits for the held response.
    await vi.waitFor(() => {
      if (child.exitCode !== null) return;
      expect(hookLog(child.pid!)).toContain("waiting for the in-flight submit before withdrawing");
    }, { timeout: 5000, interval: 10 });
  };

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("submit-stop: retains %s before the submit response and withdraws exactly once", async (signal) => {
    const f = fixture();
    let release!: () => void, persisted!: (id: string) => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const created = new Promise<string>(resolve => { persisted = resolve; });
    let withdrawals = 0;
    const port = await served(f, async request => {
      if (new URL(request.url).pathname.endsWith("/withdraw")) withdrawals++;
      const response = await f.app.fetch(request);
      if (request.method === "POST" && new URL(request.url).pathname === "/api/activity/permission-requests") {
        persisted((await response.clone().json()).askId);
        await gate; // Real ask committed; child cannot know its ID yet.
      }
      return response;
    });
    let child!: ReturnType<typeof spawn>;
    const run = runHook(f, port, {}, started => { child = started; });
    cleanups.push(() => { release(); if (child.exitCode === null) child.kill("SIGKILL"); });
    const askId = await created;
    expect((await f.read(askId)).body.state).toBe("pending");
    child.kill(signal);
    await stoppedOrRecorded(child); // Observe handling before releasing the response, not an arbitrary delay.
    child.kill(signal); // Repeated terminal signals do not duplicate withdrawal.
    release();
    expect(await run).toEqual({ stdout: "", code: 0 });
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
    expect(withdrawals).toBe(1);
  });

  it("submit-stop: keeps the signal-after-known-ID withdrawal as a control", async () => {
    const f = fixture();
    let reading!: () => void;
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    const port = await served(f, request => {
      if (request.method === "GET") reading();
      return f.app.fetch(request);
    });
    let child!: ReturnType<typeof spawn>;
    const run = runHook(f, port, {}, started => { child = started; });
    cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    const askId = await openAsk(f);
    await readStarted;
    child.kill("SIGTERM");
    expect(await run).toEqual({ stdout: "", code: 0 });
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
  });

  it.each(["refused", "no response"])("submit-stop: exits without a decision and reports a stopped submit with %s", async (failure) => {
    const f = fixture();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const submitting = new Promise<void>(resolve => { entered = resolve; });
    const port = await served(f, async () => {
      entered(); await gate;
      return new Response(JSON.stringify({ ok: false }), { status: 503, headers: { "Content-Type": "application/json" } });
    });
    let child!: ReturnType<typeof spawn>;
    const run = runHook(f, port, {}, started => { child = started; });
    cleanups.push(() => { release(); if (child.exitCode === null) child.kill("SIGKILL"); });
    await submitting;
    const stoppedAt = Date.now();
    child.kill("SIGTERM");
    await stoppedOrRecorded(child);
    if (failure === "refused") release();
    expect(await run).toEqual({ stdout: "", code: 0 });
    expect(Date.now() - stoppedAt).toBeLessThan(7500); // Existing 5s submit bound, no extra answer window.
    expect(f.asks()).toHaveLength(0);
    expect(hookLog(child.pid!)).toContain(failure === "refused" ? "the submit was refused (503)" : "the daemon didn't answer the submit");
  });

  async function lostSubmit(f: ReturnType<typeof fixture>, loss: "drop" | "timeout" | "held-drop" | "absent" | "read-drop" | "read-500") {
    let stored!: (id: string | null) => void, reading!: (path: string) => void, release!: () => void;
    const persisted = new Promise<string | null>(resolve => { stored = resolve; });
    const probe = new Promise<string>(resolve => { reading = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let submits = 0, withdrawals = 0;
    // Existing interrupted-transport fixture pattern: run the real route, then destroy only its response's socket.
    const server = createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers)) {
          if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
        }
        const path = new URL(request.url!, "http://localhost").pathname;
        const submit = request.method === "POST" && path === "/api/activity/permission-requests";
        if (submit) submits++;
        if (submit && loss === "absent") { request.socket.destroy(); stored(null); return; }
        if (path.endsWith("/withdraw")) withdrawals++;
        if (request.method === "GET" && (loss === "read-drop" || loss === "read-500")) {
          reading(request.url!);
          if (loss === "read-drop") request.socket.destroy();
          else { response.writeHead(500, { "content-type": "application/json" }); response.end(JSON.stringify({ ok: false })); }
          return;
        }
        const answer = await f.app.fetch(new Request(`http://localhost${request.url}`, {
          method: request.method, headers, ...(request.method === "GET" ? {} : { body: Buffer.concat(chunks).toString("utf8") }),
        }));
        if (submit) {
          const id = (await answer.clone().json()).askId as string;
          if (loss === "held-drop") { stored(id); await gate; }
          if (loss !== "timeout") request.socket.destroy();
          stored(id);
          return; // timeout mode leaves the committed response unwritten until the hook's existing submit timeout.
        }
        if (request.method === "GET") reading(request.url!);
        response.writeHead(answer.status, Object.fromEntries(answer.headers));
        response.end(Buffer.from(await answer.arrayBuffer()));
      } catch (error) { if (!response.destroyed) { response.writeHead(500); response.end(String(error)); } }
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    cleanups.push(() => { release(); server.closeAllConnections(); return new Promise<void>(done => server.close(() => done())); });
    return { port: (server.address() as AddressInfo).port, persisted, probe, release, submits: () => submits, withdrawals: () => withdrawals };
  }

  it.each(["drop", "timeout"] as const)("lost-response: an ended terminal prompt withdraws its committed ask after a %s", async loss => {
    const f = fixture(), wire = await lostSubmit(f, loss);
    let child!: ReturnType<typeof spawn>;
    const run = runHook(f, wire.port, {}, started => { child = started; });
    cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    const askId = await wire.persisted;
    expect(askId).toBeTruthy();
    const probe = await Promise.race([wire.probe, run.then(() => null)]);
    if (probe) expect(new URL(probe, "http://localhost").pathname).toBe(`/api/activity/permission-requests/${askId}`);
    child.kill("SIGTERM");
    expect(await run).toEqual({ stdout: "", code: 0 });
    expect((await f.read(askId!)).body).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
    expect(wire.submits()).toBe(1);
    expect(wire.withdrawals()).toBe(1);
  });

  it("lost-response: a terminal end during submit withdraws even when that response is then dropped", async () => {
    const f = fixture(), wire = await lostSubmit(f, "held-drop");
    let child!: ReturnType<typeof spawn>;
    const run = runHook(f, wire.port, {}, started => { child = started; });
    cleanups.push(() => { wire.release(); if (child.exitCode === null) child.kill("SIGKILL"); });
    const askId = await wire.persisted;
    child.kill("SIGTERM");
    await stoppedOrRecorded(child);
    wire.release();
    expect(await run).toEqual({ stdout: "", code: 0 });
    expect((await f.read(askId!)).body).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
    expect(wire.submits()).toBe(1);
    expect(wire.withdrawals()).toBe(1);
  });

  it("lost-response: the person's answer still reaches the live hook after its submit reply is lost", async () => {
    const f = fixture(), wire = await lostSubmit(f, "drop");
    let child!: ReturnType<typeof spawn>;
    const run = runHook(f, wire.port, {}, started => { child = started; });
    cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    const askId = await wire.persisted;
    await Promise.race([wire.probe, run]);
    await f.answer(askId!, { optionId: "allow" });
    const result = await run;
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }));
    expect((await f.read(askId!)).body).toMatchObject({ native: { taken: true } });
    expect(wire.submits()).toBe(1);
  });

  it.each(["read-drop", "read-500"] as const)("confirm-withdraw: settles a committed ask when its confirming GET gets %s", async loss => {
    const f = fixture(), wire = await lostSubmit(f, loss);
    let child!: ReturnType<typeof spawn>;
    const run = runHook(f, wire.port, {}, started => { child = started; });
    cleanups.push(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    const askId = await wire.persisted;
    expect(askId).toBeTruthy();
    await wire.probe;
    expect(await run).toEqual({ stdout: "", code: 0 });
    expect((await f.read(askId!)).body).toMatchObject({ state: "withdrawn", native: { why: "exited" } });
    expect(wire.submits()).toBe(1);
    expect(wire.withdrawals()).toBe(1);
  });

  it("lost-response: an unreceived submit with no stored ask exits without creating or deciding anything", async () => {
    const f = fixture(), wire = await lostSubmit(f, "absent");
    const started = Date.now();
    expect(await runHook(f, wire.port, {})).toEqual({ stdout: "", code: 0 });
    expect(Date.now() - started).toBeLessThan(7500);
    expect(f.asks()).toHaveLength(0);
    expect(wire.submits()).toBe(1);
    expect(wire.withdrawals()).toBe(0);
  });

  it("withdraws its ask when the Claude Code that started it is gone without ending it", async () => {
    const f = fixture();
    const port = await served(f);
    // A stand-in for Claude Code: it starts the hook, says its pid, and is then killed outright, leaving the hook on its own.
    const parent = spawn(process.execPath, ["-e", `const c = require("node:child_process").spawn(process.execPath, [${JSON.stringify(HOOK_SCRIPT)}],
      { stdio: ["pipe", "ignore", "ignore"] }); process.stdout.write(c.pid + "\\n"); process.stdin.pipe(c.stdin);`], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", OPENRIG_URL: `http://127.0.0.1:${port}`, OPENRIG_ACTIVITY_HOOK_TOKEN: INSTALL,
        OPENRIG_SESSION_NAME: SEAT, OPENRIG_NODE_ID: f.node.id, OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: f.generation() },
      stdio: ["pipe", "pipe", "ignore"] });
    const hookPid = await new Promise<number>((done) => parent.stdout.once("data", (chunk) => done(Number(String(chunk).trim()))));
    cleanups.push(() => { try { process.kill(hookPid, "SIGKILL"); } catch { /* already gone */ } });
    parent.stdin.end(JSON.stringify({ hook_event_name: "PermissionRequest", session_id: CONVERSATION, tool_name: "Bash", tool_input: COMMAND,
      permission_mode: "default" }));
    const askId = await openAsk(f);
    parent.kill("SIGKILL");
    let read = (await f.read(askId)).body;
    for (let i = 0; i < 100 && read.state === "pending"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      read = (await f.read(askId)).body;
    }
    expect(read).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
  });

  it("exits with no decision when its daemon can't be reached", async () => {
    const f = fixture();
    const started = Date.now();
    const { stdout, code } = await runHook(f, 9, {});
    expect({ stdout, code }).toEqual({ stdout: "", code: 0 });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe("the daemon stopping while the hook waits", () => {
  it("answers the waiting read at once with what it has, so the read doesn't hold the daemon's shutdown", async () => {
    let stop!: () => void;
    const f = fixture({ decider: DECIDER, stopping: new Promise<void>((resolve) => { stop = resolve; }) });
    const askId = askIdOf(await f.submit());
    const started = Date.now();
    const waiting = f.readWaiting(askId, 20);
    await new Promise((resolve) => setTimeout(resolve, 100));
    stop();
    expect((await waiting).body).toMatchObject({ state: "pending" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

// dev60-review's R1: every Claude seat's tool batch settles its native asks (up to 64 reads, one per call it names), and the
// wake ladder asks on its ticks whether one holds the seat's prompt alert. Each read walked every row the seat ever sent
// (3.17 s cold for Build's largest sender). Migration 199's partial index lists the native asks alone, by seat and age;
// these cells read the plan of the statement the code itself prepares, as #3965's census cell does.
describe("the reads on every tool batch and wake-ladder tick cover only the seat's native asks", () => {
  const INDEX = "idx_queue_items_native_permission";
  /** The statements prepared while `run` runs that `pick` selects. */
  async function preparedDuring(f: ReturnType<typeof fixture>, pick: (sql: string) => boolean, run: () => unknown): Promise<string[]> {
    const prepare = f.db.prepare.bind(f.db);
    const seen: string[] = [];
    const spy = vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => { if (pick(sql)) seen.push(sql); return prepare(sql); });
    try { await run(); } finally { spy.mockRestore(); }
    return seen;
  }
  const plan = (f: ReturnType<typeof fixture>, sql: string, ...args: unknown[]) =>
    (f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((row) => row.detail).join(" | ");
  /** A long-lived seat: many rows it sent, none of them a native ask. */
  const history = (f: ReturnType<typeof fixture>) => {
    const insert = f.db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, tags)
      VALUES (?, ?, ?, ?, 'lead@perm-rig', 'done', 'x', '["runner-permission"]')`);
    f.db.transaction(() => { for (let i = 0; i < 500; i++) insert.run(`qitem-sent-${i}`, new Date().toISOString(), new Date().toISOString(), SEAT); })();
  };

  it("settles a tool batch through the partial index, with no scan and no sort", async () => {
    const f = fixture();
    history(f);
    const askId = askIdOf(await f.submit());
    const [sql] = await preparedDuring(f, (text) => text.includes("source_session = ? AND ts_created >= ?"), () => f.batch([{ input: { command: "ls" } }]));
    expect(sql).toBeDefined();
    const read = plan(f, sql!, SEAT, new Date(0).toISOString(), '%"permission-call:0123456789abcdef"%');
    expect(read).toContain(`SEARCH queue_items USING INDEX ${INDEX} (source_session=? AND ts_created>?)`);
    expect(read).not.toMatch(/SCAN queue_items|TEMP B-TREE/);
    // What it settles is unchanged: the batch named another call, so the ask still waits; its own call settles it.
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    await f.batch([{}]);
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn", native: { why: "answered_in_terminal" } });
  });

  it("asks whether a native ask holds the seat's prompt alert through the partial index, with no scan and no sort", async () => {
    const f = fixture();
    history(f);
    expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(false);
    await f.submit();
    const [sql] = await preparedDuring(f, (text) => text.includes("state IN ('pending','in-progress','blocked','handed-off')"),
      () => expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true));
    expect(sql).toBeDefined();
    // Bounded by the longest answer window: an ask created before it can't still be taking an answer, so a seat's older
    // native history (handed-off asks stay handed-off) is never read on a tick.
    const read = plan(f, sql!, SEAT, new Date(0).toISOString());
    expect(read).toContain(`SEARCH queue_items USING INDEX ${INDEX} (source_session=? AND ts_created>?)`);
    expect(read).not.toMatch(/SCAN queue_items|TEMP B-TREE/);
  });
});


describe("native prompt-hold handoff lookup plan", () => {
  it("uses the existing successor index while following the current handoff", async () => {
    const f = fixture({ decider: DECIDER });
    const askId = askIdOf(await f.submit());
    await f.answer(askId, { decision: "yes, for that request" });
    const prepare = f.db.prepare.bind(f.db);
    let sql = "";
    const spy = vi.spyOn(f.db, "prepare").mockImplementation((text: string) => {
      if (text.startsWith("WITH RECURSIVE chain")) sql = text;
      return prepare(text);
    });
    try { expect(nativeAskHoldsPrompt(f.db, SEAT)).toBe(true); } finally { spy.mockRestore(); }
    expect(sql).not.toBe("");
    const details = (f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(JSON.stringify([askId])) as Array<{ detail: string }>).map(r => r.detail).join(" | ");
    expect(details).toContain("idx_queue_items_handed_off_from");
    expect(details).not.toMatch(/SCAN queue_items|SCAN next\b/);
  });
});

describe("successive prompts for the same tool input", () => {
  it.each(["allow", "deny"])("does not withdraw a later identical prompt when an earlier %s call resolves", async (optionId) => {
    const f = fixture();
    const first = askIdOf(await f.submit());
    await f.answer(first, { optionId });
    await f.taken(first, optionId);
    const second = askIdOf(await f.submit());
    expect(second).not.toBe(first);
    expect((await f.read(second)).body.state).toBe("pending");
    await f.batch([{}]);
    expect((await f.read(second)).body.state).toBe("pending");
    const earlier = (await f.read(first)).body;
    expect(earlier).toMatchObject({ state: "answered", native: { taken: true } });
    if (optionId === "allow") expect(earlier.native).toHaveProperty("toolCompleted", true);
    else expect(earlier.native).not.toHaveProperty("toolCompleted");
    // A later batch for the second call must not keep matching the first decision forever.
    await f.batch([{}]);
    expect((await f.read(second)).body.state).toBe("withdrawn");
  });
});

describe("routed recovery prompt context", () => {
  it.each([true, false])("routed recovery resolves its receiver's native prompt (has route=%s)", async (routed) => {
    const f = fixture({ owner: null, people: [] });
    const original = await f.queueRepo.create({ sourceSession: "requester@perm-rig", destinationSession: "reviewer@perm-rig",
      body: "Re-check this work", nudge: false, ...(routed ? { returnRoute: ROUTE, returnRouteBasis: "issued-actor" } : {}) });
    f.queueRepo.claim({ qitemId: original.qitemId, destinationSession: "reviewer@perm-rig" });
    const past = new Date(Date.now() - 60 * 60_000).toISOString();
    const before = new Date(Date.now() - 61 * 60_000).toISOString();
    f.db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(past, before, original.qitemId);
    f.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'claimed'").run(past, original.qitemId);
    f.db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'created'").run(before, original.qitemId);
    // A claim's finding goes to its owner first; an owner that can't act (here, confirmed missing) sends it to the
    // orchestrator at once, so the recovery is SEAT's.
    const result = await runStuckSweep({ db: f.db, queueRepo: f.queueRepo, status: createStuckSweepStatus(),
      resolveOrchestrator: () => SEAT, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null,
      sessionConfirmedMissing: (session: string) => session === "reviewer@perm-rig",
      isRegisteredHost: () => false, unclaimedAgeMinutes: 60, log: () => {} });
    expect(result.outcome, result.error).toBe("findings");
    const finding = result.findings.find(row => row.qitemId === original.qitemId && row.action === "created");
    expect(finding).toBeDefined();
    const recovery = f.queueRepo.getById(finding!.findingQitemId)!;
    expect(recovery.destinationSession).toBe(SEAT);
    expect(f.db.prepare("SELECT qitem_id FROM queue_items WHERE destination_session = ?").all(SEAT))
      .toEqual([{ qitem_id: recovery.qitemId }]); // Original work elsewhere cannot mask a missing recovery route.
    f.queueRepo.claim({ qitemId: recovery.qitemId, destinationSession: SEAT });
    const submitted = await f.submit();
    if (routed) {
      expect(submitted.body).toMatchObject({ askedOf: ROUTE });
      expect(f.queueRepo.getById(askIdOf(submitted))).toMatchObject({ destinationSession: ROUTE, state: "pending" });
      expect(f.queueRepo.getById(askIdOf(submitted))?.tags).toContain("permission-asked:return-route");
    } else {
      expect(submitted.body).toMatchObject({ ok: true, state: "not_asked" });
      expect(f.asks()).toHaveLength(0);
    }
  });
});

// A runtime switch's staged successor (started beside the occupant, before the switch commits) hits its own permission
// prompt. It asks the seat's person as the occupant would, and the answer reaches it through its own hook, until the
// switch commits (its ask stays) or ends (its ask is withdrawn, naming the move).
describe("a runtime switch's staged successor asks the seat's person", () => {
  const STAGED = "22222222-2222-4222-8222-222222222222";
  const STAGING = "openrig-switch-01staged";
  /** A switch in progress on the seat, as the switch service records it, with the successor's reserved generation. */
  const stage = (f: ReturnType<typeof fixture>, phase = "preparing") => f.db.prepare(`INSERT INTO seat_runtime_switches (id, node_id,
    canonical_session, staging_session, predecessor_pane, predecessor_generation, successor_generation, from_runtime, to_runtime, phase,
    reason, plan_json, deadline_at) VALUES (?, ?, ?, ?, '%1', ?, ?, 'claude-code', 'claude-code', ?, 'account move', '{}', ?)`)
    .run("01STAGEDSWITCH", f.node.id, SEAT, STAGING, f.generation(), STAGED, phase, new Date(Date.now() + 600_000).toISOString());

  it.each([
    ["Allow once", "allow"],
    ["Deny", "deny"],
  ])("opens an ask for the same person, and their %s reaches the successor's hook", async (_label, optionId) => {
    const f = fixture();
    stage(f);
    const submitted = await f.submit({ generation: STAGED });
    expect(submitted).toMatchObject({ status: 200, body: { ok: true, askedOf: PERSON } });
    const askId = askIdOf(submitted);
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "pending", sourceSession: SEAT, destinationSession: PERSON });
    expect(openStagedAsk(f.db, f.node.id, STAGED)).toMatchObject({ askId, askedOf: PERSON });
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    expect(await f.answer(askId, { optionId })).toMatchObject({ status: 200 });
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", optionId, native: { answeredAs: "person", by: PERSON } });
  });

  it("is refused as before once its switch has ended, and when no switch names it", async () => {
    const f = fixture();
    expect(await f.submit({ generation: STAGED })).toMatchObject({ status: 409, body: { code: "stale_generation" } });
    stage(f, "abandoned");
    expect(await f.submit({ generation: STAGED })).toMatchObject({ status: 409, body: { code: "stale_generation" } });
  });

  // On this line a seat's next prompt from the same generation and actor ends its earlier open ask as moved on (the describe
  // "a prompt that moved on" below). The successor's ask is another generation's, so the occupant's next prompt never ends it,
  // and the successor's ask never ends the occupant's.
  it("leaves the occupant's ask and the successor's ask open beside each other", async () => {
    const f = fixture();
    stage(f);
    const occupantAsk = askIdOf(await f.submit());
    const successorAsk = askIdOf(await f.submit({ generation: STAGED }));
    expect(f.queueRepo.getById(occupantAsk)?.state).toBe("pending");
    const laterOccupantAsk = askIdOf(await f.submit());
    expect(f.queueRepo.getById(occupantAsk)?.state).toBe("canceled");
    expect(f.notes(occupantAsk).some((note) => note.startsWith("runner-permission-withdrawn reason=prompt_moved_on"))).toBe(true);
    for (const askId of [successorAsk, laterOccupantAsk]) {
      expect(f.queueRepo.getById(askId)?.state).toBe("pending");
      expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    }
  });

  // When the seat's current generation can't be read, the successor's ask is no evidence that the occupant was replaced, so
  // the occupant's ask stays open for the person to answer.
  it("leaves the occupant's ask open when the successor asks while the seat's current generation is unknown", async () => {
    const f = fixture();
    stage(f);
    const occupantAsk = askIdOf(await f.submit());
    f.db.prepare("UPDATE sessions SET occupant_tenure_unknown = 1 WHERE node_id = ?").run(f.node.id);
    const successorAsk = askIdOf(await f.submit({ generation: STAGED }));
    expect(f.queueRepo.getById(occupantAsk)?.state).toBe("pending");
    expect(f.notes(occupantAsk).join("\n")).not.toContain("relaunched");
    expect(f.queueRepo.getById(successorAsk)?.state).toBe("pending");
  });

  it("keeps its ask answerable when the switch commits and it becomes the occupant", async () => {
    const f = fixture();
    stage(f, "confirmed");
    const askId = askIdOf(await f.submit({ generation: STAGED }));
    new SessionRegistry(f.db).registerSession(f.node.id, SEAT, "handover", STAGED);
    f.db.prepare("UPDATE seat_runtime_switches SET phase = 'committed', committed_at = ? WHERE id = ?").run(new Date().toISOString(), "01STAGEDSWITCH");
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    expect(await f.answer(askId, { optionId: "allow" })).toMatchObject({ status: 200 });
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", optionId: "allow" });
  });

  it("withdraws its ask when the switch ends before commit, naming the move", async () => {
    const f = fixture();
    stage(f);
    const askId = askIdOf(await f.submit({ generation: STAGED }));
    f.db.prepare("UPDATE seat_runtime_switches SET phase = 'abandoned' WHERE id = ?").run("01STAGEDSWITCH");
    expect(withdrawStagedSuccessorAsks(f.db, f.queueRepo, f.node.id, STAGED, "Moving dev-impl@perm-rig to claude-code (switch 01STAGEDSWITCH) stopped: the successor didn't confirm.")).toBe(1);
    expect(f.queueRepo.getById(askId)?.state).toBe("canceled");
    expect(f.notes(askId).join("\n")).toContain("switch 01STAGEDSWITCH");
    expect(f.notes(askId).join("\n")).toContain("an answer here would reach no one");
    expect((await f.read(askId)).body).toMatchObject({ state: "withdrawn" });
    expect(openStagedAsk(f.db, f.node.id, STAGED)).toBeNull();
  });

  it("with nobody to ask, asks no one and names the staging session where its prompt stays open", async () => {
    const f = fixture({ owner: null });
    stage(f);
    const submitted = await f.submit({ generation: STAGED });
    expect(submitted.body).toMatchObject({ ok: true, state: "not_asked" });
    expect(String(submitted.body.reason)).toContain(`tmux session ${STAGING}`);
    expect(f.asks()).toHaveLength(0);
  });
});

// A Yes in the seat's terminal leaves the permission hook polling, and with
// several edits in one batch the batch's completion (PostToolBatch) comes only after the next prompt, so a pick on the first
// card meanwhile was taken as an answer. The seat's prompts came one at a time on a live seat (each next ask was created within a
// second of the answer before it); Claude Code's docs don't say either way. So the seat's next ask from the same actor ends its
// earlier open one as moved on, and a late pick reads prompt_ended. A person-routed ask answered here says whose answer it
// is, as a conversation's does, and the card's title names the tool's target in plain words.
describe("a prompt that moved on, whose answer a person-routed ask holds, and a title that names the target", () => {
  it("ends the seat's earlier open ask when its next prompt comes, so a late pick is prompt_ended; a subagent's ask stays", async () => {
    const f = fixture();
    const first = askIdOf(await f.submit({}, { input: { command: "npm test" } }));
    const sub = askIdOf(await f.submit({}, { input: { command: "ls" }, agent: "sub-1" }));
    const second = askIdOf(await f.submit({}, { input: { command: "npm run build" } }));
    expect(f.queueRepo.getById(first)).toMatchObject({ state: "canceled" });
    expect(f.notes(first).some((note) => note.startsWith("runner-permission-withdrawn reason=prompt_moved_on"))).toBe(true);
    expect(f.queueRepo.getById(sub)).toMatchObject({ state: "pending" });
    expect(f.queueRepo.getById(second)).toMatchObject({ state: "pending" });
    expect((await f.read(first)).body).toMatchObject({ state: "withdrawn", native: { why: "prompt_moved_on" } });
    const late = await f.answer(first, { optionId: "allow" });
    expect(late).toMatchObject({ status: 409, body: { error: "prompt_ended" } });
    expect(String(late.body.message)).toMatch(/^Too late: /);
    expect(await f.answer(second, { optionId: "allow" })).toMatchObject({ status: 200 });
  });

  it("a resubmitted request finds its own ask and ends nothing", async () => {
    const f = fixture();
    const once = await f.submit({ turnId: "turn-9", requestId: "request-9" });
    const again = await f.submit({ turnId: "turn-9", requestId: "request-9" });
    expect(again.body).toMatchObject({ askId: askIdOf(once), created: false });
    expect(f.queueRepo.getById(askIdOf(once))).toMatchObject({ state: "pending" });
  });

  it("a person-routed ask answered from its card says where, by whom, when and whose answer, as a conversation's does", async () => {
    const f = fixture();
    const askId = askIdOf(await f.submit());
    expect((await f.answer(askId, { optionId: "allow" })).status).toBe(200);
    const opened = await f.card(askId, true);
    expect(opened).toMatchObject({ answered: { place: "studio", by: PERSON, answeredAs: "person" } });
    expect(typeof (opened!.answered as { at?: unknown }).at).toBe("string");
  });

  it("names the tool's target in the summary: a path from the seat's folder or home, a command's first line, a URL", async () => {
    const f = fixture();
    f.db.prepare("UPDATE sessions SET launched_cwd = ? WHERE node_id = ?").run("/work/studio", f.node.id);
    const summary = async (tool: string, input: unknown) => f.queueRepo.getById(askIdOf(await f.submit({}, { tool, input })))!.summary;
    expect(await summary("Edit", { file_path: "/work/studio/pottery-site/index.html", old_string: "a", new_string: "b" }))
      .toBe(`Permission: ${SEAT} asks to Edit: pottery-site/index.html`);
    expect(await summary("Write", { file_path: `${homedir()}/notes/plan.md`, content: "x" })).toBe(`Permission: ${SEAT} asks to Write: ~/notes/plan.md`);
    expect(await summary("Read", { file_path: "/etc/hosts" })).toBe(`Permission: ${SEAT} asks to Read: /etc/hosts`);
    expect(await summary("WebFetch", { url: "https://example.com/docs", prompt: "read it" })).toBe(`Permission: ${SEAT} asks to WebFetch: https://example.com/docs`);
    const long = `npm run build -- ${"--flag ".repeat(20)}`;
    expect(await summary("Bash", { command: `${long}\necho done` })).toBe(`Permission: ${SEAT} asks to Bash: ${long.slice(0, 79)}…`);
    expect(await summary("Glob", { pattern: "**/*.ts" })).toBe(`Permission: ${SEAT} asks to Glob: "pattern": "**/*.ts"`);
  });
});

// Mission Control's `retract` on a seat's own permission prompt: withdrawing the person's answer never revokes what the
// hook already returned or claims a completed call was reversed. The ask reads pending again. The seat's notice is queued
// with a wake through the ordinary delivery, which never types into an open prompt: a wake refused at the seat's prompt
// is retried when that prompt clears.
describe("a seat's own prompt: the person's answer taken back", () => {
  const noticesTo = (f: ReturnType<typeof fixture>, to: string) => f.queueRepo.list({ limit: 100 })
    .filter((row) => row.destinationSession === to && row.tags?.includes("answer-withdrawn") && !row.tags.includes("runner-permission-words"));
  const retract = (f: ReturnType<typeof fixture>, askId: string, answerId: unknown, actor = PERSON) => f.post("/api/mission-control/action",
    { verb: "retract", qitemId: askId, actorSession: actor, answerId }, { "Content-Type": "application/json", "X-OpenRig-Session": actor });

  it("before the hook took it: the prompt's ask reads pending, the seat's note is queued with a wake, and the next answer is the one read", async () => {
    const f = fixture();
    f.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-seat', ?, 'tmux', ?, '%1')").run(f.node.id, SEAT);
    const askId = askIdOf(await f.submit());
    const answered = await f.answer(askId, { optionId: "allow" });
    expect(answered).toMatchObject({ status: 200 });
    const retracted = await retract(f, askId, answered.body.answerId);
    expect(retracted).toMatchObject({ status: 200, body: { verb: "retract",
      retract: { notices: [{ to: SEAT, outcome: "wake_requested" }], message: expect.stringContaining(`A note went to ${SEAT}'s queue, with a wake.`) } } });
    expect(String((retracted.body.retract as { message: string }).message)).not.toMatch(/was told/);
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    expect(noticesTo(f, SEAT)).toHaveLength(1);
    expect(noticesTo(f, SEAT)[0]!.body).toContain("Something may already have happened because of it");
    expect(await f.answer(askId, { optionId: "deny" })).toMatchObject({ status: 200 });
    expect((await f.read(askId)).body).toMatchObject({ state: "answered", optionId: "deny" });
  });

  it("after the hook took it and the call ran: nothing is reversed or made up, and the history keeps the answer", async () => {
    const f = fixture();
    f.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-seat', ?, 'tmux', ?, '%1')").run(f.node.id, SEAT);
    const askId = askIdOf(await f.submit());
    const answered = await f.answer(askId, { optionId: "allow" });
    expect((await f.taken(askId, "allow")).body).toMatchObject({ state: "answered", optionId: "allow" });
    await f.batch([{}]);
    const permits = f.permits().length;
    expect(await retract(f, askId, answered.body.answerId)).toMatchObject({ status: 200, body: { notifyAttempted: true,
      retract: { notices: [{ to: SEAT, outcome: "wake_requested" }] } } });
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    expect(f.permits().length).toBe(permits);
    expect(f.notes(askId).some((note) => note.includes("mission-control:retract"))).toBe(true);
    await vi.waitFor(() => expect(noticesTo(f, SEAT)[0]!.lastNudgeAttempt).toBeTruthy());
  });

  it("words passed to the conversation, taken back before its agent decided: that row is retired, and the next words are a new row its agent decides on", async () => {
    const f = fixture({ people: [], decider: DECIDER });
    await f.routedWork();
    const askId = askIdOf(await f.submit());
    const first = await f.answer(askId, { decision: "only if it's the docs branch" }, "human@host");
    expect(first).toMatchObject({ status: 200, body: { answer: { judging: true } } });
    const firstRow = String(first.body.createdQitemId);
    expect(f.queueRepo.getById(firstRow)).toMatchObject({ destinationSession: ROUTE, state: "pending" });

    const retracted = await retract(f, askId, first.body.answerId, "human@host");
    expect(retracted).toMatchObject({ status: 200 });
    expect(f.queueRepo.getById(firstRow)).toMatchObject({ state: "done", closureReason: "canceled" });
    expect(f.queueRepo.getById(firstRow)!.tags).toContain("answer-withdrawn");
    expect(noticesTo(f, ROUTE)).toHaveLength(1);
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });

    const second = await f.answer(askId, { decision: "only on a branch named docs" }, "human@host");
    expect(second).toMatchObject({ status: 200, body: { answer: { judging: true } } });
    const secondRow = String(second.body.createdQitemId);
    expect(secondRow).not.toBe(firstRow);
    expect(f.queueRepo.getById(secondRow)).toMatchObject({ destinationSession: ROUTE, state: "pending" });
    expect(f.queueRepo.getById(secondRow)!.body).toContain("only on a branch named docs");
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    // The conversation's agent decides on the new words: the decision records them, never the withdrawn ones.
    expect((await f.decide(askId, "allow", ROUTE, { reason: "the docs branch" })).body).toMatchObject({ state: "answered", optionId: "allow" });
    const decided = f.notes(askId).find((note) => note.startsWith("runner-permission-decided"))!;
    expect(decided).toContain("only on a branch named docs");
    expect(decided).not.toContain("only if it's the docs branch");
  });

  it("a note whose wake was refused at the seat's open prompt is woken once that prompt clears", async () => {
    const f = fixture({ people: [], decider: DECIDER });
    await f.routedWork();
    // The seat is in a terminal, so its wake has somewhere to go.
    f.db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-seat', ?, 'tmux', ?, '%1')").run(f.node.id, SEAT);
    let promptOpen = true;
    const sends: Array<{ to: string; ids: string[] }> = [];
    f.queueRepo.attachTransport({ send: async (to: string, _text: string, opts?: { committedOutboxIds?: string[] }) => {
      sends.push({ to, ids: [...(opts?.committedOutboxIds ?? [])] });
      return to === SEAT && promptOpen
        ? { ok: false, sent: false, reason: "target_needs_input", error: `Refused: '${SEAT}' is at an interactive prompt (permission_prompt). No text was sent.` }
        : { ok: true, verified: true, sent: true };
    } } as never);
    const askId = askIdOf(await f.submit());
    const first = await f.answer(askId, { decision: "only if it's the docs branch" }, "human@host");
    const retracted = await retract(f, askId, first.body.answerId, "human@host");
    const notice = (retracted.body.retract as { notices: Array<{ to: string; qitemId: string; outcome: string }> }).notices.find((n) => n.to === SEAT)!;
    expect(notice.outcome).toBe("wake_requested");
    // Refused at the open prompt: nothing typed there.
    await vi.waitFor(() => expect(f.queueRepo.getById(notice.qitemId)!.lastNudgeResult).toMatch(/^failed:Refused: .*interactive prompt/));
    // A new answer is given and decided, and the seat's prompt clears.
    await f.answer(askId, { decision: "only on a branch named docs" }, "human@host");
    expect((await f.decide(askId, "allow", ROUTE, { reason: "the docs branch" })).status).toBe(200);
    promptOpen = false;
    await f.queueRepo.retryPromptWakesOnClear(SEAT, "needs_input");
    await f.queueRepo.retryPromptWakesOnClear(SEAT, "idle");
    await vi.waitFor(() => expect(f.queueRepo.getById(notice.qitemId)!.lastNudgeResult).toBe("verified"));
    expect(sends.filter((send) => send.to === SEAT && send.ids.includes(`wake-intent-${notice.qitemId}`)).length).toBe(2);
  });
});
