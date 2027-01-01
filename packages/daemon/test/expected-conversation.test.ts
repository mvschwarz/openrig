import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { DRAFT_HELD_ELIGIBLE_TAG, OutboxHandler } from "../src/domain/outbox-handler.js";
import { scrubAgedSendLogText } from "../src/domain/queue-retention.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { CodexThreadIdResolver } from "../src/domain/codex-thread-id.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { rebindAndVerifyPaneIdentity } from "../src/domain/seat-attention-reconciler.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { resolveExpectedConversation } from "../src/domain/expected-conversation.js";
import { readProcessTable } from "../src/domain/process-table.js";
import { nodesRoutes, sessionAdminRoutes } from "../src/routes/sessions.js";
import { transportRoutes } from "../src/routes/transport.js";
import { queueRoutes } from "../src/routes/queue.js";
import { eventsRoute } from "../src/routes/events.js";
import { restoreProc, serveFakeProc } from "./helpers/fake-proc.js";
import { recoverFailure, recoveryId, readEvents } from "../../../docs/reference/claude-stopfailure-recovery/recovery.mjs";
import type { PersistedEvent, SeatActivity } from "../src/domain/types.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
function lstart(d: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const two = (n: number) => String(n).padStart(2, "0");
  return `${days[d.getDay()]} ${months[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`;
}
const cleanup: Array<() => unknown> = [];
afterEach(() => { restoreProc(); vi.restoreAllMocks(); syncBuiltinESMExports(); for (const close of cleanup.splice(0).reverse()) close(); });
function fixture(runtime: "claude-code" | "codex" = "claude-code", guarded = false, recipe = false, deliverOverDraft?: () => boolean) {
  const root = mkdtempSync(join(tmpdir(), "expected-conversation-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const db = createAllMigrationsTestDb(); cleanup.push(() => db.close());
  const repo = new RigRepository(db), rig = repo.createRig("expected"), node = repo.addNode(rig.id, "team.worker", { runtime });
  const registry = new SessionRegistry(db), sessionName = "team-worker@expected";
  const session = registry.registerSession(node.id, sessionName); registry.updateStatus(session.id, "running");
  registry.updateResumeToken(session.id, runtime === "codex" ? "codex_id" : "claude_id", A);
  registry.updateBinding(node.id, { tmuxSession: sessionName, tmuxPane: "%1" });
  const observedAt = new Date().toISOString();
  const before = lstart(new Date(Date.now() - 60_000));
  new SeatIdentityStore(db).upsert({ nodeId: node.id, verdict: "verified", evidenceSource: "pane_process", reason: null,
    evidence: { registeredPane: "%1", observedPid: 20, observedPanePid: 10, observedPidStartedAt: before, observedPanePidStartedAt: before, observedCommand: runtime, matchedLayer: 1 }, sessionName, observedAt });
  let pasted = false, staged = "", composer = "";
  const frame = () => ({ screen: ["Ready", "────────────────────", `❯ ${composer}`, "────────────────────", "? for shortcuts", ""].join("\n"), cursor: { x: 2 + composer.length, y: 2, width: 240, height: 60 }, inMode: false });
  let current = A, afterLoad: (() => void) | undefined, beforeKeys: (() => void) | undefined, afterEnter: (() => void) | undefined;
  const commands: string[] = [];
  const tmux = new TmuxAdapter(async command => {
    commands.push(command);
    if (command.includes("load-buffer")) afterLoad?.();
    if (command.includes("paste-buffer")) { pasted = true; composer = staged; }
    if (command.includes("send-keys") && command.includes("Enter")) { composer = ""; afterEnter?.(); }
    return "";
  }, { writeFile: async (_path, text) => { staged = text; }, unlink: async () => {}, tmpName: () => join(root, "paste"), bufferName: () => "expected-test" });
  vi.spyOn(tmux, "getPanePid").mockImplementation(async () => { if (pasted) beforeKeys?.(); return 10; });
  vi.spyOn(tmux, "getPaneCommand").mockResolvedValue(runtime === "codex" ? "codex" : "claude");
  vi.spyOn(tmux, "listPanes").mockResolvedValue([{ id: "%1", index: 0, cwd: root, width: 120, height: 40, active: true }]);
  vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "present" } as never);
  vi.spyOn(tmux, "isPaneInMode").mockResolvedValue(false);
  vi.spyOn(tmux, "capturePaneContent").mockImplementation(async () => guarded ? frame().screen : "❯ ");
  vi.spyOn(tmux, "captureComposerSnapshot").mockImplementation(async () => frame());
  if (deliverOverDraft) vi.spyOn(tmux, "getPaneCursorPosition").mockImplementation(async () => frame().cursor);
  const guard = guarded ? new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)) : undefined;
  if (guard) tmux.deliveryGuard = guard;
  const rows = () => [{ pid: 10, ppid: 1, command: "zsh", startedAt: before }, { pid: 20, ppid: 10,
    command: runtime === "codex" ? `codex resume ${current}` : `claude --session-id ${current}`, startedAt: before }];
  vi.spyOn(ProcessCensus.prototype, "list").mockImplementation(async () => rows());
  vi.spyOn(CodexThreadIdResolver.prototype, "resolve").mockImplementation(async () => current);
  vi.spyOn(CodexThreadIdResolver.prototype, "resolveWithHome").mockImplementation(async () => ({ thread: current, codexHome: root }));
  const store = new ContextUsageStore(db, { stateDir: root, codexHomeDir: root });
  const records = new Map([[A, join(root, "a.jsonl")], [B, join(root, "b.jsonl")]]);
  for (const [id, file] of records) writeFileSync(file, runtime === "codex"
    ? JSON.stringify({ type: "session_meta", payload: { id } }) + "\n" + JSON.stringify({ output: id }) + "\n"
    : JSON.stringify({ type: "user", sessionId: id, message: { content: id } }) + "\n");
  vi.spyOn(store, "readSidecar").mockImplementation(() => ({ ok: true, data: { session_id: current, session_name: sessionName,
    occupant_generation: registry.currentOccupantTenure(node.id)!.generationUuid, sampled_at: new Date().toISOString(), transcript_path: records.get(current), context_window: { used_percentage: 10 } } }));
  vi.spyOn(store, "readCodexTranscriptPath").mockImplementation(id => records.get(id) ?? null);
  const eventBus = new EventBus(db);
  const activityStore = () => new AgentActivityStore({ db, eventBus,
    resolveOccupantGeneration: id => registry.currentOccupantTenure(id)?.generationUuid ?? null });
  let activities = activityStore();
  const createTransport = () => new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: tmux,
    contextUsageStore: store, agentActivityStore: activities, ...(recipe ? { eventBus } : {}), deliverOverDraft, listProcesses: async () => rows(), sleep: async () => {} } as never);
  let transport = createTransport();
  const recoveryOwner = "team-owner@expected";
  const queue = recipe ? new QueueRepository(db, eventBus) : undefined;
  const outbox = recipe ? new OutboxHandler(db) : undefined;
  if (recipe) registry.registerSession(repo.addNode(rig.id, "team.owner", { runtime: "terminal" }).id, recoveryOwner);
  let motion: SeatActivity | null = null;
  const app = new Hono(); app.use("*", async (c, next) => {
    for (const [key, value] of Object.entries({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: tmux, contextUsageStore: store, sessionTransport: transport })) c.set(key as never, value as never);
    if (recipe) {
      for (const [key, value] of Object.entries({ eventBus, queueRepo: queue, outboxHandler: outbox, agentActivityStore: activities,
        seatActivityService: { getSeatActivity: () => motion } })) c.set(key as never, value as never);
    }
    await next();
  }); app.route("/api/sessions", sessionAdminRoutes); app.route("/api/transport", transportRoutes());
  if (recipe) { app.route("/api/queue", queueRoutes()); app.route("/api/events", eventsRoute); app.route("/api/rigs/:rigId/nodes", nodesRoutes); }
  const expected = { nodeId: node.id, sessionName, runtime, nativeId: A };
  const readUrl = () => `/api/sessions/${sessionName}/generation-record-expected?` + new URLSearchParams({ expectedNodeId: node.id, expectedRuntime: runtime, expectedNativeId: A, sinceBytes: "0" });
  return { root, db, registry, node, tmux, guard, get transport() { return transport; }, app, expected, commands, store, records, readUrl, processes: rows, before, observedAt,
    rigId: rig.id, recoveryOwner, outbox, queue,
    motion: () => { motion = { paneId: "%1", isActiveWithinWindow: true, silenceWindowSeconds: 10, lastObservedAt: observedAt, lastActivityAt: observedAt }; },
    restartTransport: () => { activities = activityStore(); transport = createTransport(); },
    report: (hookEvent: string, sourceSequence: number, subtype?: string, occurredAt = new Date(Date.parse(observedAt) + sourceSequence).toISOString(), hookAgentId?: string) => {
      const occupantGeneration = registry.currentOccupantTenure(node.id)!.generationUuid;
      const recorded = activities.recordHookEvent({ sessionName, nodeId: node.id, generation: occupantGeneration, runtime,
        hookEvent, sourceSequence, occurredAt, subtype, hookAgentId });
      if (!recorded.ok) throw new Error(recorded.error);
      return { eventSeq: recorded.event.seq, occupantGeneration };
    },
    replace: () => { current = B; }, onLoad: (fn: () => void) => { afterLoad = fn; }, beforeKeys: (fn: () => void) => { beforeKeys = fn; },
    onEnter: (fn: () => void) => { afterEnter = fn; }, setComposer: (text: string) => { composer = text; } };
}

// Observe only the record fd, without counting unrelated module-loader reads.
function recordReads(file: string, fail = false) {
  const target = fs.statSync(file), original = fs.readSync;
  let calls = 0, bytes = 0;
  vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
    const stat = fs.fstatSync(args[0] as number);
    if (stat.dev === target.dev && stat.ino === target.ino) {
      calls++; bytes += typeof args[3] === "number" ? args[3] : 0;
      if (fail) throw Object.assign(new Error("record disappeared"), { code: "ENOENT" });
    }
    return Reflect.apply(original, fs, args);
  }) as typeof fs.readSync);
  // The handler dynamically imports node:fs's named exports, which are distinct from its default object.
  syncBuiltinESMExports();
  return { get calls() { return calls; }, get bytes() { return bytes; }, reset() { calls = 0; bytes = 0; } };
}

it.each(["claude-code", "codex"] as const)("conditional record reads return the original %s identity and bytes together", async runtime => {
  const f = fixture(runtime), response = await f.app.request(f.readUrl()), body = await response.json();
  expect(response.status).toBe(200); expect(body.checkedIdentity).toEqual(f.expected); expect(body.suffix).toContain(A); expect(body.suffix).not.toContain(B);
});
it.each(["claude-code", "codex"] as const)("conditional %s read refuses A->B after the roster selection", async runtime => {
  const f = fixture(runtime); f.replace(); const response = await f.app.request(f.readUrl());
  expect(response.status).toBe(409); const body = await response.json(); expect(body.error).toBe("expected_identity_mismatch"); expect(body.suffix).toBeUndefined();
});
it.each(["claude-code", "codex"] as const)("conditional %s read refuses replacement during live record resolution", async runtime => {
  const f = fixture(runtime);
  vi.spyOn(ProcessCensus.prototype, "list").mockImplementation(async () => { f.replace(); return f.processes(); });
  const response = await f.app.request(f.readUrl());
  expect(response.status).toBe(409); expect((await response.json()).suffix).toBeUndefined();
});
it("conditional read refuses a Claude file whose content identifies a replacement", async () => {
  const f = fixture(); writeFileSync(f.records.get(A)!, JSON.stringify({ type: "user", sessionId: B }) + "\n");
  expect((await f.app.request(f.readUrl())).status).toBe(409);
});
it.each(["claude-code", "codex"] as const)("conditional %s send refuses A->B inside actual tmux buffer preparation", async runtime => {
  const f = fixture(runtime); f.onLoad(f.replace);
  const result = await f.transport.send(f.expected.sessionName, "for original A", { expectedIdentity: f.expected, deliveryId: "original-send" } as never);
  expect(result.ok).toBe(false); expect(result.reason).toBe("expected_identity_mismatch"); expect(result.sent).toBe(false);
  expect(f.commands.some(command => command.includes("paste-buffer") || command.includes("send-keys"))).toBe(false);
});
// Person-draft delivery (review F2): at a seat with typing protection off under transport.draft_delivery deliver, the
// check for a person's typing after the paste runs in the Enter's own last step, after this send's final conversation
// check. A person who types (through OpenRig's own terminal) while that check is pending gets no Enter, and both texts stay
// in the box. Red before: the check ran before the conversation check, and the Enter submitted both.
it("a person typing during the Enter's final conversation check gets no Enter (typing protection off)", async () => {
  const f = fixture("claude-code", true, false, () => true);
  let typed = false;
  f.beforeKeys(() => {
    if (typed) return;
    typed = true;
    void f.tmux.humanInput(f.expected.sessionName, async () => { f.setComposer("for A and more"); });
  });
  const result = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
  expect(typed).toBe(true);
  expect(result).toMatchObject({ ok: false, sent: true, inputPhase: "written", reason: "draft_input_changed", personDraft: { via: "openrig_terminal" } });
  expect(f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
  expect(f.commands.some(command => command.includes("send-keys") && command.includes("Enter"))).toBe(false);
});
// The same check's own await, on the path where no person's input is seen, comes after this send's conversation check.
// A native conversation change in the same pane and occupant (an in-place /clear: a new resume token) during that await
// takes no Enter; the key's own identity check compares pane and occupant only. Red before: the Enter went to the new
// conversation.
it("a Claude conversation change during the Enter's person check, with no person input, gets no Enter (typing protection off)", async () => {
  const f = fixture("claude-code", true, false, () => true);
  const original = f.guard!.personInputSince.bind(f.guard!);
  let paused = false;
  vi.spyOn(f.guard!, "personInputSince").mockImplementation(async (name, since, o) => {
    if (!paused && f.commands.some(command => command.includes("paste-buffer"))) {
      paused = true;
      f.db.prepare("UPDATE sessions SET resume_token = ? WHERE node_id = ?").run("conversation-after-clear", f.node.id);
    }
    return original(name, since, o);
  });
  const result = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
  expect(paused).toBe(true);
  expect(result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
  expect(f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
  expect(f.commands.some(command => command.includes("send-keys") && command.includes("Enter"))).toBe(false);
});
it.each(["claude-code", "codex"] as const)("conditional %s send refuses replacement after paste before Enter", async runtime => {
  const f = fixture(runtime); f.beforeKeys(f.replace);
  const result = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
  expect(result.ok).toBe(false); expect(result.reason).toBe("expected_identity_mismatch");
  expect(result.sent).toBe(true); expect(result.inputPhase).toBe("written");
  expect(f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
  expect(f.commands.some(command => command.includes("send-keys"))).toBe(false);
});
it("conditional send refuses unavailable identity without input", async () => {
  const f = fixture(); f.db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id=?").run(f.node.id);
  const result = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
  expect(result.reason).toBe("expected_identity_unavailable"); expect(result.sent).toBe(false);
  expect(f.commands.some(command => command.includes("paste-buffer"))).toBe(false);
});
it("conditional send carries the checked original identity receipt", async () => {
  const f = fixture(); const result = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
  expect(result.ok, JSON.stringify(result)).toBe(true); expect((result as any).checkedIdentity).toEqual(f.expected);
  expect(f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
});

describe("an expected activity on conditional input", () => {
  function post(f: ReturnType<typeof fixture>, expectedActivity?: ReturnType<ReturnType<typeof fixture>["report"]>, deliveryId = "activity-wake") {
    return f.app.request("/api/transport/send-expected", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: f.expected.sessionName, expectedIdentity: f.expected, expectedActivity, deliveryId, text: "Continue the lab task." }) });
  }
  const pastes = (f: ReturnType<typeof fixture>) => f.commands.filter(command => command.includes("paste-buffer"));
  const enters = (f: ReturnType<typeof fixture>) => f.commands.filter(command => command.includes("send-keys") && command.includes("Enter"));

  it.each([false, true])("stops a wake when a newer turn is accepted during buffer preparation, with guard %s", async guarded => {
    const f = fixture("claude-code", guarded);
    const original = f.report("StopFailure", 1, "server_error");
    f.onLoad(() => { f.report("UserPromptSubmit", 2); f.report("Stop", 3); });
    const response = await post(f, original);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: "expected_activity_superseded", inputPhase: "not_reached", sent: false });
    expect(pastes(f)).toHaveLength(0);
    expect(enters(f)).toHaveLength(0);
  });

  it("withholds Enter when a newer failure is accepted after the paste, and keeps the newer failure usable", async () => {
    const f = fixture("claude-code", true);
    const original = f.report("StopFailure", 1, "server_error");
    let newer: typeof original | undefined;
    f.beforeKeys(() => { newer ??= f.report("StopFailure", 2, "server_error"); });
    const response = await post(f, original);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: "expected_activity_superseded", inputPhase: "written", sent: true });
    expect(pastes(f)).toHaveLength(1);
    expect(enters(f)).toHaveLength(0);
    expect(f.commands.some(command => command.includes("send-keys"))).toBe(false);
    // Same ID cannot be replayed even if the caller omits the condition.
    await post(f);
    expect(pastes(f)).toHaveLength(1);
    expect(enters(f)).toHaveLength(0);
    expect(newer).toBeDefined();
    expect(f.db.prepare("SELECT seq FROM events WHERE seq=? AND type='agent.activity'").get(newer!.eventSeq)).toEqual({ seq: newer!.eventSeq });
  });

  it.each([false, true])("uses the existing conditional send when prior activity is missing (restart: %s)", async restarted => {
    const f = fixture();
    const original = f.report("StopFailure", 1, "server_error");
    f.db.prepare("DELETE FROM events WHERE seq=?").run(original.eventSeq);
    if (restarted) f.restartTransport();
    const response = await post(f, original);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ activityCondition: "unchecked", warning: expect.stringMatching(/activity condition could not be checked/i) });
    expect(pastes(f)).toHaveLength(1);
    expect(enters(f)).toHaveLength(1);
  });

  it("checks a surviving event after restart and accepts a current failure", async () => {
    const f = fixture();
    const original = f.report("StopFailure", 1, "server_error");
    f.restartTransport();
    const response = await post(f, original);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ activityCondition: "matched" });
    expect(pastes(f)).toHaveLength(1);
    expect(enters(f)).toHaveLength(1);
  });

  it("treats an ambiguous source-order tie as unchecked", async () => {
    const f = fixture();
    const original = f.report("StopFailure", 1, "server_error");
    f.report("Stop", 1);
    const response = await post(f, original);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ activityCondition: "unchecked" });
    expect(pastes(f)).toHaveLength(1);
    expect(enters(f)).toHaveLength(1);
  });

  it("stops a wake when a later main conversation event is followed by a subagent notification", async () => {
    const f = fixture();
    const original = f.report("StopFailure", 1, "server_error");
    f.report("UserPromptSubmit", 2);
    f.report("Notification", 3, "idle_prompt", undefined, "subagent-1");
    const response = await post(f, original);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: "expected_activity_superseded", inputPhase: "not_reached" });
    expect(pastes(f)).toHaveLength(0);
    expect(enters(f)).toHaveLength(0);
  });

  it("can retry an activity-bound ID after a before-input failure, but cannot replay a successful retry", async () => {
    const f = fixture();
    const original = f.report("StopFailure", 1, "server_error");
    const census = vi.spyOn(ProcessCensus.prototype, "list").mockResolvedValueOnce([]);
    expect(await (await post(f, original)).json()).toMatchObject({ inputPhase: "not_reached", sent: false });
    expect(pastes(f)).toHaveLength(0);
    census.mockImplementation(async () => f.processes());
    f.restartTransport();
    const retry = await post(f, original);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ activityCondition: "matched" });
    expect(await (await post(f, original)).json()).toMatchObject({ reason: "delivery_already_attempted" });
    expect(pastes(f)).toHaveLength(1);
    expect(enters(f)).toHaveLength(1);
  });

  it.each(["expired", "unreadable"])("leaves terminal checks in charge when the named activity is %s", async kind => {
    const f = fixture();
    const original = f.report("StopFailure", 1, "server_error", kind === "expired" ? "2020-01-01T00:00:00.000Z" : undefined);
    if (kind === "unreadable") f.db.prepare("UPDATE events SET payload=? WHERE seq=?").run("invalid JSON", original.eventSeq);
    const response = await post(f, original);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ activityCondition: "unchecked" });
    expect(pastes(f)).toHaveLength(1);
    expect(enters(f)).toHaveLength(1);
  });

  it("keeps the condition across a retained send and a restart", async () => {
    const f = fixture("claude-code", true);
    const original = f.report("StopFailure", 1, "server_error");
    await f.guard!.set(f.node.id, true, "test", "hold activity wake");
    expect(await (await post(f, original)).json()).toMatchObject({ outcome: "retained" });
    expect(pastes(f)).toHaveLength(0);
    await f.guard!.set(f.node.id, false, "test", "release input");
    f.report("Stop", 2);
    f.restartTransport();
    const response = await post(f);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: "expected_activity_superseded", inputPhase: "not_reached" });
    expect(pastes(f)).toHaveLength(0);
    expect(enters(f)).toHaveLength(0);
  });

  it("reports an unknown paste effect and doesn't replay the same ID, even without the typing guard", async () => {
    const f = fixture();
    const original = f.report("StopFailure", 1, "server_error");
    const sendText = vi.spyOn(f.tmux, "sendText").mockResolvedValueOnce({ ok: false, code: "unknown", message: "paste reply lost" });
    const response = await post(f, original);
    expect(await response.json()).toMatchObject({ inputPhase: "attempted", error: expect.stringContaining("paste outcome") });
    expect(enters(f)).toHaveLength(0);
    f.restartTransport();
    const retry = await post(f);
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ reason: "delivery_already_attempted" });
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(enters(f)).toHaveLength(0);
  });

  it("keeps the original behavior and response when the activity field is omitted", async () => {
    const f = fixture();
    f.report("StopFailure", 1, "server_error");
    f.onLoad(() => { f.report("Stop", 2); });
    const response = await post(f);
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("activityCondition");
    expect(pastes(f)).toHaveLength(1);
    expect(enters(f)).toHaveLength(1);
  });
});

describe("the opt-in Claude StopFailure recovery recipe", () => {
  function lab(wake = true) {
    const f = fixture("claude-code", true, true);
    const { nodeId, sessionName } = f.expected;
    const config = { eventLogId: "test-log", rigId: f.rigId, senderSession: f.recoveryOwner,
      seats: { [sessionName]: { logicalId: "team.worker", recoveryOwner: f.recoveryOwner } }, wake };
    const checkpoint = { eventLogId: config.eventLogId, cursor: 0, attempts: {} };
    let saved = structuredClone(checkpoint);
    const requests: string[] = [];
    let stopped = false;
    let loseCreateReply = false;
    let loseSendReply = false;
    let seatReadFailure: "always" | "after-create" | null = null;
    let failNote = false;
    let paneReading = false;
    let missingHook = false;
    const request = async (path: string, body?: unknown) => {
      requests.push(path);
      const detail = path.startsWith(`/api/rigs/${f.rigId}/nodes/`);
      if (detail && (seatReadFailure === "always" || seatReadFailure === "after-create" && requests.includes("/api/queue/create"))) {
        return { ok: false, status: 500, body: { error: "temporary read failure" } };
      }
      if (failNote && path.endsWith("/update")) return { ok: false, status: 500, body: { error: "temporary note failure" } };
      if (path === "/api/transport/capture") return { ok: true, status: 200, body: { inputBox: { status: "empty", confidence: "high" } } };
      if (path.startsWith("/api/seat/status/")) return { ok: true, status: 200, body: { inputRoute: "typed", typingGuard: { effectiveMode: "draft-aware", pending: false } } };
      const response = await f.app.request(path, { headers: { "X-OpenRig-Session": config.senderSession, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
      if (path === "/api/queue/create" && loseCreateReply) throw new Error("lost create receipt");
      if (path === "/api/transport/send-expected" && loseSendReply) throw new Error("lost send receipt");
      const result = await response.json();
      if (detail && response.ok) {
        if (stopped) Object.assign(result, { sessionStatus: "exited", lifecycleState: "detached", intentionallyStopped: true });
        if (paneReading) result.agentActivity = { state: "idle", reason: "idle_prompt", evidenceSource: "pane_heuristic" };
        if (missingHook) result.latestHookActivity = null;
      }
      return { ok: response.ok, status: response.status, body: result, created: response.headers.get("X-OpenRig-Queue-Created") === "1" };
    };
    const handle = () => recoverFailure(config, checkpoint, { request, save: async (state: typeof checkpoint) => { saved = structuredClone(state); }, report: () => {} });
    const read = async (sequence: number): Promise<PersistedEvent> => {
      const response = await f.app.request(`/api/events?rigId=${f.rigId}`, { headers: { "Last-Event-ID": String(sequence - 1) } });
      for await (const event of readEvents(response)) if (event.seq === sequence) return event;
      throw new Error(`No accepted event ${sequence}`);
    };
    const failure = async (order: number) => await read(f.report("StopFailure", order, "server_error").eventSeq);
    const id = (event: PersistedEvent) => recoveryId(config.eventLogId, event);
    return { f, requests, handle, read, failure, id, checkpoint, request,
      stop: () => { stopped = true; }, loseCreateReply: () => { loseCreateReply = true; },
      loseSendReply: () => { loseSendReply = true; },
      failSeatRead: (failure: typeof seatReadFailure) => { seatReadFailure = failure; },
      failNote: (fail: boolean) => { failNote = fail; }, usePaneReading: () => { paneReading = true; },
      hideLatestHook: () => { missingHook = true; },
      resume: () => Object.assign(checkpoint, structuredClone(saved)) };
  }

  it("wakes the same conversation once, records a later Stop, and routes a repeat after the first row closed", async () => {
    const t = lab();
    const artifact = join(t.f.root, "lab-artifact.txt");
    const original = await t.failure(1);
    t.f.onEnter(() => { t.f.report("UserPromptSubmit", 2); writeFileSync(artifact, "resumed original task\n"); });
    await t.handle()(original);
    expect(fs.readFileSync(artifact, "utf8")).toBe("resumed original task\n");
    expect(t.f.outbox!.getById(t.id(original))?.deliveryState).toBe("delivered");
    const completed = await t.read(t.f.report("Stop", 3).eventSeq);
    await t.handle()(completed);
    const trail = await t.request(`/api/queue/${t.id(original)}/transitions`);
    expect(trail.body).toEqual(expect.arrayContaining([expect.objectContaining({ transitionNote: expect.stringContaining("after the confirmed wake") })]));
    const closed = await t.request(`/api/queue/${t.id(original)}/update`, { state: "done", closureReason: "no-follow-on", transitionNote: "Verified the lab artifact." });
    expect(closed.ok).toBe(true);
    const later = await t.failure(4);
    await t.handle()(later);
    expect(t.f.queue!.getById(t.id(later))).toMatchObject({ destinationSession: t.f.recoveryOwner, body: expect.stringContaining("A wake was already spent") });
    expect(t.f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
    expect(t.f.commands.filter(command => command.includes("send-keys") && command.includes("Enter"))).toHaveLength(1);
    expect(t.requests.some(path => path.includes("restart"))).toBe(false);
  });

  it("reconciles a lost queue receipt by exact ID, then replays the stream without a second create or a wake", async () => {
    const t = lab();
    const event = await t.failure(1);
    t.loseCreateReply();
    await t.handle()(event);
    const replay = await t.read(event.seq);
    t.checkpoint.cursor = 0; // Simulate interruption before the on-disk cursor reached this event.
    await t.handle()(replay);
    expect(t.f.queue!.getById(t.id(event))?.qitemId).toBe(t.id(event));
    expect(t.requests.filter(path => path === "/api/queue/create")).toHaveLength(1);
    expect(t.requests.filter(path => path === "/api/transport/send-expected")).toHaveLength(0);
    expect(t.checkpoint.cursor).toBe(event.seq);
  });

  it("leaves a newer failure eligible when the obsolete wake never pasted", async () => {
    const t = lab();
    const old = await t.failure(1);
    let later: number | undefined;
    t.f.onLoad(() => { later ??= t.f.report("StopFailure", 2, "server_error").eventSeq; });
    await t.handle()(old);
    expect(t.f.outbox!.getById(t.id(old))?.deliveryState).toBe("failed");
    expect(t.f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(0);
    t.f.onEnter(() => { t.f.report("UserPromptSubmit", 3); });
    const newer = await t.read(later!);
    await t.handle()(newer);
    expect(t.f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
    expect(t.f.outbox!.getById(t.id(newer))?.deliveryState).toBe("delivered");
  });

  it("can replay an eligible failure after a transient node detail error", async () => {
    const t = lab();
    const event = await t.failure(1);
    t.failSeatRead("always");
    await expect(t.handle()(event)).rejects.toThrow("HTTP 500");
    t.resume();
    expect(t.checkpoint.cursor).toBe(0);
    t.failSeatRead(null);
    await t.handle()(event);
    expect(t.f.queue!.getById(t.id(event))?.qitemId).toBe(t.id(event));
    expect(t.f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
  });

  it("checkpoints a failure whose enrolled seat was removed, without creating a row or sending input", async () => {
    const t = lab();
    const event = await t.failure(1);
    new RigRepository(t.f.db).deleteNode(t.f.node.id);
    await t.handle()(event);
    t.resume();
    expect(t.checkpoint.cursor).toBe(event.seq);
    expect(t.f.queue!.getById(t.id(event))).toBeNull();
    expect(t.requests).not.toContain("/api/transport/send-expected");
    expect(t.f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(0);
  });

  it("leaves the existing recovery row for the owner if the second seat read fails", async () => {
    const t = lab();
    const event = await t.failure(1);
    t.failSeatRead("after-create");
    await expect(t.handle()(event)).rejects.toThrow("HTTP 500");
    t.resume();
    expect(t.checkpoint.cursor).toBe(0);
    t.failSeatRead(null);
    await t.handle()(event);
    expect(t.checkpoint.cursor).toBe(event.seq);
    expect(t.f.queue!.getById(t.id(event))?.destinationSession).toBe(t.f.recoveryOwner);
    expect(t.requests.filter(path => path === "/api/queue/create")).toHaveLength(1);
    expect(t.requests).not.toContain(`/api/queue/${t.id(event)}/update`);
    expect(t.requests).not.toContain("/api/transport/send-expected");
    expect(t.f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(0);
  });

  it.each(["pane", "motion"])("finds the current failed hook beneath the %s activity projection", async signal => {
    const t = lab();
    if (signal === "pane") t.usePaneReading();
    else t.f.motion();
    const event = await t.failure(1);
    const detail = await t.request(`/api/rigs/${t.f.rigId}/nodes/${t.f.node.logicalId}`);
    expect(detail.body.agentActivity.reason).toBe(signal === "pane" ? "idle_prompt" : "window_activity_motion");
    await t.handle()(event);
    expect(t.f.queue!.getById(t.id(event))?.qitemId).toBe(t.id(event));
    // Motion still reserves an active pane for the owner to inspect.
    expect(t.requests.filter(path => path === "/api/transport/send-expected")).toHaveLength(signal === "pane" ? 1 : 0);
  });

  it("does not revive a missing hook from the earlier pane projection", async () => {
    const t = lab();
    const event = await t.failure(1);
    t.hideLatestHook();
    await t.handle()(event);
    expect(t.f.queue!.getById(t.id(event))).toBeNull();
    expect(t.requests).not.toContain("/api/transport/send-expected");
  });

  it("persists the released wake before a queue note that can fail", async () => {
    const t = lab();
    const old = await t.failure(1);
    let later: number | undefined;
    t.f.onLoad(() => { later ??= t.f.report("StopFailure", 2, "server_error").eventSeq; });
    t.failNote(true);
    await expect(t.handle()(old)).rejects.toThrow("HTTP 500");
    t.failNote(false);
    t.resume();
    await t.handle()(old);
    await t.handle()(await t.read(later!));
    expect(t.f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
  });

  it("keeps the generation's wake budget spent when the send reply is lost", async () => {
    const t = lab();
    const old = await t.failure(1);
    let later: number | undefined;
    t.f.onLoad(() => { later ??= t.f.report("StopFailure", 2, "server_error").eventSeq; });
    t.loseSendReply();
    await t.handle()(old);
    t.resume();
    await t.handle()(await t.read(later!));
    expect(t.requests.filter(path => path === "/api/transport/send-expected")).toHaveLength(1);
    expect(t.f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(0);
  });

  it.each(["stopped", "newer activity", "old occupant", "unmapped"])("creates no recovery row or input for %s", async reason => {
    const t = lab();
    const event = await t.failure(1) as Extract<PersistedEvent, { type: "agent.activity" }>;
    if (reason === "stopped") t.stop();
    if (reason === "newer activity") t.f.report("Stop", 2);
    const candidate = reason === "unmapped" ? { ...event, sessionName: "other@expected" }
      : reason === "old occupant" ? { ...event, activity: { ...event.activity, generation: "previous-occupant" } } : event;
    await t.handle()(candidate);
    expect(t.requests.filter(path => path === "/api/queue/create" || path === "/api/transport/send-expected")).toEqual([]);
    expect(t.f.commands.filter(command => command.includes("paste-buffer") || command.includes("send-keys"))).toEqual([]);
  });

  it("observation mode advances its cursor without a queue or terminal write", async () => {
    const t = lab(false);
    const event = await t.failure(1);
    await t.handle()(event);
    expect(t.checkpoint.cursor).toBe(event.seq);
    expect(t.requests.filter(path => path === "/api/queue/create" || path === "/api/transport/send-expected" || path.endsWith("/update"))).toEqual([]);
  });
});

it.each([false, true])("keeps an unconfirmed conditional send indeterminate in its durable receipt (guard installed: %s)", async guarded => {
  const f = fixture("claude-code", guarded);
  const result = await f.transport.send(f.expected.sessionName, "for A", {
    expectedIdentity: f.expected, deliveryId: "uncertain-original", verify: true,
  } as never);
  expect(result).toMatchObject({ ok: true, verified: false, outcome: "rendered-unconfirmed" });
  expect(f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id=?").get("uncertain-original"))
    .toEqual({ delivery_state: "indeterminate" });
  expect(f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
  expect(f.commands.filter(command => command.includes("send-keys") && command.includes("Enter"))).toHaveLength(1);
});

it("records an exception after the paste as indeterminate, not pending or failed", async () => {
  const f = fixture();
  vi.spyOn(f.tmux, "sendKeys").mockRejectedValue(new Error("submit reply lost"));
  const result = await f.transport.send(f.expected.sessionName, "for A", {
    expectedIdentity: f.expected, deliveryId: "written-original",
  } as never);
  expect(result).toMatchObject({ ok: false, sent: true, inputPhase: "written" });
  expect(f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id=?").get("written-original"))
    .toEqual({ delivery_state: "indeterminate" });
  expect(f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
});

it("records a lost paste result as indeterminate without claiming it was not written", async () => {
  const f = fixture();
  vi.spyOn(f.tmux, "sendText").mockRejectedValue(new Error("paste reply lost"));
  const result = await f.transport.send(f.expected.sessionName, "for A", {
    expectedIdentity: f.expected, deliveryId: "attempted-original",
  } as never);
  expect(result).toMatchObject({ ok: false, inputPhase: "attempted" });
  expect(result.sent).toBeUndefined();
  expect(f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id=?").get("attempted-original"))
    .toEqual({ delivery_state: "indeterminate" });
});

it("gives an attempted input phase priority over a false sent flag", async () => {
  const f = fixture();
  vi.spyOn(f.transport as never, "sendClassifiedInput" as never).mockResolvedValue({
    ok: false, sessionName: f.expected.sessionName, sent: false, inputPhase: "attempted", reason: "send_failed",
  } as never);
  const result = await f.transport.send(f.expected.sessionName, "for A", {
    expectedIdentity: f.expected, deliveryId: "contradictory-original", waitForIdleMs: 1000,
  } as never);
  expect(result).toMatchObject({ ok: false, sent: false, inputPhase: "attempted" });
  expect(f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id=?").get("contradictory-original"))
    .toEqual({ delivery_state: "indeterminate" });
});
it("retained conditional input keeps its identity through a committed dispatch", async () => {
  const f = fixture(); const guard = new SeatDeliveryGuard(f.db, name => resolveGuardTarget(f.db, name));
  f.tmux.deliveryGuard = guard; await guard.set(f.node.id, true, "test", "hold original");
  const held = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "held-original" } as never);
  expect(held.outcome).toBe("retained"); await guard.set(f.node.id, false, "test", "release current request"); f.replace();
  const result = await f.transport.send(f.expected.sessionName, "for A", { committedOutboxIds: ["held-original"] });
  expect(result.ok).toBe(false); expect(result.reason).toBe("expected_identity_mismatch");
  expect(f.commands.some(command => command.includes("paste-buffer"))).toBe(false);
});
it("delivery-ID reuse cannot replace or omit the original identity constraint", async () => {
  const f = fixture(); f.onLoad(f.replace);
  await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "reused-original" } as never);
  const omitted = await f.transport.send(f.expected.sessionName, "for A", { deliveryId: "reused-original" });
  expect(omitted.ok).toBe(false); expect(omitted.reason).toBe("expected_identity_mismatch");
  const changed = await f.transport.send(f.expected.sessionName, "for A", { deliveryId: "reused-original", expectedIdentity: { ...f.expected, nativeId: B } } as never);
  expect(changed.reason).toBe("delivery_identity_conflict");
});
it("new conditional endpoint refuses a missing expectation, rather than silently sending", async () => {
  const f = fixture(); const response = await f.app.request("/api/transport/send-expected", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session: f.expected.sessionName, text: "hello" }) });
  expect(response.status).toBe(400); expect(f.commands.some(command => command.includes("paste-buffer"))).toBe(false);
});
it("legacy sends retain their ordinary behavior", async () => {
  const f = fixture(); const result = await f.transport.send(f.expected.sessionName, "ordinary input");
  expect(result.ok, JSON.stringify(result)).toBe(true); expect(f.commands.some(command => command.includes("paste-buffer"))).toBe(true);
});

describe("deliver now or not at all", () => {
  function post(f: ReturnType<typeof fixture>, options: Record<string, unknown> = {}) {
    return f.app.request("/api/transport/send-expected", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": f.expected.sessionName },
      body: JSON.stringify({ session: f.expected.sessionName, text: "for original A", expectedIdentity: f.expected,
        deliveryId: "deliver-now", deliverNowOrNotAtAll: true, ...options }) });
  }
  const pastes = (f: ReturnType<typeof fixture>) => f.commands.filter(command => command.includes("paste-buffer"));
  const enters = (f: ReturnType<typeof fixture>) => f.commands.filter(command => command.includes("send-keys") && command.includes("Enter"));
  function reoffer(f: ReturnType<typeof fixture>) {
    const queue = new QueueRepository(f.db, new EventBus(f.db));
    queue.attachOutbox(new OutboxHandler(f.db)); queue.attachTransport(f.transport);
    return queue.deliverDraftHeldMessagesOnIdle(f.expected.sessionName, "idle");
  }
  const ownLeftover = (f: ReturnType<typeof fixture>) => (f.transport as unknown as {
    ownLeftovers: Map<string, { text: string }>;
  }).ownLeftovers.get(f.node.id);
  async function leaveOrdinaryPaste(f: ReturnType<typeof fixture>) {
    f.onEnter(() => { f.setComposer("for original A"); });
    const response = await post(f, { deliveryId: "ordinary-first", deliverNowOrNotAtAll: false });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, submission: "unconfirmed" });
    expect(ownLeftover(f)?.text).toBe("for original A");
    f.onEnter(() => {});
  }
  async function submitOrdinaryPaste(f: ReturnType<typeof fixture>) {
    expect(await f.transport.send(f.expected.sessionName, "", { submitOnly: true, expectedStagedText: "for original A" }))
      .toMatchObject({ ok: true, submitOnly: true });
    expect(ownLeftover(f)?.text).toBe("for original A");
  }

  it.each([false, true])("delivers immediately with the option and leaves no held message (draft-aware: %s)", async draftAware => {
    const f = fixture("claude-code", true);
    if (draftAware) await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect draft");
    const response = await post(f);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, checkedIdentity: f.expected });
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(outbox.heldForNode(f.node.id).items).toEqual([]); expect(outbox.draftHeldSeats()).toEqual([]);
    await reoffer(f);
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it.each([["hold", false], ["hold", true], ["draft-aware", false], ["draft-aware", true]] as const)("refuses a must-wait %s send without input, custody or a later re-offer (activity: %s)", async (mode, activity) => {
    const f = fixture("claude-code", true);
    await f.guard!.set(f.node.id, { mode }, "test", "protect input");
    if (mode === "draft-aware") f.setComposer("person's draft");
    const response = await post(f, activity ? { expectedActivity: f.report("StopFailure", 1, "server_error") } : {});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached",
      reason: mode === "hold" ? "typing_guard_enabled" : "draft_input_busy" });
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    expect(f.commands.some(command => command.includes("send-keys"))).toBe(false);
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")).toBeNull(); expect(outbox.expectedInput("deliver-now")).toBeUndefined();
    expect(outbox.heldForNode(f.node.id).items).toEqual([]); expect(outbox.draftHeldSeats()).toEqual([]);
    f.setComposer(""); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "release input");
    f.restartTransport();
    expect(await reoffer(f)).toBe("done");
    expect(outbox.reopenHeld("deliver-now")).toBe(false);
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it.each([undefined, false])("keeps ordinary held sends when the option is %s", async deliverNowOrNotAtAll => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, true, "test", "hold input");
    const response = await post(f, { deliverNowOrNotAtAll });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, sent: false, outcome: "retained", reason: "typing_guard_enabled" });
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("retained");
    expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it("waits behind an earlier held message without saving or coalescing this request", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("person's draft");
    expect(await (await post(f, { deliveryId: "earlier", deliverNowOrNotAtAll: false })).json()).toMatchObject({ outcome: "retained" });
    f.setComposer("");
    const response = await post(f);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, reason: "draft_held_behind_earlier" });
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")).toBeNull(); expect(outbox.getById("earlier")?.deliveryState).toBe("retained");
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    expect(await reoffer(f)).toBe("done");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    expect(outbox.getById("deliver-now")).toBeNull(); expect(outbox.getById("earlier")?.deliveryState).toBe("delivered");
  });

  it("refuses behind an earlier held message even at full quota, while ordinary sends still type", async () => {
    const f = fixture("claude-code", true, true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("person's draft");
    expect(await (await post(f, { deliveryId: "earlier", deliverNowOrNotAtAll: false })).json()).toMatchObject({ outcome: "retained" });
    const insert = f.db.prepare(`INSERT INTO outbox_entries (outbox_id,sender_session,destination_session,body,ts_dispatched,delivery_state,guard_binding)
      VALUES (?,'filler@expected',?,'filler',?,'retained',?)`);
    for (let i = 0; i < 99; i++) insert.run(`filler-${i}`, f.expected.sessionName, new Date().toISOString(), JSON.stringify({ nodeId: f.node.id }));
    expect(f.outbox!.retentionUsage(f.node.id).count).toBe(100);
    f.setComposer("");
    const response = await post(f);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "draft_held_behind_earlier" });
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    expect(f.outbox!.getById("earlier")?.deliveryState).toBe("retained");
    const ordinary = await f.transport.send(f.expected.sessionName, "ordinary at full quota", { actorSession: f.expected.sessionName });
    expect(ordinary.ok).toBe(true); expect(ordinary.reason).not.toBe("draft_held_behind_earlier");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    expect(f.outbox!.getById("earlier")?.deliveryState).toBe("retained");
  });

  it("does not wait for a busy seat when waitForIdleMs is supplied", async () => {
    const f = fixture("claude-code", true); f.report("UserPromptSubmit", 1);
    const sleep = vi.spyOn(f.transport as never, "sleep" as never);
    const response = await post(f, { waitForIdleMs: 60_000 });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, reason: "mid_work", attempts: 1, waitedMs: expect.any(Number) });
    expect(sleep).not.toHaveBeenCalled();
    expect(new OutboxHandler(f.db).getById("deliver-now")).toBeNull();
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it("refuses an occupied input lease without queuing a later send", async () => {
    const f = fixture("claude-code", true);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    const held = f.guard!.operation(f.expected.sessionName, async () => { entered(); await gate; });
    await ready;
    try {
      const response = await post(f);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, sent: false, reason: "delivery_in_progress" });
      expect(new OutboxHandler(f.db).getById("deliver-now")).toBeNull();
    } finally { release(); await held; }
    await reoffer(f);
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  // A caller's delivery ID names one input: the checked send claims it when admitted, so an overlapping request under the
  // same ID is answered at once (delivery_already_attempted), before identity resolution or any input, and a settled ID is
  // never typed again. The active request's receipt reads `sending` until its own result settles it.
  it("an equivalent request is answered at once while the active request holds the ID", async () => {
    const f = fixture("claude-code", true, true);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    const adapter = f.tmux as unknown as { run(argv: string[], legacy?: string, scope?: string): Promise<string> };
    const run = adapter.run.bind(adapter);
    vi.spyOn(adapter, "run").mockImplementation(async (argv, legacy, scope) => {
      // paste-buffer runs inside guardedInput's lease, before the adapter releases it.
      if (argv[1] === "paste-buffer") { entered(); await gate; }
      return run(argv, legacy, scope);
    });
    const first = post(f);
    await ready;
    let second;
    try {
      const response = await post(f);
      second = await response.json();
      expect(response.status).toBe(409);
      expect(second).toMatchObject({ ok: false, sent: false, reason: "delivery_already_attempted" });
      expect(f.outbox!.getById("deliver-now")).toMatchObject({ deliveryState: "sending" });
      expect(second.inputPhase).toBe("not_reached");
    } finally { release(); await first; }
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);
    expect(await firstResponse.json()).toMatchObject({ ok: true, checkedIdentity: f.expected });
    expect(f.outbox!.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(second).toMatchObject({ reason: "delivery_already_attempted" });
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it.each([["off", true], ["draft-aware", true], ["off", false]] as const)("answers an overlapping ID while startup readiness settles, and never types a settled ID again (guard: %s, first opted in: %s)", async (mode, firstOptedIn) => {
    const f = fixture("claude-code", true);
    await f.guard!.set(f.node.id, { mode }, "test", "select input policy");
    const outbox = new OutboxHandler(f.db);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(f.transport, "reconcileStartupReadiness").mockImplementationOnce(async () => { entered(); await gate; return true; });
    const first = post(f, { deliverNowOrNotAtAll: firstOptedIn }); await ready;
    try {
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
      // Readiness runs after the seat's input lease releases, while the ID still belongs to this attempt.
      expect(await f.guard!.operation(f.expected.sessionName, async () => true, undefined, undefined, { deliverNowOrNotAtAll: true })).toBe(true);
      const response = await post(f);
      expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted" });
      expect(response.status).toBe(409);
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    } finally { release(); await first; }
    const response = await first;
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ok: true, checkedIdentity: f.expected });
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
    // A later request under the settled ID is answered, not typed again: a new input needs a new ID.
    const reuse = await post(f);
    expect(reuse.status).toBe(409); expect(await reuse.json()).toMatchObject({ ok: false, sent: false, reason: "delivery_already_attempted" });
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it.each(["off", "draft-aware"] as const)("answers an ordinary overlapping ID while an opted-in attempt awaits startup readiness (guard: %s)", async mode => {
    const f = fixture("claude-code", true);
    await f.guard!.set(f.node.id, { mode }, "test", "select input policy");
    const outbox = new OutboxHandler(f.db);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(f.transport, "reconcileStartupReadiness").mockImplementationOnce(async () => { entered(); await gate; return true; });
    const first = post(f); await ready;
    try {
      const claimed = outbox.getById("deliver-now")!;
      expect(claimed.deliveryState).toBe("sending");
      expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
      // The input lease is free, but this opted-in attempt still owns the ID until settlement.
      expect(await f.guard!.operation(f.expected.sessionName, async () => true, undefined, undefined, { deliverNowOrNotAtAll: true })).toBe(true);
      const response = await post(f, { deliverNowOrNotAtAll: undefined });
      expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted" });
      expect(response.status).toBe(409);
      expect(outbox.getById("deliver-now")).toEqual(claimed);
      expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
      expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    } finally { release(); await first; }
    const response = await first;
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ok: true, checkedIdentity: f.expected });
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    const reuse = await post(f, { deliverNowOrNotAtAll: mode === "off" ? undefined : true });
    expect(reuse.status).toBe(409); expect(await reuse.json()).toMatchObject({ ok: false, sent: false, reason: "delivery_already_attempted" });
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it("answers an ordinary overlap at once while the opted-in owner settles, and two ordinary requests under one ID type once", async () => {
    const f = fixture("claude-code", true);
    const outbox = new OutboxHandler(f.db);
    let release0!: () => void, entered0!: () => void;
    const gate0 = new Promise<void>(resolve => { release0 = resolve; }), ready0 = new Promise<void>(resolve => { entered0 = resolve; });
    vi.spyOn(f.transport, "reconcileStartupReadiness").mockImplementationOnce(async () => { entered0(); await gate0; return true; });
    const first = post(f); await ready0;
    try {
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      // The overlap is answered before it resolves identity or reaches the seat.
      const overlap = await post(f, { deliverNowOrNotAtAll: undefined });
      expect(await overlap.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted" });
      expect(overlap.status).toBe(409);
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      release0();
      const response = await first;
      expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ok: true, checkedIdentity: f.expected });
      const delivered = outbox.getById("deliver-now")!;
      expect(delivered.deliveryState).toBe("delivered");
      expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
      expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
      const reuse = await post(f, { deliverNowOrNotAtAll: undefined });
      expect(reuse.status).toBe(409); expect(await reuse.json()).toMatchObject({ ok: false, reason: "delivery_already_attempted" });
      expect(outbox.getById("deliver-now")).toEqual(delivered);
      expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    } finally { release0(); await first; }

    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(f.transport, "reconcileStartupReadiness").mockImplementationOnce(async () => { entered(); await gate; return true; });
    const ordinary = post(f, { deliveryId: "ordinary-overlap", deliverNowOrNotAtAll: false }); await ready;
    try {
      const overlap = await post(f, { deliveryId: "ordinary-overlap", deliverNowOrNotAtAll: false });
      expect(overlap.status).toBe(409); expect(await overlap.json()).toMatchObject({ ok: false, sent: false, reason: "delivery_already_attempted" });
    } finally { release(); await ordinary; }
    expect((await ordinary).status).toBe(200);
    expect(outbox.getById("ordinary-overlap")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(2); expect(enters(f)).toHaveLength(2);
  });

  it.each([["delivered", {}], ["indeterminate", { verify: true }]] as const)("keeps the claim when the %s receipt can't be finalized after input, and answers an overlap", async (state, options) => {
    const f = fixture("claude-code", true);
    const outbox = new OutboxHandler(f.db);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    const finalize = vi.spyOn(OutboxHandler.prototype, "finalizeDelivery").mockImplementationOnce(() => { throw new Error("save failed"); });
    vi.spyOn(f.transport, "reconcileStartupReadiness").mockImplementationOnce(async () => { entered(); await gate; return true; });
    const first = post(f, options); await ready;
    try {
      expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
      const overlap = await post(f);
      expect(overlap.status).toBe(409);
      expect(await overlap.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted" });
      release();
      expect(await (await first).json()).toMatchObject({ ok: true, warning: expect.stringContaining("receipt could not be finalized") });
      // The attempt reached this outcome, and its save is what failed.
      expect(finalize).toHaveBeenCalledWith("deliver-now", state);
      // The receipt stays claimed, never settled as certain or offered again.
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
      expect((await (await post(f)).json())).toMatchObject({ ok: false, reason: "delivery_already_attempted" });
      expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    } finally { release(); await first; }
  });

  it("removes a fresh receipt when its owner refuses before input; an overlap meanwhile is answered at once", async () => {
    const f = fixture("claude-code", true);
    const outbox = new OutboxHandler(f.db);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    // Arm the probe only after identity lookup reaches its pane read.
    vi.mocked(f.tmux.getPanePid).mockImplementationOnce(async () => {
      vi.mocked(f.tmux.probeSession).mockImplementationOnce(async () => {
        entered(); await gate; return { state: "transport_unavailable", cause: "test" };
      });
      return 10;
    });
    const first = post(f); await ready;
    try {
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
      const overlap = await post(f);
      expect(overlap.status).toBe(409);
      expect(await overlap.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted" });
      expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
      release();
      const owner = await first;
      expect(await owner.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "tmux_unavailable" });
      expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
      expect(outbox.getById("deliver-now")).toBeNull();
      expect(outbox.expectedInput("deliver-now")).toBeUndefined();
    } finally { release(); await first; }
  });

  it.each(["new", "pre-existing"] as const)("keeps only a pre-existing receipt when its holder refuses before input; an overlap is answered at once (%s)", async record => {
    const f = fixture("claude-code", true, true);
    if (record === "pre-existing") f.outbox!.bindExpectedIdentity({ outboxId: "deliver-now", senderSession: f.expected.sessionName,
      destinationSession: f.expected.sessionName, body: "for original A" }, f.expected);
    await f.guard!.set(f.node.id, { mode: "hold" }, "test", "protect input");
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    // The holder has claimed its receipt before native identity resolution. Pause its first pane read, send the overlap,
    // then let the real transport and hold policy refuse the holder.
    vi.mocked(f.tmux.getPanePid).mockImplementationOnce(async () => { entered(); await gate; return 10; });
    const first = post(f); await ready;
    try {
      expect(f.outbox!.getById("deliver-now")).toMatchObject({ body: "for original A", deliveryState: "sending" });
      expect(f.outbox!.expectedIdentity("deliver-now")).toEqual(f.expected);
      const overlap = await post(f);
      expect(overlap.status).toBe(409);
      expect(await overlap.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted" });
      release();
      const response = await first;
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "typing_guard_enabled" });
      if (record === "new") {
        expect(f.outbox!.getById("deliver-now")).toBeNull();
        expect(f.outbox!.expectedInput("deliver-now")).toBeUndefined();
        expect(f.outbox!.listForSender(f.expected.sessionName)).toEqual([]);
      } else {
        expect(f.outbox!.getById("deliver-now")).toMatchObject({ body: "for original A", deliveryState: "failed" });
        expect(f.outbox!.expectedIdentity("deliver-now")).toEqual(f.expected);
      }
      expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    } finally { release(); await first; }
  });

  it("does not queue native input or fall back to typing", async () => {
    const f = fixture("claude-code", true); new RigRepository(f.db).setNodeInputRoute(f.node.id, "native");
    const response = await post(f);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "native_input_pending" });
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")).toBeNull(); expect(outbox.runnerReceipt("deliver-now")).toBeNull();
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it.each([undefined, 10_000])("keeps an unknown paste outcome uncertain (idle wait: %s)", async waitForIdleMs => {
    const f = fixture("claude-code", true); f.report("Stop", 1);
    vi.spyOn(f.tmux, "sendText").mockResolvedValueOnce({ ok: false, code: "unknown", message: "paste reply lost" });
    const response = await post(f, { waitForIdleMs });
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, inputPhase: "attempted", error: expect.stringContaining("paste outcome") });
    expect(body.sent).not.toBe(false);
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("indeterminate");
    expect(outbox.heldForNode(f.node.id).items).toEqual([]);
    expect(enters(f)).toHaveLength(0);
  });

  it("never retries Enter or remembers the paste for a later automatic submission", async () => {
    const f = fixture("claude-code", true, true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.onEnter(() => { f.setComposer("for original A"); });
    const response = await post(f);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, submission: "unconfirmed", warning: expect.stringContaining("single Enter") });
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    await reoffer(f);
    await f.transport.send(f.expected.sessionName, "later request", { expectedIdentity: f.expected });
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it("keeps submit-only leftover recovery for ordinary sends but never for opted-in sends", async () => {
    for (const deliverNowOrNotAtAll of [false, true]) {
      const f = fixture("claude-code", true);
      await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
      f.setComposer("for original A");
      const snapshot = vi.mocked(f.tmux.captureComposerSnapshot).getMockImplementation()!;
      vi.mocked(f.tmux.captureComposerSnapshot).mockRejectedValue(new Error("unreadable before Enter"));
      const response = await post(f, { text: "", submitOnly: true, expectedStagedText: "for original A", deliverNowOrNotAtAll });
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "submit_failed",
        error: expect.stringContaining("The current input cannot be read") });
      expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
      const guardLeftovers = (f.guard as unknown as { leftovers: Map<string, unknown> }).leftovers;
      expect(guardLeftovers.has(f.node.id)).toBe(!deliverNowOrNotAtAll);
      vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(snapshot);
      const later = await f.transport.send(f.expected.sessionName, "later request", { expectedIdentity: f.expected });
      if (deliverNowOrNotAtAll) {
        expect(later).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
        expect(later.ownPasteSubmitted).toBeUndefined();
        expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
      } else {
        expect(later).toMatchObject({ ok: true, ownPasteSubmitted: true });
        expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(2);
      }
      expect(guardLeftovers.has(f.node.id)).toBe(false);
    }
  });

  it("invalidates an older ordinary leftover when an identical opted-in paste loses its Enter", async () => {
    const f = fixture("claude-code", true, true, () => true);
    await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.beforeKeys(() => { vi.mocked(f.tmux.captureComposerSnapshot).mockRejectedValue(new Error("unreadable")); });
    await post(f, { deliveryId: "ordinary-first", deliverNowOrNotAtAll: false });
    f.beforeKeys(() => {});
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => ({ screen: ["Ready", "────────────────────", "❯ for original A", "────────────────────", "? for shortcuts", ""].join("\n"), cursor: { x: 16, y: 2, width: 240, height: 60 }, inMode: false }));
    const guardLeftovers = (f.guard as unknown as { leftovers: Map<string, unknown> }).leftovers;
    expect(guardLeftovers.has(f.node.id)).toBe(true);
    await f.guard!.set(f.node.id, { mode: "off" }, "test", "release input");
    await f.transport.send(f.expected.sessionName, "", { submitOnly: true, expectedStagedText: "for original A" });
    f.setComposer("");
    f.onEnter(() => { f.setComposer("for original A"); });
    const response = await post(f);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, submission: "unconfirmed" });
    expect(pastes(f)).toHaveLength(2);
    expect(guardLeftovers.has(f.node.id)).toBe(false);
    await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input again");
    const before = enters(f).length;
    f.onEnter(() => {});
    const later = await f.transport.send(f.expected.sessionName, "later request", { expectedIdentity: f.expected });
    expect(later.ownPasteSubmitted).toBeUndefined();
    expect(enters(f)).toHaveLength(before);
    expect(pastes(f)).toHaveLength(2);
    expect(ownLeftover(f)).toBeUndefined();
  });

  it.each(["throw", "failed result"] as const)("invalidates an older ordinary leftover after an opted-in partial paste (%s)", async failure => {
    const f = fixture("claude-code", true, true, () => true);
    await leaveOrdinaryPaste(f); await submitOrdinaryPaste(f);
    vi.spyOn(f.tmux, "sendText").mockImplementationOnce(async (_target, text) => {
      f.setComposer(text);
      if (failure === "throw") throw new Error("paste reply lost after writing");
      return { ok: false, code: "unknown", message: "paste reply lost after writing" };
    });
    const before = enters(f).length;
    const response = await post(f);
    expect(response.status).toBe(failure === "throw" ? 409 : 502);
    expect(await response.json()).toMatchObject({ ok: false, inputPhase: "attempted" });
    expect(enters(f)).toHaveLength(before);
    const leftover = ownLeftover(f);
    const later = await f.transport.send(f.expected.sessionName, "later request", { expectedIdentity: f.expected });
    expect(later.ok).toBe(true); expect(later.ownPasteSubmitted).toBeUndefined();
    expect(enters(f)).toHaveLength(before + 1);
    expect(leftover).toBeUndefined();
  });

  it.each(["throw", "unknown result"] as const)("does not recover an opted-in partial paste matching an older ordinary prefix (%s)", async failure => {
    const f = fixture("claude-code", true, true, () => true);
    await leaveOrdinaryPaste(f); await submitOrdinaryPaste(f);
    const requested = "for original A plus suffix";
    vi.spyOn(f.tmux, "sendText").mockImplementationOnce(async (_target, text) => {
      expect(text).toBe(requested);
      f.setComposer("for original A");
      if (failure === "throw") throw new Error("paste reply lost after writing a prefix");
      return { ok: false, code: "unknown", message: "paste reply lost after writing a prefix" };
    });
    const before = enters(f).length;
    const response = await post(f, { text: requested });
    expect(response.status).toBe(failure === "throw" ? 409 : 502);
    expect(await response.json()).toMatchObject({ ok: false, inputPhase: "attempted" });
    expect(enters(f)).toHaveLength(before);
    const later = await f.transport.send(f.expected.sessionName, "later request", { expectedIdentity: f.expected });
    expect(later.ok).toBe(true); expect(later.ownPasteSubmitted).toBeUndefined();
    expect(enters(f)).toHaveLength(before + 1);
    expect(ownLeftover(f)).toBeUndefined();
  });

  it("does not recover an opted-in paste differing from an older ordinary leftover only in whitespace", async () => {
    const f = fixture("claude-code", true, true, () => true);
    await leaveOrdinaryPaste(f); await submitOrdinaryPaste(f);
    const requested = "for  original A";
    f.onEnter(() => { f.setComposer(requested); });
    const response = await post(f, { text: requested });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, submission: "unconfirmed" });
    expect(pastes(f)).toHaveLength(2);
    const before = enters(f).length;
    f.onEnter(() => {});
    const later = await f.transport.send(f.expected.sessionName, "later request", { expectedIdentity: f.expected });
    expect(later.ok).toBe(true); expect(later.ownPasteSubmitted).toBeUndefined();
    expect(enters(f)).toHaveLength(before + 1); expect(pastes(f)).toHaveLength(3);
    expect(ownLeftover(f)).toBeUndefined();
  });

  it("preserves an earlier ordinary leftover when a different opted-in send is refused before input", async () => {
    const f = fixture("claude-code", true, true, () => true);
    await leaveOrdinaryPaste(f);
    await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    const before = enters(f).length, pasteCount = pastes(f).length;
    const response = await post(f, { text: "different opted-in request" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "draft_input_busy" });
    expect(pastes(f)).toHaveLength(pasteCount); expect(enters(f)).toHaveLength(before);
    expect(ownLeftover(f)?.text).toBe("for original A");
    await f.guard!.set(f.node.id, { mode: "off" }, "test", "release input");
    const later = await f.transport.send(f.expected.sessionName, "later request", { expectedIdentity: f.expected });
    expect(later).toMatchObject({ ok: true, ownPasteSubmitted: true });
    expect(enters(f)).toHaveLength(before + 2); expect(pastes(f)).toHaveLength(pasteCount + 1);
  });

  it("reports a post-paste hold as written and never submits that paste on a later request", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.beforeKeys(() => { f.setComposer("unrelated input"); });
    const response = await post(f);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: true, inputPhase: "written", reason: "draft_input_changed" });
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("indeterminate");
    expect(outbox.heldForNode(f.node.id).items).toEqual([]); expect(outbox.draftHeldSeats()).toEqual([]);
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(0);
    f.beforeKeys(() => {}); f.setComposer("for original A");
    await reoffer(f);
    await f.transport.send(f.expected.sessionName, "later request", { expectedIdentity: f.expected });
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(0);
  });

  it("claims a held record on an opted-in retry so the idle pass never retypes it", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("person's draft");
    const held = await post(f, { deliverNowOrNotAtAll: false });
    expect(held.status).toBe(200);
    expect(await held.json()).toMatchObject({ ok: true, sent: false, outcome: "retained" });
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("retained");
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    f.setComposer("");
    const response = await post(f);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(await reoffer(f)).toBe("done");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
  });

  it("keeps a relayed delivery ID's message digest when an opted-in retry claims its held record; a different message still conflicts", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    // As a relayed send arrives: the envelope is typed, and the delivery ID names the message inside it (exactText).
    const send = (minute: string, message: string, deliverNowOrNotAtAll: boolean) => f.transport.send(f.expected.sessionName,
      `From: sender-a@team@host-a\nSent: 2026-12-15 ${minute}\n\n${message}`, { exactText: message, expectedIdentity: f.expected,
        actorSession: "sender-a@team@host-a", deliveryId: "relayed-now", deliverNowOrNotAtAll } as never);
    const digest = () => (JSON.parse((f.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id='relayed-now'").get() as { guard_delivery: string })
      .guard_delivery) as { inputDigest?: string }).inputDigest;
    f.setComposer("person's draft");
    expect(await send("10:00", "Which audience?", false)).toMatchObject({ sent: false, outcome: "retained" });
    const first = digest();
    expect(first ?? "").toMatch(/^[0-9a-f]{64}$/);
    // The draft is gone and the hold released. (This fixture can't confirm Enter after pasting a multi-line envelope in
    // draft-aware mode.) The retry still claims the held record and settles it through the deliver-now path.
    f.setComposer(""); await f.guard!.set(f.node.id, { mode: "off" }, "test", "release input");
    const retry = await send("10:01", "Which audience?", true);
    expect(retry.ok, JSON.stringify(retry)).toBe(true);
    expect(new OutboxHandler(f.db).getById("relayed-now")?.deliveryState).toBe("delivered");
    expect(digest()).toBe(first);
    expect(await send("10:02", "Which deadline?", true)).toMatchObject({ ok: false, sent: false, reason: "delivery_identity_conflict" });
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it("refuses an opted-in retry while the idle pass holds its claim, without settling that claim", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("person's draft");
    expect(await (await post(f, { deliverNowOrNotAtAll: false })).json()).toMatchObject({ outcome: "retained" });
    f.setComposer("");
    const outbox = new OutboxHandler(f.db);
    let release!: () => void, entered!: () => void, retry!: () => void, responded!: (response: Response) => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    const retryGate = new Promise<void>(resolve => { retry = resolve; }), responseReady = new Promise<Response>(resolve => { responded = resolve; });
    const held = f.guard!.operation(f.expected.sessionName, async () => {
      entered(); await retryGate;
      // The retry inherits this lease, so claim ownership must refuse it even though the lease itself admits it.
      responded(await post(f)); await gate;
    });
    await ready;
    const idle = reoffer(f);
    try {
      await vi.waitFor(() => expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending"));
      retry();
      const response = await responseReady;
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached" });
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    } finally { retry(); release(); await held; await idle; }
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);

    // A failed later claim must also roll back its reopen and return this attempt's earlier claim to held custody.
    const ids = ["claim-first", "claim-second"];
    for (const id of ids) outbox.retain({ outboxId: id, senderSession: f.expected.sessionName,
      destinationSession: f.expected.sessionName, body: "combined", tags: ["test:original"] }, f.guard!.target(f.expected.sessionName), false, { coalesce: false, sameSend: ids });
    const claim = OutboxHandler.prototype.claimForDelivery;
    for (const failure of ["throws", "moved"] as const) {
      const spy = vi.spyOn(OutboxHandler.prototype, "claimForDelivery").mockImplementation(function (id) {
        if (id !== "claim-second") return claim.call(this, id);
        if (failure === "throws") throw new Error("claim transaction failed");
        return false;
      });
      try {
        const result = await f.transport.send(f.expected.sessionName, "combined", { committedOutboxIds: ids,
          expectedIdentity: f.expected, actorSession: f.expected.sessionName, deliverNowOrNotAtAll: true });
        expect(result).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_in_progress" });
        for (const id of ids) expect(outbox.getById(id)).toMatchObject({ deliveryState: "retained", tags: ["test:original"],
          guardBinding: f.guard!.target(f.expected.sessionName) });
        expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
      } finally { spy.mockRestore(); }
    }
  });

  it("preserves an activity-bound held record and its binding and tags after an opted-in draft refusal", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    const expectedActivity = f.report("StopFailure", 1, "server_error");
    f.setComposer("person's draft");
    expect(await (await post(f, { deliverNowOrNotAtAll: false, expectedActivity })).json()).toMatchObject({ outcome: "retained" });
    // Keep an already eligible record's original tags; activity-bound ordinary sends don't add eligibility themselves.
    const tags = [DRAFT_HELD_ELIGIBLE_TAG, "test:original"];
    f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id='deliver-now'").run(JSON.stringify(tags));
    const outbox = new OutboxHandler(f.db), original = outbox.getById("deliver-now")!;
    const response = await post(f, { expectedActivity });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "draft_input_busy" });
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "retained", guardBinding: original.guardBinding, tags });
    expect(outbox.expectedInput("deliver-now")).toMatchObject({ expectedIdentity: f.expected, expectedActivity });
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    f.setComposer("");
    expect(await reoffer(f)).toBe("done");
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);

    // A retry owns its outer activity claim, so clearing the draft admits exactly one input attempt for that ID.
    f.setComposer("person's draft");
    expect(await (await post(f, { deliveryId: "activity-success", deliverNowOrNotAtAll: false, expectedActivity })).json())
      .toMatchObject({ outcome: "retained" });
    f.setComposer("");
    expect(await (await post(f, { deliveryId: "activity-success", expectedActivity })).json()).toMatchObject({ ok: true });
    expect(outbox.getById("activity-success")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(2); expect(enters(f)).toHaveLength(2);

    // Identity resolution can throw after the outer claim and before local delivery: the catch must preserve it too.
    f.setComposer("person's draft");
    expect(await (await post(f, { deliveryId: "activity-catch", deliverNowOrNotAtAll: false, expectedActivity })).json())
      .toMatchObject({ outcome: "retained" });
    const beforeCatch = outbox.getById("activity-catch")!;
    f.replace();
    const refused = await post(f, { deliveryId: "activity-catch", expectedActivity });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "expected_identity_mismatch" });
    expect(outbox.getById("activity-catch")).toMatchObject({ deliveryState: "retained", guardBinding: beforeCatch.guardBinding, tags: beforeCatch.tags });
    expect(outbox.expectedInput("activity-catch")).toMatchObject({ expectedIdentity: f.expected, expectedActivity });
    expect(pastes(f)).toHaveLength(2); expect(enters(f)).toHaveLength(2);
  });

  it("preserves a held record's binding and tags when the opted-in target changes before paste", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("person's draft");
    expect(await (await post(f, { deliverNowOrNotAtAll: false })).json()).toMatchObject({ outcome: "retained" });
    const outbox = new OutboxHandler(f.db), original = outbox.getById("deliver-now")!;
    f.setComposer("");
    const snapshot = vi.mocked(f.tmux.captureComposerSnapshot).getMockImplementation()!;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementationOnce(async (...args) => {
      const frame = await snapshot(...args);
      f.registry.updateBinding(f.node.id, { tmuxSession: f.expected.sessionName, tmuxPane: "%2" });
      return frame;
    });
    const response = await post(f);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "guard_target_changed" });
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "retained", guardBinding: original.guardBinding, tags: original.tags });
    expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
    expect(await reoffer(f)).toBe("done");
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it("preserves a held retry when the binding changes during guard-off readiness", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("draft");
    expect(await (await post(f, { deliverNowOrNotAtAll: false })).json()).toMatchObject({ outcome: "retained" });
    const outbox = new OutboxHandler(f.db), original = outbox.getById("deliver-now")!;
    f.setComposer(""); await f.guard!.set(f.node.id, { mode: "off" }, "test", "release input");
    const transport = f.transport as unknown as { claudeDeliveryObservation: (...args: never[]) => Promise<unknown> };
    const observe = transport.claudeDeliveryObservation.bind(transport);
    vi.spyOn(transport, "claudeDeliveryObservation").mockImplementationOnce(async (...args) => {
      const result = await observe(...args);
      f.registry.updateBinding(f.node.id, { tmuxSession: f.expected.sessionName, tmuxPane: "%2" });
      return result;
    });
    const response = await post(f);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "target_runtime_conflict" });
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "retained", body: original.body, guardBinding: original.guardBinding, tags: original.tags });
    expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it("preserves an activity-bound held retry when the binding changes during a lease-free idle observation", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    const expectedActivity = f.report("Stop", 1);
    f.setComposer("draft");
    expect(await (await post(f, { deliverNowOrNotAtAll: false, expectedActivity })).json()).toMatchObject({ outcome: "retained" });
    const tags = [DRAFT_HELD_ELIGIBLE_TAG, "test:original"];
    f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id='deliver-now'").run(JSON.stringify(tags));
    const outbox = new OutboxHandler(f.db), original = outbox.getById("deliver-now")!;
    f.setComposer(""); await f.guard!.set(f.node.id, { mode: "off" }, "test", "release input");
    const transport = f.transport as unknown as { classifySendReadiness: (...args: never[]) => Promise<{ state: string }> };
    const observe = transport.classifySendReadiness.bind(transport);
    vi.spyOn(transport, "classifySendReadiness").mockImplementationOnce(async (...args) => {
      const activity = await observe(...args);
      expect(activity.state).toBe("idle");
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      expect(await f.guard!.operation(f.expected.sessionName, async () => true, undefined, undefined, { deliverNowOrNotAtAll: true })).toBe(true);
      f.registry.updateBinding(f.node.id, { tmuxSession: f.expected.sessionName, tmuxPane: "%2" });
      return activity;
    });
    const response = await post(f, { expectedActivity, waitForIdleMs: 60_000 });
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "guard_target_changed",
      error: "Input target/occupant changed; no input written.", activity: { state: "idle" }, waitedMs: expect.any(Number), attempts: 1 });
    expect(response.status).toBe(409);
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "retained", body: original.body, guardBinding: original.guardBinding, tags });
    expect(outbox.expectedInput("deliver-now")).toMatchObject({ expectedIdentity: f.expected, expectedActivity });
    expect(outbox.draftHeldSeats()).toEqual([{ session: f.expected.sessionName, newest: original.tsDispatched }]);
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    // Restore the original binding and leave a draft: the idle pass still offers this held message without typing.
    f.registry.updateBinding(f.node.id, { tmuxSession: f.expected.sessionName, tmuxPane: "%1" });
    f.setComposer("draft"); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input again");
    expect(await reoffer(f)).toBe("draft");
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "retained", body: original.body, guardBinding: original.guardBinding, tags });
    expect(outbox.expectedInput("deliver-now")).toMatchObject({ expectedIdentity: f.expected, expectedActivity });
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it.each([undefined, 60_000])("preserves a claimed held retry after runtime verification fails (idle wait: %s)", async waitForIdleMs => {
    const f = fixture("codex", true);
    await f.guard!.set(f.node.id, { mode: "hold" }, "test", "protect input");
    const expectedActivity = f.report("Stop", 1);
    expect(await (await post(f, { deliverNowOrNotAtAll: false, expectedActivity })).json()).toMatchObject({ outcome: "retained" });
    const tags = [DRAFT_HELD_ELIGIBLE_TAG, "test:original"];
    f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id='deliver-now'").run(JSON.stringify(tags));
    const outbox = new OutboxHandler(f.db), original = outbox.getById("deliver-now")!;
    await f.guard!.set(f.node.id, { mode: "off" }, "test", "release input");
    // Native identity resolves first. The later runtime check finds a shell whose pane no longer proves Codex.
    vi.mocked(f.tmux.getPaneCommand).mockImplementationOnce(async () => {
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      vi.mocked(f.tmux.getPanePid).mockResolvedValue(999);
      if (waitForIdleMs !== undefined)
        expect(await f.guard!.operation(f.expected.sessionName, async () => true, undefined, undefined, { deliverNowOrNotAtAll: true })).toBe(true);
      return "bash";
    });
    const response = await post(f, { expectedActivity, waitForIdleMs }), result = await response.json();
    expect(result).toMatchObject({ ok: false, sent: false, reason: "target_runtime_unverified" });
    expect(response.status).toBe(409);
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "retained", body: original.body, guardBinding: original.guardBinding, tags });
    expect(result.inputPhase).toBe("not_reached");
    expect(outbox.expectedInput("deliver-now")).toMatchObject({ expectedIdentity: f.expected, expectedActivity });
    expect(outbox.heldForNode(f.node.id).items.map(item => item.outboxId)).toEqual(["deliver-now"]);
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    vi.mocked(f.tmux.getPanePid).mockResolvedValue(10);
    const retry = await post(f, { expectedActivity });
    expect(retry.status).toBe(200); expect(await retry.json()).toMatchObject({ ok: true });
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it("preserves a held retry when copy mode cannot be left with the guard off", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("draft");
    expect(await (await post(f, { deliverNowOrNotAtAll: false })).json()).toMatchObject({ outcome: "retained" });
    const tags = [DRAFT_HELD_ELIGIBLE_TAG, "test:original"];
    f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id='deliver-now'").run(JSON.stringify(tags));
    const outbox = new OutboxHandler(f.db), original = outbox.getById("deliver-now")!;
    f.setComposer(""); await f.guard!.set(f.node.id, { mode: "off" }, "test", "release input");
    vi.mocked(f.tmux.isPaneInMode).mockResolvedValue(true);
    const cancel = vi.spyOn(f.tmux, "cancelPaneMode").mockImplementation(async () => {
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      return { ok: false, code: "unknown", message: "cannot leave copy mode" };
    });
    const response = await post(f), result = await response.json();
    expect(result).toMatchObject({ ok: false, sent: false, reason: "pane_in_mode" });
    expect(cancel).toHaveBeenCalledWith(f.expected.sessionName);
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "retained", body: original.body, guardBinding: original.guardBinding, tags });
    expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
    expect(result.inputPhase).toBe("not_reached");
    vi.mocked(f.tmux.isPaneInMode).mockResolvedValue(false);
    await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input again");
    expect(await reoffer(f)).toBe("done");
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it("preserves a held record's binding and tags when the opted-in caller cancels before paste", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("person's draft");
    expect(await (await post(f, { deliverNowOrNotAtAll: false })).json()).toMatchObject({ outcome: "retained" });
    const outbox = new OutboxHandler(f.db), original = outbox.getById("deliver-now")!;
    f.setComposer("");
    const controller = new AbortController(); f.onLoad(() => controller.abort());
    const result = await f.transport.send(f.expected.sessionName, "for original A", { expectedIdentity: f.expected,
      actorSession: f.expected.sessionName, deliveryId: "deliver-now", deliverNowOrNotAtAll: true, signal: controller.signal });
    expect(result).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "caller_cancelled" });
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "retained", guardBinding: original.guardBinding, tags: original.tags });
    expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    f.onLoad(() => {});
    expect(await reoffer(f)).toBe("done");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it.each([false, true])("a held retry claims its record when admitted, so the idle pass meanwhile doesn't type it; the retry types it once (guard off: %s)", async guardOff => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("draft");
    await post(f, { deliverNowOrNotAtAll: false });
    f.setComposer("");
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(f.tmux.getPanePid).mockImplementationOnce(async () => { entered(); await gate; return 10; });
    const retry = post(f); await ready;
    try {
      expect(new OutboxHandler(f.db).getById("deliver-now")?.deliveryState).toBe("sending");
      expect(await reoffer(f)).toBe("done");
      expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
      if (guardOff) await f.guard!.set(f.node.id, { mode: "off" }, "test", "release input");
    } finally { release(); }
    const response = await retry;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, checkedIdentity: f.expected });
    expect(new OutboxHandler(f.db).getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    // A later idle pass (done, or skipped with the guard off) types nothing more.
    expect(await reoffer(f)).toBe(guardOff ? "skipped" : "done");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it("answers an opted-in retry at once while an ordinary send holds the ID; the ordinary send is held, then typed once by the idle pass", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("draft");
    const outbox = new OutboxHandler(f.db);
    const gates = Array.from({ length: 2 }, () => {
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
      return { release, entered, gate, ready };
    });
    vi.mocked(f.tmux.getPanePid).mockImplementationOnce(async () => { gates[0].entered(); await gates[0].gate; return 10; });
    const adapter = f.tmux as unknown as { run(argv: string[], legacy?: string, scope?: string): Promise<string> };
    const run = adapter.run.bind(adapter);
    vi.spyOn(adapter, "run").mockImplementation(async (argv, legacy, scope) => {
      if (argv[1] === "paste-buffer") { gates[1].entered(); await gates[1].gate; }
      return run(argv, legacy, scope);
    });
    const ordinary = post(f, { deliverNowOrNotAtAll: false }); await gates[0].ready;
    let idle: ReturnType<typeof reoffer> | undefined;
    try {
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      const retry = await post(f);
      expect(retry.status).toBe(409);
      expect(await retry.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted" });
      gates[0].release();
      const held = await ordinary;
      expect(held.status).toBe(200);
      expect(await held.json()).toMatchObject({ ok: true, sent: false, outcome: "retained", reason: "draft_input_busy" });
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("retained");
      expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
      f.setComposer(""); idle = reoffer(f); await gates[1].ready;
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      gates[1].release(); expect(await idle).toBe("done");
      expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "delivered", body: "for original A" });
      expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
      expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    } finally { for (const gate of gates) gate.release(); await Promise.all([ordinary, idle]); }
  });

  it("answers an ordinary send at once while an opted-in creator holds the ID; the creator's draft refusal leaves no receipt", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("draft");
    const outbox = new OutboxHandler(f.db);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(f.tmux.getPanePid).mockImplementationOnce(async () => { entered(); await gate; return 10; });
    const creator = post(f); await ready;
    try {
      expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
      const ordinary = await post(f, { deliverNowOrNotAtAll: false });
      expect(ordinary.status).toBe(409);
      expect(await ordinary.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted" });
      release();
      const refused = await creator;
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "draft_input_busy" });
      expect(outbox.getById("deliver-now")).toBeNull();
      expect(outbox.heldForNode(f.node.id).items).toEqual([]);
      f.setComposer(""); expect(await reoffer(f)).toBe("done");
      expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
    } finally { release(); await creator; }
  });

  it.each(["", "draft"])("recovers that race when the ordinary send is retried under the same ID after the creator's own result shows nothing typed and its receipt is gone (composer: %j)", async composer => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("draft");
    const outbox = new OutboxHandler(f.db);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(f.tmux.getPanePid).mockImplementationOnce(async () => { entered(); await gate; return 10; });
    const creator = post(f); await ready;
    let refused: unknown;
    try { refused = await (await post(f, { deliverNowOrNotAtAll: false })).json(); } finally { release(); }
    // This refusal's sent:false describes this request only, not the creator's attempt: it's no reason to retry.
    expect(refused).toMatchObject({ ok: false, sent: false, reason: "delivery_already_attempted" });
    // The creator's own result is: nothing was typed, and its fresh receipt is gone.
    expect(await (await creator).json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "draft_input_busy" });
    expect(outbox.getById("deliver-now")).toBeNull();
    f.setComposer(composer);
    const retry = await post(f, { deliverNowOrNotAtAll: false });
    expect(retry.status).toBe(200);
    if (composer) {
      expect(await retry.json()).toMatchObject({ ok: true, sent: false, outcome: "retained", reason: "draft_input_busy" });
      expect(pastes(f)).toHaveLength(0);
      f.setComposer("");
    } else {
      expect(await retry.json()).toMatchObject({ ok: true, checkedIdentity: f.expected });
    }
    expect(await reoffer(f)).toBe("done");
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "delivered", body: "for original A" });
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });


  it("answers a retry at once while the idle pass is sending its held record", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("draft"); await post(f, { deliverNowOrNotAtAll: false }); f.setComposer("");
    const outbox = new OutboxHandler(f.db);
    expect(outbox.reopenHeld("deliver-now")).toBe(true); expect(outbox.claimForDelivery("deliver-now")).toBe(true);
    const response = await post(f);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted" });
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("sending");
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it("preserves an already-held message on mid_work and delivers it on idle", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("draft"); await post(f, { deliverNowOrNotAtAll: false }); f.setComposer("");
    const original = new OutboxHandler(f.db).getById("deliver-now")!;
    f.report("UserPromptSubmit", 1);
    const response = await post(f, { waitForIdleMs: 60000 });
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "mid_work" });
    expect(new OutboxHandler(f.db).getById("deliver-now")).toMatchObject({ deliveryState: "retained", guardBinding: original.guardBinding, tags: original.tags });
    f.report("Stop", 2); expect(await reoffer(f)).toBe("done");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it.each([false, true])("refuses a saved-binding change before a held retry (activity: %s)", async activity => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    const expectedActivity = activity ? f.report("StopFailure", 1, "server_error") : undefined;
    f.setComposer("draft"); await post(f, { deliverNowOrNotAtAll: false, ...(activity ? { expectedActivity } : {}) }); f.setComposer("");
    const original = new OutboxHandler(f.db).getById("deliver-now")!;
    f.db.prepare("UPDATE outbox_entries SET guard_binding=? WHERE outbox_id='deliver-now'").run(JSON.stringify({ ...original.guardBinding, pane: "%2" }));
    original.guardBinding!.pane = "%2";
    const response = await post(f, activity ? { expectedActivity } : {});
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "guard_target_changed" });
    expect(new OutboxHandler(f.db).getById("deliver-now")).toMatchObject({ deliveryState: "retained", guardBinding: original.guardBinding, tags: original.tags });
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it.each(["failure", "zero rows"] as const)("keeps the receipt ID when unwritten cleanup has %s", async mode => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "hold" }, "test", "hold input");
    f.db.exec(`CREATE TRIGGER prevent_cleanup BEFORE DELETE ON outbox_entries BEGIN SELECT RAISE(${mode === "failure" ? "ABORT, 'cleanup failed'" : "IGNORE"}); END`);
    const response = await post(f);
    const result = await response.json();
    expect(result).toMatchObject({ ok: false, sent: false, reason: "typing_guard_enabled", outboxIds: ["deliver-now"] });
    if (mode === "failure") expect(result.warning).toContain("could not be removed");
    expect(new OutboxHandler(f.db).getById("deliver-now")).not.toBeNull();
  });

  it("labels a post-paste binding change as written", async () => {
    const f = fixture("claude-code", true);
    const sendText = f.tmux.sendText.bind(f.tmux);
    vi.spyOn(f.tmux, "sendText").mockImplementation(async (...args) => {
      const result = await sendText(...args);
      f.registry.updateBinding(f.node.id, { tmuxSession: f.expected.sessionName, tmuxPane: "%2" });
      return result;
    });
    const response = await f.transport.send(f.expected.sessionName, "for original A", { deliverNowOrNotAtAll: true });
    expect(response).toMatchObject({ ok: false, sent: true, inputPhase: "written", reason: "target_runtime_conflict" });
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(0);
  });

  it("reports a load-buffer setup failure as not reached", async () => {
    const f = fixture("claude-code", true);
    const adapter = f.tmux as unknown as { run(argv: string[], legacy?: string, scope?: string): Promise<string> };
    const run = adapter.run.bind(adapter);
    vi.spyOn(adapter, "run").mockImplementation(async (argv, legacy, scope) => {
      if (argv[1] === "load-buffer") throw new Error("load failed");
      return run(argv, legacy, scope);
    });
    const response = await post(f);
    expect(await response.json()).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "send_failed" });
    expect(new OutboxHandler(f.db).getById("deliver-now")).toBeNull();
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it("keeps a held native-write failure uncertain after dispatch and clears leftovers", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("draft"); await post(f, { deliverNowOrNotAtAll: false }); f.setComposer("");
    const outbox = new OutboxHandler(f.db), original = outbox.getById("deliver-now")!;
    const own = (f.transport as unknown as { ownLeftovers: Map<string, unknown> }).ownLeftovers;
    const guard = (f.guard as unknown as { leftovers: Map<string, unknown> }).leftovers;
    own.set(f.node.id, { text: "old" }); guard.set(f.node.id, { text: "old" });
    const adapter = f.tmux as unknown as { deliverNativeText: (...args: any[]) => Promise<unknown> };
    vi.spyOn(adapter, "deliverNativeText").mockImplementationOnce(async (_target, _path, _bracketed, _beforeWrite, onDispatch) => {
      if (typeof onDispatch === "function") onDispatch();
      throw new Error("native write failed after dispatch");
    });
    const response = await post(f);
    expect(await response.json()).toMatchObject({ ok: false, inputPhase: "attempted", error: expect.stringContaining("paste outcome") });
    expect(outbox.getById("deliver-now")).toMatchObject({ deliveryState: "indeterminate", guardBinding: original.guardBinding, tags: original.tags });
    expect(outbox.expectedIdentity("deliver-now")).toEqual(f.expected);
    expect(own.has(f.node.id)).toBe(false); expect(guard.has(f.node.id)).toBe(false);
    await reoffer(f);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("indeterminate");
    expect(pastes(f)).toHaveLength(0); expect(enters(f)).toHaveLength(0);
  });

  it("settles an opted-in held retry with the guard off so turning it on never retypes the message", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("person's draft");
    expect(await (await post(f, { deliverNowOrNotAtAll: false })).json()).toMatchObject({ outcome: "retained" });
    f.setComposer(""); await f.guard!.set(f.node.id, { mode: "off" }, "test", "release input");
    const beforeInput = vi.spyOn(f.guard!, "beforeInput");
    expect(f.guard!.needsInputCheck(f.expected.sessionName)).toBe(false);
    const response = await post(f);
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ok: true });
    expect(beforeInput).not.toHaveBeenCalled();
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("delivered");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
    await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input again");
    expect(await reoffer(f)).toBe("done");
    expect(pastes(f)).toHaveLength(1); expect(enters(f)).toHaveLength(1);
  });

  it("keeps an unknown opted-in retry uncertain and never retypes it on idle", async () => {
    const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
    f.setComposer("person's draft");
    const held = await post(f, { deliverNowOrNotAtAll: false });
    expect(held.status).toBe(200);
    expect(await held.json()).toMatchObject({ ok: true, sent: false, outcome: "retained" });
    const outbox = new OutboxHandler(f.db);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("retained");
    f.setComposer("");
    vi.spyOn(f.tmux, "sendText").mockResolvedValueOnce({ ok: false, code: "unknown", message: "paste reply lost" });
    const response = await post(f);
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, inputPhase: "attempted" });
    expect(body.sent).not.toBe(false);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("indeterminate");
    const pasteCount = pastes(f).length, enterCount = enters(f).length;
    expect(enterCount).toBe(0);
    await reoffer(f);
    expect(pastes(f)).toHaveLength(pasteCount); expect(enters(f)).toHaveLength(enterCount);
    expect(outbox.getById("deliver-now")?.deliveryState).toBe("indeterminate");
  });
});


it.each([undefined, true])("rejects a conditional runtime-switch send without retaining input and requires expectation on retry (deliver now: %s)", async deliverNowOrNotAtAll => {
  const f = fixture();
  f.db.prepare(`INSERT INTO seat_runtime_switches (id,node_id,canonical_session,staging_session,predecessor_pane,successor_pane,
    predecessor_generation,successor_generation,from_runtime,to_runtime,phase,reason,plan_json,deadline_at)
    VALUES ('switch-original',?,?,'staging-original','%1','%2',?,'next-generation','claude-code','codex','preparing','test','{}','2099-01-01T00:00:00Z')`)
    .run(f.node.id, f.expected.sessionName, f.registry.currentOccupantTenure(f.node.id)!.generationUuid);
  const post = (path: string, expectedIdentity?: unknown) => f.app.request(path, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session: f.expected.sessionName, text: "for original A", deliveryId: "switch-held", expectedIdentity, deliverNowOrNotAtAll }) });
  const held = await post("/api/transport/send-expected", f.expected), body = await held.json();
  expect(held.status).toBe(409); expect(body).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "expected_identity_unavailable" });
  expect(body.outcome).not.toBe("retained");
  expect(f.db.prepare("SELECT * FROM outbox_entries WHERE outbox_id='switch-held'").get()).toBeUndefined();
  const ordinary = await post("/api/transport/send"); expect(await ordinary.json()).toMatchObject({ outcome: "retained", reason: "runtime_switch_in_progress" });
  f.db.prepare("UPDATE seat_runtime_switches SET phase='finished',committed_at=? WHERE id='switch-original'").run(new Date().toISOString()); f.replace();
  const retry = await post("/api/transport/send-expected", f.expected);
  expect(retry.status).toBe(409); expect(await retry.json()).toMatchObject({ reason: "expected_identity_mismatch", sent: false });
  expect((await post("/api/transport/send-expected")).status).toBe(400);
  expect(f.commands.some(command => command.includes("paste-buffer"))).toBe(false);
});

it("a conflicting ID request cannot fail the first pending draft-aware input", async () => {
  const f = fixture("claude-code", true); await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect input");
  expect(f.transport.guardedDelivery).toBeDefined();
  let entered!: () => void, release!: () => void;
  const atResolver = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(f.tmux.getPanePid).mockImplementationOnce(async () => { entered(); await gate; return 10; });
  const first = f.transport.send(f.expected.sessionName, "first input", { expectedIdentity: f.expected, deliveryId: "concurrent-original" } as never);
  await atResolver;
  let conflict, pending;
  try {
    conflict = await f.transport.send(f.expected.sessionName, "different input", { expectedIdentity: f.expected, deliveryId: "concurrent-original" } as never);
    pending = f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id='concurrent-original'").get();
  } finally { release(); }
  const firstResult = await first;
  // The first input is claimed while it's in flight (sending), as an activity-bound input is; the conflicting request leaves it so.
  expect(conflict?.reason).toBe("delivery_identity_conflict"); expect(pending).toEqual({ delivery_state: "sending" });
  expect(firstResult).toMatchObject({ ok: true, checkedIdentity: f.expected });
  // Its ID is claimed, so it does deduplicate: no warning says otherwise.
  expect(firstResult.warning ?? "").not.toMatch(/do not deduplicate/);
  expect(f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id='concurrent-original'").get()).toEqual({ delivery_state: "delivered" });
});

it("conditional Claude polling stops reading at the first native identity in a large record", async () => {
  const f = fixture();
  const record = JSON.stringify({ type: "user", sessionId: A, message: { content: "original" } }) + "\n" + " ".repeat(2 * 1024 * 1024);
  writeFileSync(f.records.get(A)!, record);
  const url = f.readUrl().replace("sinceBytes=0", `sinceBytes=${Buffer.byteLength(record)}`);
  const reads = recordReads(f.records.get(A)!);
  expect((await f.app.request(url)).status).toBe(200);
  reads.reset();
  expect((await f.app.request(url)).status).toBe(200);
  expect(reads.calls).toBeGreaterThan(0);
  expect(reads.bytes).toBeLessThanOrEqual(128 * 1024);
});

it("conditional read honours untilBytes after its identity check, and names the served end", async () => {
  const f = fixture();
  const first = JSON.stringify({ type: "user", sessionId: A, message: { content: "original" } }) + "\n";
  const second = JSON.stringify({ type: "assistant", sessionId: A, message: { content: "answer" } }) + "\n";
  writeFileSync(f.records.get(A)!, first + second + "{}\n");
  const bounded = await f.app.request(`${f.readUrl()}&untilBytes=${Buffer.byteLength(first + second)}`);
  expect(bounded.status).toBe(200);
  expect(await bounded.json()).toMatchObject({ identityContract: 1, checkedIdentity: f.expected, suffix: first + second, truncated: false,
    untilBytes: Buffer.byteLength(first + second) });
  const plain = await (await f.app.request(f.readUrl())).json() as Record<string, unknown>;
  expect(plain).toMatchObject({ suffix: first + second + "{}\n", truncated: false });
  expect(plain).not.toHaveProperty("untilBytes");
  const refused = await f.app.request(`${f.readUrl()}&untilBytes=0`);
  expect(refused.status).toBe(400); expect(await refused.json()).toMatchObject({ error: "invalid_until_bytes" });
});

it("conditional read maps a filesystem errno to documented unavailable", async () => {
  const f = fixture(), reads = recordReads(f.records.get(A)!, true);
  const response = await f.app.request(f.readUrl());
  expect(reads.calls).toBeGreaterThan(0);
  expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: "expected_identity_unavailable" });
});

it("expected input preserves caller cancellation before typing", async () => {
  const f = fixture("claude-code", true), controller = new AbortController(); controller.abort();
  const result = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, signal: controller.signal } as never);
  expect(result).toMatchObject({ ok: false, sent: false, reason: "caller_cancelled" });
  expect(f.commands.some(command => command.includes("paste-buffer") || command.includes("send-keys"))).toBe(false);
});

it("expected input keeps typing protection ahead of input", async () => {
  const f = fixture("claude-code", true); await f.guard!.set(f.node.id, true, "test", "hold input");
  expect(f.transport.guardedDelivery).toBeDefined();
  const result = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
  expect(result).toMatchObject({ ok: true, sent: false, outcome: "retained" });
  expect(f.commands.some(command => command.includes("paste-buffer") || command.includes("send-keys"))).toBe(false);
});

it("expected input does not answer a native selection prompt", async () => {
  const f = fixture("codex", true);
  vi.mocked(f.tmux.capturePaneContent).mockResolvedValue("Codex update available.\n\n› 1. Update now\n  2. Skip this version\n\n  gpt-5.5 high · Context [████ ] · ~/project");
  const result = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, waitForIdleMs: 100 } as never);
  expect(result).toMatchObject({ ok: false, sent: false, reason: "target_needs_input" });
  expect(f.commands.some(command => command.includes("paste-buffer") || command.includes("send-keys"))).toBe(false);
});

it.each([["claude-code", false], ["codex", false], ["claude-code", true], ["codex", true]] as const)("conditional native %s send rechecks identity and caller after lease wait (abort=%s)", async (runtime, abort) => {
  const f = fixture(runtime, true);
  const { ActivityGrantStore } = await import("../src/domain/activity-grants.js");
  const { RunnerChannel } = await import("../src/domain/runner-channel.js");
  const { OutboxHandler } = await import("../src/domain/outbox-handler.js");
  const grants = new ActivityGrantStore(f.db);
  const grant = grants.issue({ nodeId: f.node.id, generation: f.registry.currentOccupantTenure(f.node.id)!.generationUuid, issuedBy: "launch",
    run: { runId: "original-run", binding: { runtime, runner: 1, pane: "%1", panePid: 10 } } });
  expect(grants.activate(grant.grantId)).toBe(true);
  const outbox = new OutboxHandler(f.db), channel = new RunnerChannel(grants, outbox);
  channel.post(grant.token, { type: "hello", version: 1, runId: "original-run", retained: true, capabilities: { input: true, wake: true, cancel: false } });
  cleanup.push(channel.connect(grant.token));
  new RigRepository(f.db).setNodeInputRoute(f.node.id, "native");
  const transport = new SessionTransport({ db: f.db, rigRepo: new RigRepository(f.db), sessionRegistry: f.registry,
    tmuxAdapter: f.tmux, contextUsageStore: f.store, runnerChannel: channel } as never);
  let release!: () => void, queued!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const atLease = new Promise<void>(resolve => { queued = resolve; });
  const operation = f.guard!.operation.bind(f.guard!);
  const held = operation(f.expected.sessionName, async () => { await gate; });
  vi.spyOn(f.guard!, "operation").mockImplementation((name, fn, retained) => {
    queued(); return operation(name, fn, retained);
  });
  const caller = new AbortController();
  const pending = transport.send(f.expected.sessionName, "for original A", { expectedIdentity: f.expected, deliveryId: "native-original", signal: caller.signal } as never);
  await atLease;
  if (abort) vi.mocked(f.tmux.getPanePid).mockImplementation(async () => { caller.abort(); return 10; });
  else f.replace();
  release(); await held;
  const result = await pending;
  expect(result).toMatchObject({ ok: false, sent: false, reason: abort ? "caller_cancelled" : "expected_identity_mismatch" });
  expect(outbox.runnerReceipt("native-original")).toBeNull();
  expect(f.commands.some(command => command.includes("paste-buffer") || command.includes("send-keys"))).toBe(false);
});

it.each<[string, "claude-code" | "codex", boolean, "root" | "native", string]>([
  ["dual-PID Claude pane root", "claude-code", false, "root", "pane root"],
  ["dual-PID Claude native process", "claude-code", false, "native", "native Claude process"],
  ["legacy Claude pane root with recorded start", "claude-code", true, "root", "pane root"],
  ["dual-PID Codex pane root", "codex", false, "root", "pane root"],
  ["dual-PID Codex native process", "codex", false, "native", "native Codex process"],
  ["legacy Codex pane root with recorded start", "codex", true, "root", "pane root"],
])("refuses %s when its verified PID carries a different start time than recorded", async (_case, runtime, legacy, target, label) => {
  const f = fixture(runtime);
  if (legacy) {
    f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=10, observed_pane_pid=NULL, observed_pid_started_at=?, observed_pane_pid_started_at=NULL WHERE node_id=?")
      .run(f.before, f.node.id);
  }
  const later = lstart(new Date(Date.parse(f.observedAt) + 5_000));
  vi.mocked(ProcessCensus.prototype.list).mockResolvedValue([
    { pid: 10, ppid: 1, command: "zsh", startedAt: target === "root" ? later : f.before },
    { pid: 20, ppid: 10, command: runtime === "codex" ? `codex resume ${A}` : `claude --session-id ${A}`, startedAt: target === "native" ? later : f.before },
  ]);
  await expect(resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store)).rejects.toMatchObject({
    code: "expected_identity_unavailable",
    message: expect.stringContaining(`its ${label} start time changed since verification`),
  });
  const response = await f.app.request(f.readUrl());
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: "expected_identity_unavailable" });
  const send = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
  expect(send).toMatchObject({ ok: false, sent: false, reason: "expected_identity_unavailable" });
  expect(f.commands.some(command => command.includes("paste-buffer") || command.includes("send-keys"))).toBe(false);
});

it.each<[string, "claude-code" | "codex", "same-second" | "unknown-start" | "stamp-before-sample", boolean]>([
  ["Claude same-second start (recorded)", "claude-code", "same-second", false],
  ["Claude same-second start (legacy without recorded start)", "claude-code", "same-second", true],
  ["Codex same-second start (recorded)", "codex", "same-second", false],
  ["Codex same-second start (legacy without recorded start)", "codex", "same-second", true],
  ["Claude unknown root and native start", "claude-code", "unknown-start", false],
  ["Claude legacy unknown root and native start", "claude-code", "unknown-start", true],
  ["Codex unknown pane root start", "codex", "unknown-start", false],
  ["Claude stamp-before-sample verdict", "claude-code", "stamp-before-sample", false],
  ["Claude legacy stamp-before-sample verdict", "claude-code", "stamp-before-sample", true],
  ["Codex stamp-before-sample verdict", "codex", "stamp-before-sample", false],
  ["Codex legacy stamp-before-sample verdict", "codex", "stamp-before-sample", true],
])("does not refuse %s without positive evidence of a changed process, including on typed send", async (_case, runtime, kind, legacy) => {
  const f = fixture(runtime);
  const nowMs = Date.now();
  const sameSecond = lstart(new Date(nowMs));
  const afterStamp = lstart(new Date(nowMs + 2_000));
  const nativeCmd = runtime === "codex" ? `codex resume ${A}` : `claude --session-id ${A}`;
  const liveRootStart = kind === "unknown-start" ? undefined : kind === "same-second" ? sameSecond : afterStamp;
  const liveNativeStart = kind === "unknown-start"
    ? (runtime === "codex" ? f.before : undefined)
    : kind === "same-second" ? sameSecond : afterStamp;
  const verdictObservedAt = kind === "stamp-before-sample" ? new Date(nowMs).toISOString() : new Date(nowMs).toISOString();
  if (legacy) {
    f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=10, observed_pane_pid=NULL, observed_pid_started_at=NULL, observed_pane_pid_started_at=NULL, observed_at=? WHERE node_id=?")
      .run(verdictObservedAt, f.node.id);
  } else {
    f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid_started_at=?, observed_pane_pid_started_at=?, observed_at=? WHERE node_id=?")
      .run(liveNativeStart ?? f.before, liveRootStart ?? f.before, verdictObservedAt, f.node.id);
  }
  vi.mocked(ProcessCensus.prototype.list).mockResolvedValue([
    { pid: 10, ppid: 1, command: "zsh", ...(liveRootStart ? { startedAt: liveRootStart } : {}) },
    { pid: 15, ppid: 10, command: "sh wrapper.sh", ...(kind === "same-second" ? { startedAt: sameSecond } : {}) },
    { pid: 20, ppid: 15, command: nativeCmd, ...(liveNativeStart ? { startedAt: liveNativeStart } : {}) },
  ]);
  const resolved = await resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store);
  expect(resolved.identity).toEqual(f.expected);
  const send = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
  expect(send.ok, JSON.stringify(send)).toBe(true);
  expect(f.commands.filter(command => command.includes("paste-buffer"))).toHaveLength(1);
  expect(f.commands.filter(command => command.includes("send-keys") && command.includes("Enter"))).toHaveLength(1);
});

it("retains exact pane and native start times from rebindAndVerifyPaneIdentity and refuses only when live start disagrees", async () => {
  const f = fixture("claude-code");
  const stampBeforeSample = new Date(Date.now() + 1_000);
  const processStart = lstart(new Date(Date.now() + 3_000));
  const reusedStart = lstart(new Date(Date.now() + 10_000));
  const nativeRows = [
    { pid: 10, ppid: 1, pgid: 10, tpgid: 20, executableName: "zsh", command: "zsh", startedAt: processStart },
    { pid: 20, ppid: 10, pgid: 20, tpgid: 20, executableName: "claude", command: `claude --session-id ${A}`, startedAt: processStart },
  ];
  vi.mocked(f.tmux.getPaneCommand).mockResolvedValue("zsh");
  const rebound = await rebindAndVerifyPaneIdentity({
    db: f.db, sessionRegistry: f.registry, tmux: f.tmux, nodeId: f.node.id, sessionName: f.expected.sessionName,
    runtime: "claude-code", expectedResumeToken: A, now: () => stampBeforeSample,
    listProcesses: async () => nativeRows,
  });
  expect(rebound).toMatchObject({ ok: true, pane: "%1", pid: 10 });
  expect(new SeatIdentityStore(f.db).getForNode(f.node.id)).toMatchObject({
    verdict: "verified",
    evidence: { observedPanePid: 10, observedPid: 20, observedPanePidStartedAt: processStart, observedPidStartedAt: processStart },
  });

  vi.mocked(ProcessCensus.prototype.list).mockResolvedValue(nativeRows);
  expect((await resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store)).identity).toEqual(f.expected);

  vi.mocked(ProcessCensus.prototype.list).mockResolvedValue([
    nativeRows[0]!,
    { ...nativeRows[1]!, startedAt: reusedStart },
  ]);
  await expect(resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store)).rejects.toMatchObject({
    code: "expected_identity_unavailable",
    message: expect.stringContaining("native Claude process start time changed since verification"),
  });
});

it.each<[string, "dual" | "legacy" | "shell-root", "new-pid" | "reused-pid"]>([
  ["dual-PID replaced by new PID", "dual", "new-pid"],
  ["dual-PID reused under same PID", "dual", "reused-pid"],
  ["legacy verdict replaced by new PID", "legacy", "new-pid"],
  ["legacy verdict reused under same PID", "legacy", "reused-pid"],
  ["shell-root dual-PID replaced by new PID", "shell-root", "new-pid"],
])("refuses a Claude process replaced after its opening census (%s)", async (_case, verdictKind, mode) => {
  const f = fixture("claude-code");
  if (verdictKind === "legacy") f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=10, observed_pane_pid=NULL WHERE node_id=?").run(f.node.id);
  if (verdictKind === "shell-root") f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=10, observed_pane_pid=10 WHERE node_id=?").run(f.node.id);
  const later = lstart(new Date(Date.parse(f.observedAt) + 5_000));
  const opening = [
    { pid: 10, ppid: 1, command: "zsh", startedAt: f.before },
    { pid: 20, ppid: 10, command: `claude --session-id ${A}`, startedAt: f.before },
  ];
  const closing = [
    { pid: 10, ppid: 1, command: "zsh", startedAt: f.before },
    { pid: mode === "new-pid" ? 21 : 20, ppid: 10, command: `claude --session-id ${A}`, startedAt: later },
  ];
  const listSpy = vi.mocked(ProcessCensus.prototype.list).mockImplementation(async (opts) => opts?.fresh ? closing : opening);
  await expect(resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store)).rejects.toMatchObject({
    code: "expected_identity_mismatch",
    message: expect.stringContaining("changed during native resolution"),
  });
  expect(listSpy).toHaveBeenCalledWith({ fresh: true });
  const send = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
  expect(send).toMatchObject({ ok: false, sent: false, reason: "expected_identity_mismatch" });
  expect(f.commands.some(command => command.includes("paste-buffer") || command.includes("send-keys"))).toBe(false);
});

it.each<[string, "claude-code" | "codex", boolean]>([
  ["dual-PID Claude", "claude-code", false],
  ["legacy Claude", "claude-code", true],
  ["dual-PID Codex", "codex", false],
  ["legacy Codex", "codex", true],
])("refuses %s when the pane root is replaced under a reused PID during lookup", async (_case, runtime, legacy) => {
  const f = fixture(runtime);
  if (legacy) f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=10, observed_pane_pid=NULL WHERE node_id=?").run(f.node.id);
  const later = lstart(new Date(Date.parse(f.observedAt) + 5_000));
  const nativeCmd = runtime === "codex" ? `codex resume ${A}` : `claude --session-id ${A}`;
  let replaced = false;
  vi.mocked(ProcessCensus.prototype.list).mockImplementation(async () => [
    { pid: 10, ppid: 1, command: "zsh", startedAt: replaced ? later : f.before },
    { pid: 20, ppid: 10, command: nativeCmd, startedAt: f.before },
  ]);
  if (runtime === "claude-code") {
    const readSidecar = vi.mocked(f.store.readSidecar).getMockImplementation()!;
    vi.mocked(f.store.readSidecar).mockImplementation((name) => { replaced = true; return readSidecar(name); });
  } else {
    vi.mocked(CodexThreadIdResolver.prototype.resolveWithHome).mockImplementation(async () => {
      replaced = true;
      return { thread: A, codexHome: f.root };
    });
  }
  await expect(resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store)).rejects.toMatchObject({
    code: "expected_identity_mismatch",
    message: expect.stringContaining("changed during native resolution"),
  });
});

it.each(["claude-code", "codex"] as const)("refuses %s when an intermediate launcher between pane root and native process is replaced during lookup", async runtime => {
  const f = fixture(runtime);
  const later = lstart(new Date(Date.parse(f.observedAt) + 5_000));
  const nativeCmd = runtime === "codex" ? `codex resume ${A}` : `claude --session-id ${A}`;
  const opening = [
    { pid: 10, ppid: 1, command: "zsh", startedAt: f.before },
    { pid: 15, ppid: 10, command: "sh wrapper.sh", startedAt: f.before },
    { pid: 20, ppid: 15, command: nativeCmd, startedAt: f.before },
  ];
  const closing = [
    { pid: 10, ppid: 1, command: "zsh", startedAt: f.before },
    { pid: 15, ppid: 10, command: "sh wrapper.sh", startedAt: later },
    { pid: 20, ppid: 15, command: nativeCmd, startedAt: f.before },
  ];
  vi.mocked(ProcessCensus.prototype.list).mockImplementation(async (opts) => opts?.fresh ? closing : opening);
  await expect(resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store)).rejects.toMatchObject({
    code: "expected_identity_mismatch",
    message: expect.stringContaining("changed during native resolution"),
  });
});

it.each<[string, "claude-code" | "codex", boolean]>([
  ["dual-PID Claude", "claude-code", false],
  ["legacy Claude", "claude-code", true],
  ["dual-PID Codex", "codex", false],
  ["legacy Codex", "codex", true],
])("ignores a transient shell/tool child under %s during lookup", async (_case, runtime, legacy) => {
  const f = fixture(runtime);
  if (legacy) f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=10, observed_pane_pid=NULL WHERE node_id=?").run(f.node.id);
  const later = lstart(new Date(Date.parse(f.observedAt) + 5_000));
  const nativeCmd = runtime === "codex" ? `codex resume ${A}` : `claude --session-id ${A}`;
  const base = [
    { pid: 10, ppid: 1, command: "zsh", startedAt: f.before },
    { pid: 20, ppid: 10, command: nativeCmd, startedAt: f.before },
  ];
  const tools = [
    { pid: 30, ppid: 20, command: "sh -c echo claude codex", startedAt: later },
    { pid: 31, ppid: 20, command: "git grep codex", startedAt: later },
    ...(runtime === "claude-code" && !legacy ? [{ pid: 32, ppid: 20, command: "claude -p summarize", startedAt: later }] : []),
  ];
  vi.mocked(ProcessCensus.prototype.list).mockImplementation(async (opts) => opts?.fresh ? [...base, ...tools] : base);
  const resolved = await resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store);
  expect(resolved.identity).toEqual(f.expected);
});

it.each(["mutated", "spawned"] as const)("refuses dual-PID Claude when a second contributing Claude descendant is %s during sidecar read", async mode => {
  const f = fixture("claude-code");
  let changed = false;
  const readSidecar = vi.mocked(f.store.readSidecar).getMockImplementation()!;
  vi.mocked(f.store.readSidecar).mockImplementation((name) => { changed = true; return readSidecar(name); });
  vi.mocked(ProcessCensus.prototype.list).mockImplementation(async () => {
    const base = [
      { pid: 10, ppid: 1, command: "zsh", startedAt: f.before },
      { pid: 20, ppid: 10, command: `claude --session-id ${A}`, startedAt: f.before },
    ];
    if (mode === "mutated") {
      return [...base, { pid: 21, ppid: 10, command: `claude --session-id ${changed ? B : A}`, startedAt: f.before }];
    }
    return changed ? [...base, { pid: 21, ppid: 10, command: `claude --session-id ${B}`, startedAt: f.before }] : base;
  });
  await expect(resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store)).rejects.toMatchObject({
    code: "expected_identity_mismatch",
    message: expect.stringContaining("changed during native resolution"),
  });
});

it("keeps a legacy verdict stable when closing census returns matching descendants in another order", async () => {
  const f = fixture("claude-code");
  f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=10, observed_pane_pid=NULL WHERE node_id=?").run(f.node.id);
  const root = { pid: 10, ppid: 1, command: "zsh", startedAt: f.before };
  const first = { pid: 20, ppid: 10, command: `claude --session-id ${A}`, startedAt: f.before };
  const second = { pid: 21, ppid: 10, command: `claude --session-id ${A}`, startedAt: f.before };
  vi.mocked(ProcessCensus.prototype.list).mockImplementation(async (opts) => opts?.fresh
    ? [root, second, first]
    : [root, first, second]);
  const resolved = await resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store);
  expect(resolved.identity).toEqual(f.expected);
});

it("closing fresh read does not reuse an earlier in-flight readProcessTable() snapshot", async () => {
  const f = fixture("claude-code");
  vi.mocked(ProcessCensus.prototype.list).mockRestore();
  const later = lstart(new Date(Date.parse(f.observedAt) + 5_000));
  serveFakeProc([
    { pid: 10, ppid: 1, pgid: 10, tpgid: 20, name: "zsh", startedAt: f.before, command: "zsh" },
    { pid: 20, ppid: 10, pgid: 20, tpgid: 20, name: "claude", startedAt: f.before, command: `claude --session-id ${A}` },
  ]);
  let inFlight: ReturnType<typeof readProcessTable> | undefined;
  const readSidecar = vi.mocked(f.store.readSidecar).getMockImplementation()!;
  vi.mocked(f.store.readSidecar).mockImplementation((name) => {
    inFlight = readProcessTable();
    serveFakeProc([
      { pid: 10, ppid: 1, pgid: 10, tpgid: 21, name: "zsh", startedAt: f.before, command: "zsh" },
      { pid: 21, ppid: 10, pgid: 21, tpgid: 21, name: "claude", startedAt: later, command: `claude --session-id ${A}` },
    ]);
    return readSidecar(name);
  });
  await expect(resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store)).rejects.toMatchObject({
    code: "expected_identity_mismatch",
    message: expect.stringContaining("changed during native resolution"),
  });
  expect((await inFlight!).map((row) => row.pid)).toEqual([10, 20]);
});

it("tracks a preloaded node Codex launcher in both thread selection and closing chain validation while ignoring grep codex", async () => {
  const f = fixture("codex");
  f.db.prepare("UPDATE seat_identity_verdicts SET observed_pid=10, observed_pane_pid=NULL WHERE node_id=?").run(f.node.id);
  const later = lstart(new Date(Date.parse(f.observedAt) + 5_000));
  const preloaded = `node --require preload.js /path/to/codex resume ${A}`;
  const base = [
    { pid: 10, ppid: 1, command: "zsh", startedAt: f.before },
    { pid: 20, ppid: 10, command: preloaded, startedAt: f.before },
  ];
  vi.mocked(ProcessCensus.prototype.list).mockImplementation(async (opts) => opts?.fresh
    ? [...base, { pid: 30, ppid: 20, command: "grep codex src/app.ts", startedAt: later }]
    : base);
  const resolved = await resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store);
  expect(resolved.identity).toEqual(f.expected);

  let replaced = false;
  const readPath = vi.mocked(f.store.readCodexTranscriptPath).getMockImplementation()!;
  vi.mocked(f.store.readCodexTranscriptPath).mockImplementation((...args) => {
    replaced = true;
    return readPath(...args);
  });
  vi.mocked(ProcessCensus.prototype.list).mockImplementation(async () => [
    { pid: 10, ppid: 1, command: "zsh", startedAt: f.before },
    { pid: replaced ? 21 : 20, ppid: 10, command: preloaded, startedAt: replaced ? later : f.before },
  ]);
  await expect(resolveExpectedConversation(f.expected, f.registry, f.tmux, f.store)).rejects.toMatchObject({
    code: "expected_identity_mismatch",
    message: expect.stringContaining("changed during native resolution"),
  });
});


/** The claim refusal's words: this request typed nothing; the earlier send may be typed or still in progress; check its result,
 *  the conversation and the input line; and no new-ID resend just because the message isn't in the conversation yet. */
function expectClaimRefusalWords(text: string | undefined) {
  expect(text).toMatch(/^This request typed nothing\./);
  expect(text).toMatch(/may already have been typed, or may still be in progress/);
  expect(text).toMatch(/the seat's conversation and its input line/);
  expect(text).toMatch(/a new ID is a separate, second input, not a retry/);
  expect(text).not.toMatch(/only if the message isn't there/);
}

// A delivery id names one input: once it may have been written, the same id is answered and never typed again, as an
// activity-bound wake's already is. A send without a caller's delivery id is unchanged.
describe("a checked send under one delivery id", () => {
  const pastes = (f: ReturnType<typeof fixture>) => f.commands.filter(command => command.includes("paste-buffer")).length;
  const state = (f: ReturnType<typeof fixture>, id: string) =>
    (f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id=?").get(id) as { delivery_state: string } | undefined)?.delivery_state;

  for (const guarded of [false, true]) {
    it(`a repeat after it was delivered is answered, not typed again${guarded ? " (delivery guard on)" : ""}`, async () => {
      const f = fixture("claude-code", guarded);
      const first = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "once" } as never);
      expect(first.ok, JSON.stringify(first)).toBe(true);
      const repeat = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "once" } as never);
      expect(repeat).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_already_attempted", outboxIds: ["once"] });
      expect(pastes(f)).toBe(1);
      expect(state(f, "once")).toBe("delivered");
    });
  }

  it("a repeat after an unknown result is answered, not typed again", async () => {
    const f = fixture();
    vi.spyOn(f.tmux, "sendKeys").mockRejectedValueOnce(new Error("submit reply lost"));
    const first = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "unknown-once" } as never);
    expect(first).toMatchObject({ ok: false, sent: true, inputPhase: "written" });
    expect(state(f, "unknown-once")).toBe("indeterminate");
    const repeat = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "unknown-once" } as never);
    expect(repeat).toMatchObject({ ok: false, sent: false, reason: "delivery_already_attempted" });
    // An unknown first input may sit unsubmitted in the input line: the words don't send the person to a new ID.
    expectClaimRefusalWords(repeat.error);
    expect(pastes(f)).toBe(1);
  });

  it("a retry after a failure before any input goes, once", async () => {
    const f = fixture();
    const saved = f.db.prepare("SELECT * FROM seat_identity_verdicts WHERE node_id=?").all(f.node.id) as Record<string, unknown>[];
    f.db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id=?").run(f.node.id);
    const first = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "retry-once" } as never);
    expect(first).toMatchObject({ ok: false, sent: false, reason: "expected_identity_unavailable" });
    expect(state(f, "retry-once")).toBe("failed");
    for (const row of saved) {
      const columns = Object.keys(row);
      f.db.prepare(`INSERT INTO seat_identity_verdicts (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...columns.map(c => row[c]));
    }
    const retry = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "retry-once" } as never);
    expect(retry.ok, JSON.stringify(retry)).toBe(true);
    expect(state(f, "retry-once")).toBe("delivered");
    const again = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "retry-once" } as never);
    expect(again.reason).toBe("delivery_already_attempted");
    expect(pastes(f)).toBe(1);
  });

  it("if the receipt can't be updated after nothing was typed, the ID stays refused, and the answer says to send again under a new ID", async () => {
    const f = fixture();
    f.db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id=?").run(f.node.id);
    vi.spyOn(OutboxHandler.prototype, "finalizeDelivery").mockImplementationOnce(() => { throw new Error("disk full"); });
    const first = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "stuck-once" } as never);
    expect(first).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached" });
    expect(first.warning).toMatch(/Nothing was typed.*new delivery ID/);
    expect(state(f, "stuck-once")).toBe("sending");
    const repeat = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "stuck-once" } as never);
    expect(repeat).toMatchObject({ ok: false, reason: "delivery_already_attempted" });
    expectClaimRefusalWords(repeat.error);
    expect(pastes(f)).toBe(0);
  });

  it("if the receipt can't be finalized after the input was sent, the answer says so and offers no new ID", async () => {
    const f = fixture();
    vi.spyOn(OutboxHandler.prototype, "finalizeDelivery").mockImplementationOnce(() => { throw new Error("disk full"); });
    const sent = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "sent-once" } as never);
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    expect(sent.warning).toMatch(/The input was sent, but its receipt could not be finalized/);
    expect(sent.warning).not.toMatch(/new delivery ID/);
    expect(pastes(f)).toBe(1);
  });

  it("the same input sent twice at once under one ID is typed once; the second is answered", async () => {
    const f = fixture();
    let entered!: () => void, release!: () => void;
    const atResolver = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.tmux.getPanePid).mockImplementationOnce(async () => { entered(); await gate; return 10; });
    const first = f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "twice-at-once" } as never);
    await atResolver;
    let second;
    try { second = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "twice-at-once" } as never); }
    finally { release(); }
    expect(second).toMatchObject({ ok: false, sent: false, reason: "delivery_already_attempted" });
    // Refused while the first is still in progress: a conversation read now can come before its write.
    expectClaimRefusalWords(second!.error);
    expect((await first).ok).toBe(true);
    expect(pastes(f)).toBe(1);
    expect(state(f, "twice-at-once")).toBe("delivered");
  });

  it("a held input repeated under its ID stays held, once, and isn't typed", async () => {
    const f = fixture(); const guard = new SeatDeliveryGuard(f.db, name => resolveGuardTarget(f.db, name));
    f.tmux.deliveryGuard = guard; await guard.set(f.node.id, true, "test", "hold input");
    for (let i = 0; i < 2; i++) {
      const held = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "held-twice" } as never);
      expect(held.outcome, JSON.stringify(held)).toBe("retained");
    }
    expect(pastes(f)).toBe(0);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM outbox_entries WHERE outbox_id = 'held-twice' AND delivery_state = 'retained'").get()).toEqual({ n: 1 });
  });

  it("checked sends without a caller's delivery id are each typed, as before", async () => {
    const f = fixture();
    for (let i = 0; i < 2; i++) {
      const result = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected } as never);
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
    expect(pastes(f)).toBe(2);
  });
});

/** The send log removes an aged message's text: its send time moves 91 days back, the first archive window is over, and the
 *  retention step runs. The receipt keeps the input's digest. */
function ageOutText(f: ReturnType<typeof fixture>, id: string) {
  const now = Date.now();
  f.db.prepare("UPDATE outbox_entries SET ts_dispatched=? WHERE outbox_id=?").run(new Date(now - 91 * 86_400_000).toISOString(), id);
  f.db.prepare("UPDATE schema_migrations SET applied_at=? WHERE name='239_outbox_text_scrubbed.sql'").run(new Date(now - 30 * 86_400_000).toISOString());
  expect(scrubAgedSendLogText(f.db, { nowIso: new Date(now).toISOString() }).scrubbedRows).toBe(1);
  const aged = f.db.prepare("SELECT body, text_scrubbed_at, guard_delivery FROM outbox_entries WHERE outbox_id=?").get(id) as { body: string; text_scrubbed_at: string | null; guard_delivery: string };
  expect(aged.body).toBe("");
  expect(aged.text_scrubbed_at).not.toBeNull();
  expect(JSON.parse(aged.guard_delivery).inputDigest ?? "").toMatch(/^[0-9a-f]{64}$/);
}
function withoutIdentityProof(f: ReturnType<typeof fixture>): () => void {
  const proof = f.db.prepare("SELECT * FROM seat_identity_verdicts WHERE node_id=?").all(f.node.id) as Record<string, unknown>[];
  f.db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id=?").run(f.node.id);
  return () => {
    for (const saved of proof) {
      const columns = Object.keys(saved);
      f.db.prepare(`INSERT INTO seat_identity_verdicts (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...columns.map(c => saved[c]));
    }
  };
}

// After the send log removes a checked send's text, its delivery id still names the same input, by the digest its receipt keeps:
// an identical retry of a failed send goes once and the record has its text again; different text is a conflict; nothing empty is typed.
describe("a checked send whose text the send log removed", () => {
  const pastes = (f: ReturnType<typeof fixture>) => f.commands.filter(command => command.includes("paste-buffer")).length;
  const record = (f: ReturnType<typeof fixture>, id: string) =>
    f.db.prepare("SELECT delivery_state, body, text_scrubbed_at FROM outbox_entries WHERE outbox_id=?").get(id) as { delivery_state: string; body: string; text_scrubbed_at: string | null };

  for (const runtime of ["claude-code", "codex"] as const) {
    it(`a retry of a failed send under its delivery id goes once, with its text back; different text is a conflict (${runtime})`, async () => {
      const f = fixture(runtime);
      const restoreProof = withoutIdentityProof(f);
      const first = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "aged-once" } as never);
      expect(first).toMatchObject({ ok: false, sent: false, reason: "expected_identity_unavailable" });
      expect(record(f, "aged-once").delivery_state).toBe("failed");
      ageOutText(f, "aged-once");
      restoreProof();
      const changed = await f.transport.send(f.expected.sessionName, "for B", { expectedIdentity: f.expected, deliveryId: "aged-once" } as never);
      expect(changed).toMatchObject({ ok: false, sent: false, reason: "delivery_identity_conflict" });
      expect(pastes(f)).toBe(0);
      expect(record(f, "aged-once")).toMatchObject({ delivery_state: "failed", body: "" });
      const retry = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "aged-once" } as never);
      expect(retry.ok, JSON.stringify(retry)).toBe(true);
      expect(pastes(f)).toBe(1);
      expect(record(f, "aged-once")).toEqual({ delivery_state: "delivered", body: "for A", text_scrubbed_at: null });
      // Delivered now, it's answered and not typed again. It keeps its first send time, so the next step removes its text again.
      expect((await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "aged-once" } as never)).reason)
        .toBe("delivery_already_attempted");
      expect(scrubAgedSendLogText(f.db, { nowIso: new Date().toISOString() }).scrubbedRows).toBe(1);
      expect(pastes(f)).toBe(1);
    });
  }

  it("an empty retry of a failed send whose text was removed conflicts and reaches no pane", async () => {
    const f = fixture("codex");
    const restoreProof = withoutIdentityProof(f);
    expect(await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "aged-empty" } as never))
      .toMatchObject({ ok: false, sent: false, reason: "expected_identity_unavailable" });
    expect(await f.transport.send(f.expected.sessionName, "", { expectedIdentity: f.expected, deliveryId: "aged-empty" } as never))
      .toMatchObject({ ok: false, sent: false, reason: "delivery_identity_conflict" });
    ageOutText(f, "aged-empty");
    restoreProof();
    expect(await f.transport.send(f.expected.sessionName, "", { expectedIdentity: f.expected, deliveryId: "aged-empty" } as never))
      .toMatchObject({ ok: false, sent: false, reason: "delivery_identity_conflict" });
    expect(pastes(f)).toBe(0);
    expect(f.commands.some(command => command.includes("send-keys") && command.includes("Enter"))).toBe(false);
    expect(record(f, "aged-empty")).toMatchObject({ delivery_state: "failed", body: "" });
  });

  it("a repeat of a delivered send is answered, and nothing, its empty text included, is typed again", async () => {
    const f = fixture();
    expect((await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "aged-delivered" } as never)).ok).toBe(true);
    ageOutText(f, "aged-delivered");
    const repeat = await f.transport.send(f.expected.sessionName, "for A", { expectedIdentity: f.expected, deliveryId: "aged-delivered" } as never);
    expect(repeat).toMatchObject({ ok: false, sent: false, reason: "delivery_already_attempted" });
    expect(pastes(f)).toBe(1);
    expect(record(f, "aged-delivered")).toMatchObject({ delivery_state: "delivered", body: "" });
  });
});

// Two daemons: this machine's transport route relays a person's checked send to another machine's real transport route,
// conditional send and outbox (the fixture), through the fetch boundary. One process holds both, so the machine id each one
// reads is switched while the other machine answers.
describe("a checked send relayed from another machine", () => {
  afterEach(() => { vi.useRealTimers(); setSelfHostId(null); });
  /** Date only, pinned to the next minute's fifth second: just ahead of the database's own clock (a seat's identity proof must not
   *  predate its occupant's boot), and far from the minute's end, so one test's sends share a minute. */
  const pinMinute = () => {
    const t = new Date(Math.ceil((Date.now() + 1) / 60_000) * 60_000 + 5_000);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(t); return t;
  };
  function relayTo(f: ReturnType<typeof fixture>, opts: { dropAnswer?: () => boolean; target?: Hono } = {}) {
    setSelfHostId("host-self");
    const paths: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const target = new URL(String(url));
      paths.push(target.pathname);
      setSelfHostId("box2");
      let res: Response;
      try { res = await (opts.target ?? f.app).request(target.pathname + target.search, init); } finally { setSelfHostId("host-self"); }
      if (opts.dropAnswer?.()) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }) });
      return res;
    }) as unknown as typeof fetch;
    const relay = new Hono();
    relay.use("*", async (c, next) => {
      c.set("sessionTransport" as never, { resolveSessions: () => { throw new Error("a remote seat is not resolved here"); } } as never);
      c.set("hostRegistryLoader" as never, (() => ({ ok: true, registry: { hosts: [{ id: "box2", transport: "http", url: "http://box2.test:7433" }], pullReceivers: [] } })) as never);
      c.set("remoteFetchImpl" as never, fetchImpl as never);
      await next();
    });
    relay.route("/api/transport", transportRoutes());
    const send = async (deliveryId: string, text = "Which audience?") => {
      const res = await relay.request("/api/transport/send", { method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "sender-a@team" },
        body: JSON.stringify({ session: f.expected.sessionName, text, host: "box2", deliveryId, expectedIdentity: f.expected }) });
      return { status: res.status, data: await res.json() as Record<string, any> };
    };
    return { send, paths };
  }
  const pastes = (f: ReturnType<typeof fixture>) => f.commands.filter(command => command.includes("paste-buffer")).length;
  const row = (f: ReturnType<typeof fixture>, id: string) =>
    f.db.prepare("SELECT delivery_state, sender_session, body FROM outbox_entries WHERE outbox_id=?").get(id) as { delivery_state: string; sender_session: string; body: string };

  it("is typed once, as the person on the sending machine, with that machine's checked receipt", async () => {
    const T0 = pinMinute();
    const f = fixture(); const { send, paths } = relayTo(f);
    const out = await send("studio-1");
    expect(out.status, JSON.stringify(out.data)).toBe(200);
    expect(out.data).toMatchObject({ ok: true, host: "box2", identityContract: 1, checkedIdentity: f.expected, outboxIds: ["studio-1"] });
    expect(paths).toEqual(["/api/transport/send-expected"]);
    expect(pastes(f)).toBe(1);
    const sent = row(f, "studio-1");
    expect(sent).toMatchObject({ delivery_state: "delivered", sender_session: "sender-a@team@host-self" });
    expect(sent.body.startsWith("From: sender-a@team@host-self\n")).toBe(true);
  });

  it("the same delivery id again, in the same minute, is that machine's answer and isn't typed again", async () => {
    const T0 = pinMinute();
    const f = fixture(); const { send } = relayTo(f);
    expect((await send("studio-2")).status).toBe(200);
    const repeat = await send("studio-2");
    expect(repeat.data).toMatchObject({ ok: false, outcome: "refused", remoteStatus: 409, remote: { reason: "delivery_already_attempted" } });
    expect(repeat.data.guidance).toMatch(/^This request typed nothing\./);
    expect(pastes(f)).toBe(1);
  });

  it("a retry after the answer was lost on the way back isn't typed again", async () => {
    const T0 = pinMinute();
    let drop = true;
    const f = fixture(); const { send } = relayTo(f, { dropAnswer: () => drop });
    const lost = await send("studio-3");
    expect(lost).toMatchObject({ status: 202, data: { outcome: "unconfirmed" } });
    expect(pastes(f)).toBe(1);
    drop = false;
    const retry = await send("studio-3");
    expect(retry.data).toMatchObject({ outcome: "refused", remote: { reason: "delivery_already_attempted" } });
    expect(pastes(f)).toBe(1);
    expect(row(f, "studio-3").delivery_state).toBe("delivered");
  });

  it("a retry in a later minute, whose envelope is stamped later, is the same message: already delivered, not typed again", async () => {
    const T0 = pinMinute();
    const f = fixture(); const { send } = relayTo(f);
    expect((await send("studio-4")).status).toBe(200);
    vi.setSystemTime(new Date(T0.getTime() + 61_000));
    const later = await send("studio-4");
    expect(later.data).toMatchObject({ outcome: "refused", remote: { reason: "delivery_already_attempted" } });
    expect(later.data.guidance).toMatch(/^This request typed nothing\./);
    expect(pastes(f)).toBe(1);
  });

  it("a retry after that machine typed nothing, in a later minute, goes once, with the envelope it carries now", async () => {
    const T0 = pinMinute();
    const f = fixture(); const { send } = relayTo(f);
    const proof = f.db.prepare("SELECT * FROM seat_identity_verdicts WHERE node_id=?").all(f.node.id) as Record<string, unknown>[];
    f.db.prepare("DELETE FROM seat_identity_verdicts WHERE node_id=?").run(f.node.id);
    const first = await send("studio-6");
    expect(first.data).toMatchObject({ outcome: "refused", remote: { reason: "expected_identity_unavailable", sent: false, inputPhase: "not_reached" } });
    expect(row(f, "studio-6").delivery_state).toBe("failed");
    for (const saved of proof) {
      const columns = Object.keys(saved);
      f.db.prepare(`INSERT INTO seat_identity_verdicts (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...columns.map(c => saved[c]));
    }
    vi.setSystemTime(new Date(T0.getTime() + 61_000));
    const retry = await send("studio-6");
    expect(retry.status, JSON.stringify(retry.data)).toBe(200);
    expect(pastes(f)).toBe(1);
    const sent = row(f, "studio-6");
    expect(sent.delivery_state).toBe("delivered");
    expect(sent.body).toContain(`Sent: ${retry.data.sentLine.slice("Sent: ".length)}`);
    expect(retry.data.sentLine).not.toBe(first.data.sentLine);
    // And a repeat now is answered, not typed.
    expect((await send("studio-6")).data).toMatchObject({ remote: { reason: "delivery_already_attempted" } });
    expect(pastes(f)).toBe(1);
  });

  it("a relayed send held for the person's draft, retried in a later minute once the draft is gone and the hold released, goes once", async () => {
    const T0 = pinMinute();
    const f = fixture("claude-code", true); const { send } = relayTo(f);
    await f.guard!.set(f.node.id, { mode: "draft-aware" }, "test", "protect the person's draft");
    f.setComposer("Unsent person draft");
    const first = await send("studio-8");
    expect(first.data, JSON.stringify(first.data)).toMatchObject({ outcome: "retained" });
    expect(pastes(f)).toBe(0);
    const held = f.db.prepare("SELECT delivery_state, guard_delivery FROM outbox_entries WHERE outbox_id = ?").get("studio-8") as { delivery_state: string; guard_delivery: string };
    expect(held.delivery_state).toBe("retained");
    // The draft-aware receipt keeps the message's digest from the first bind.
    expect(JSON.parse(held.guard_delivery).inputDigest ?? "").toMatch(/^[0-9a-f]{64}$/);
    // The draft is gone and the hold released. (This fixture can't confirm Enter after pasting a multi-line envelope in draft-aware mode.)
    f.setComposer("");
    await f.guard!.set(f.node.id, false, "test", "release");
    vi.setSystemTime(new Date(T0.getTime() + 61_000));
    const retry = await send("studio-8");
    expect(retry.status, JSON.stringify(retry.data)).toBe(200);
    expect(retry.data.ok).toBe(true);
    expect(pastes(f)).toBe(1);
  });

  it("after the send log removed a failed relayed send's text, a later-minute retry of the same message goes once; a different one conflicts", async () => {
    const T0 = pinMinute();
    const f = fixture(); const { send } = relayTo(f);
    const restoreProof = withoutIdentityProof(f);
    const first = await send("studio-9");
    expect(first.data).toMatchObject({ outcome: "refused", remote: { reason: "expected_identity_unavailable", sent: false } });
    ageOutText(f, "studio-9");
    restoreProof();
    vi.setSystemTime(new Date(T0.getTime() + 61_000));
    const other = await send("studio-9", "Which deadline?");
    expect(other.data).toMatchObject({ outcome: "refused", remote: { reason: "delivery_identity_conflict" } });
    expect(pastes(f)).toBe(0);
    const retry = await send("studio-9");
    expect(retry.status, JSON.stringify(retry.data)).toBe(200);
    expect(pastes(f)).toBe(1);
    const sent = row(f, "studio-9");
    expect(sent.delivery_state).toBe("delivered");
    expect(sent.body).toContain("Which audience?");
    expect(sent.body).toContain(`Sent: ${retry.data.sentLine.slice("Sent: ".length)}`);
  });

  it("a different message under the same delivery id is still a conflict, in any minute", async () => {
    const T0 = pinMinute();
    const f = fixture(); const { send } = relayTo(f);
    expect((await send("studio-7", "Which audience?")).status).toBe(200);
    vi.setSystemTime(new Date(T0.getTime() + 61_000));
    const other = await send("studio-7", "Which deadline?");
    expect(other.data).toMatchObject({ outcome: "refused", remote: { reason: "delivery_identity_conflict" } });
    expect(other.data.guidance).toMatch(/different message/);
    expect(pastes(f)).toBe(1);
  });

  it("an older machine with no checked send types nothing, and the sender is told", async () => {
    const f = fixture();
    const older = new Hono();
    let plainSends = 0;
    older.post("/api/transport/send", (c) => { plainSends++; return c.json({ ok: true, sent: true }); });
    older.all("/api/*", (c) => c.json({ error: "not_found", path: c.req.path }, 404));
    const { send, paths } = relayTo(f, { target: older });
    const out = await send("studio-5");
    expect(out).toMatchObject({ status: 409, data: { ok: false, outcome: "unsupported", sent: false, reason: "remote_checked_send_unsupported" } });
    expect(paths).toEqual(["/api/transport/send-expected"]);
    expect(plainSends).toBe(0);
    expect(pastes(f)).toBe(0);
  });
});
