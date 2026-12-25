import { afterEach, describe, expect, it, vi } from "vitest";

// The agent's command is resolved before it starts only on Windows; one test makes that resolver fail here.
const resolver = vi.hoisted(() => ({ fail: undefined as string | undefined }));
vi.mock("../src/acp/agent-command.js", async (original) => {
  const real = await original<typeof import("../src/acp/agent-command.js")>();
  return { ...real, resolveAcpAgentCommand: (...args: Parameters<typeof real.resolveAcpAgentCommand>) => {
    if (resolver.fail) throw new Error(resolver.fail);
    return real.resolveAcpAgentCommand(...args);
  } };
});
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RunEventReporter, RUN_EVENT_MAX_BYTES, runOutcome, type RunEventBatch, type RunEventSendResult, type RunEventSink, type RunEventType } from "../src/acp/run-events.js";
import { runAcpAssignment, type AcpQueue, type AcpQueueRow } from "../src/acp/connector.js";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const SEAT = "builder@studio", CLAIMED = "2026-12-14T18:00:00.000Z";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A daemon that answers each batch with the next result given (the last one from then on), recording what it got. */
function daemon(results: RunEventSendResult[] = ["ok"]) {
  const batches: RunEventBatch[] = [];
  const send = async (batch: RunEventBatch): Promise<RunEventSendResult> => {
    batches.push(structuredClone(batch));
    return results.length > 1 ? results.shift()! : results[0]!;
  };
  return { batches, send };
}

/** `levels` objects, one in another. */
const nested = (levels: number) => JSON.parse(`${'{"in":'.repeat(levels)}1${"}".repeat(levels)}`) as Record<string, unknown>;
const levelsOf = (value: unknown): number => { let levels = 0; for (let at = value; at && typeof at === "object"; at = (at as { in?: unknown }).in) levels += 1; return levels; };

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("the connector's run event reporter", () => {
  it("sends an event that arrives during a send once that send is taken, without waiting for another event", async () => {
    const batches: RunEventBatch[] = [];
    let release!: () => void;
    const first = new Promise<void>((resolve) => { release = resolve; });
    const reporter = new RunEventReporter(async (batch) => {
      batches.push(structuredClone(batch));
      if (batches.length === 1) await first;
      return "ok";
    }, { qitemId: "qitem-task", retryMs: 5 });
    reporter.ready(CLAIMED);
    reporter.emit("run.state", { state: "started" });
    reporter.emit("session.update", { update: {} }); // arrives while event 1 is being sent
    release();
    await settle();
    // Nothing else arrives and the run isn't closed: event 2 still goes out.
    expect(batches.flatMap((b) => b.events.map((e) => e.seq))).toEqual([1, 2]);
    await reporter.close();
  });

  it("keeps what overflowed during a send in its lost range: a taken send clears only what it carried", async () => {
    const batches: RunEventBatch[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let holding = false;
    const reporter = new RunEventReporter(async (batch) => {
      batches.push(structuredClone(batch));
      if (holding) await held;
      return "ok";
    }, { qitemId: "qitem-task", retryMs: 5, maxBuffered: 2, batchMax: 1 });
    // Before the run holds its row, 1 and 2 overflow: lost 1-2, buffer [3, 4].
    for (let i = 0; i < 4; i += 1) reporter.emit("session.update", { update: {} });
    holding = true;
    reporter.ready(CLAIMED); // sends [3] with lost 1-2, and is held
    reporter.emit("session.update", { update: {} }); // 5: drops 3, which is being sent
    reporter.emit("session.update", { update: {} }); // 6: drops 4, which never was
    holding = false;
    release();
    await reporter.close();
    expect(batches[0]!.events.map((e) => e.seq)).toEqual([3]);
    expect(batches[0]!.lost).toEqual([{ fromSeq: 1, toSeq: 2 }]);
    const later = batches.slice(1);
    // 4 is reported lost; 3, which the daemon took, never is; and every number is either sent or reported.
    expect(later.flatMap((b) => b.lost ?? [])).toEqual([{ fromSeq: 4, toSeq: 4 }]);
    expect(later.flatMap((b) => b.events.map((e) => e.seq))).toEqual([5, 6]);
  });

  it("numbers events from 1 and sends nothing until the run holds its row, then sends them in order", async () => {
    const d = daemon();
    const reporter = new RunEventReporter(d.send, { qitemId: "qitem-task", retryMs: 5 });
    reporter.emit("run.state", { state: "started" });
    reporter.emit("session.bound", { sessionId: "s-1", loaded: false });
    await settle();
    expect(d.batches).toEqual([]);
    reporter.ready(CLAIMED);
    reporter.emit("session.update", { update: { sessionUpdate: "agent_message_chunk" } });
    await reporter.close();
    const sent = d.batches.flatMap((b) => b.events);
    expect(sent.map((e) => [e.seq, e.type])).toEqual([[1, "run.state"], [2, "session.bound"], [3, "session.update"]]);
    expect(d.batches.every((b) => b.qitemId === "qitem-task" && b.claimedAt === CLAIMED)).toBe(true);
    expect(sent.every((e) => typeof e.at === "string")).toBe(true);
  });

  it("retries a batch the daemon didn't take, with the same numbers, and never skips or repeats one once taken", async () => {
    const d = daemon(["retry", "retry", "ok"]);
    const reporter = new RunEventReporter(d.send, { qitemId: "qitem-task", retryMs: 5 });
    reporter.ready(CLAIMED);
    reporter.emit("run.state", { state: "started" });
    reporter.emit("session.update", { update: {} });
    await reporter.close();
    expect(d.batches.length).toBeGreaterThanOrEqual(3);
    const taken = d.batches.at(-1)!;
    expect(taken.events.map((e) => e.seq)).toEqual([1, 2]);
    // Each attempt starts where nothing was taken yet: from 1, with no number skipped.
    for (const batch of d.batches) expect(batch.events.map((e) => e.seq)).toEqual(batch.events.map((_, i) => i + 1));
  });

  it("keeps a bounded buffer while the daemon is away, and reports what it dropped as lost, never silently", async () => {
    let up = false;
    const batches: RunEventBatch[] = [];
    const reporter = new RunEventReporter(async (batch) => { batches.push(structuredClone(batch)); return up ? "ok" : "retry"; },
      { qitemId: "qitem-task", retryMs: 5, maxBuffered: 3 });
    reporter.ready(CLAIMED);
    for (let i = 1; i <= 6; i++) reporter.emit("session.update", { update: { n: i } });
    await settle();
    up = true;
    await reporter.close();
    const taken = batches.at(-1)!;
    expect(taken.events.map((e) => e.seq)).toEqual([4, 5, 6]);
    expect(taken.lost).toEqual([{ fromSeq: 1, toSeq: 3 }]);
  });

  it("once the daemon refuses the run, sends no more events, and at close reports what it couldn't deliver as lost", async () => {
    const d = daemon(["ok", "stop"]);
    const reporter = new RunEventReporter(d.send, { qitemId: "qitem-task", retryMs: 5 });
    reporter.ready(CLAIMED);
    reporter.emit("run.state", { state: "started" });
    await settle();
    reporter.emit("session.update", { update: {} });
    await settle();
    reporter.emit("session.update", { update: {} });
    reporter.emit("run.outcome", { kind: "completed" });
    await reporter.close();
    expect(d.batches.map((b) => [b.events.map((e) => e.seq), b.lost ?? []])).toEqual([[[1], []], [[2], []], [[], [{ fromSeq: 2, toSeq: 4 }]]]);
  });

  it("a run that never held its row has no claim to report under, so it sends nothing", async () => {
    const d = daemon();
    const reporter = new RunEventReporter(d.send, { qitemId: "qitem-task", retryMs: 5 });
    reporter.emit("run.state", { state: "started" });
    reporter.emit("run.outcome", { outcome: "failed" });
    await reporter.close();
    expect(d.batches).toEqual([]);
  });

  it("cuts an oversized event to the cap, keeping its type and shape, marked truncated", async () => {
    const d = daemon();
    const reporter = new RunEventReporter(d.send, { qitemId: "qitem-task", retryMs: 5 });
    reporter.ready(CLAIMED);
    reporter.emit("session.update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(200 * 1024) } } });
    await reporter.close();
    const event = d.batches[0]!.events[0]!;
    expect(event.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(event.data))).toBeLessThanOrEqual(RUN_EVENT_MAX_BYTES);
    expect(event.data).toMatchObject({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text" } } });
  });

  it("cuts what's nested past 200 levels, however deep, keeping the rest of the event, and the outcome still arrives", async () => {
    const d = daemon();
    const reporter = new RunEventReporter(d.send, { qitemId: "qitem-task", retryMs: 5 });
    reporter.ready(CLAIMED);
    reporter.emit("session.update", nested(200));
    reporter.emit("permission.requested", { requestId: 7, toolCall: nested(1_005), permissionQitemId: "qitem-ask" });
    reporter.emit("session.update", { update: nested(10_000), text: "x".repeat(200 * 1024) });
    reporter.emit("run.outcome", { outcome: "completed" });
    await reporter.close();
    const [whole, asked, deepest, outcome] = d.batches.flatMap((b) => b.events);
    expect(whole).toMatchObject({ seq: 1, data: nested(200) });
    expect(whole!.truncated).toBeUndefined();
    expect(asked).toMatchObject({ seq: 2, truncated: true, data: { requestId: 7, permissionQitemId: "qitem-ask" } });
    expect(levelsOf(asked!.data.toolCall)).toBe(199);
    expect(deepest).toMatchObject({ seq: 3, truncated: true });
    expect(levelsOf(deepest!.data.update)).toBe(199);
    expect(Buffer.byteLength(JSON.stringify(deepest!.data))).toBeLessThanOrEqual(RUN_EVENT_MAX_BYTES);
    expect(outcome).toMatchObject({ seq: 4, type: "run.outcome", data: { outcome: "completed" } });
  });

  it("an event it can't read at all is sent empty, marked truncated, and never throws into the run", async () => {
    const d = daemon();
    const reporter = new RunEventReporter(d.send, { qitemId: "qitem-task", retryMs: 5 });
    reporter.ready(CLAIMED);
    const unreadable = { get update(): never { throw new Error("unreadable"); } };
    expect(() => reporter.emit("session.update", unreadable)).not.toThrow();
    reporter.emit("run.outcome", { outcome: "completed" });
    await reporter.close();
    expect(d.batches.flatMap((b) => b.events)).toMatchObject([{ seq: 1, type: "session.update", data: {}, truncated: true }, { seq: 2, type: "run.outcome" }]);
  });

  it("gives up waiting at close when the daemon never answers, so a run never hangs on its report", async () => {
    const reporter = new RunEventReporter(() => new Promise<RunEventSendResult>(() => {}), { qitemId: "qitem-task", retryMs: 5, closeWaitMs: 50 });
    reporter.ready(CLAIMED);
    reporter.emit("run.state", { state: "started" });
    const started = Date.now();
    await reporter.close();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

/** A queue where the task row exists for the calling seat, and each permission row it creates is answered `answer`. */
function memoryQueue(body: string, answer = "allow-once") {
  const rows = new Map<string, AcpQueueRow & { notes: string[] }>([["qitem-task", { qitemId: "qitem-task", state: "pending", destinationSession: SEAT, body, resolution: null, tags: [], notes: [] }]]);
  let asks = 0;
  const queue: AcpQueue = {
    show: async (id) => ({ ...rows.get(id)! }),
    claim: async (id) => { Object.assign(rows.get(id)!, { state: "in-progress", claimedAt: CLAIMED }); },
    update: async (id, change) => { const row = rows.get(id)!; if (change.state) row.state = change.state; row.notes.push(change.note); },
    create: async (row) => {
      const id = `qitem-ask-${++asks}`;
      rows.set(id, { qitemId: id, state: "done", destinationSession: row.destination, body: row.body, resolution: answer, tags: row.tags, notes: [] });
      return id;
    },
  };
  return { queue, rows };
}

/** What the connector emitted, and when it said the run holds its row. */
function sink() {
  const events: Array<{ type: RunEventType; data: Record<string, any> }> = [];
  let readyAt = -1, claim: string | null | undefined;
  const s: RunEventSink = { emit: (type, data) => { events.push({ type, data }); }, ready: (claimedAt) => { readyAt = events.length; claim = claimedAt; }, close: async () => {} };
  return { s, events, readyAt: () => readyAt, claim: () => claim };
}

function run(extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "acp-events-")); dirs.push(dir);
  return { qitemId: "qitem-task", agent: [process.execPath, FAKE_AGENT], cwd: dir, self: SEAT, runId: `acp-events-${dirs.length}-${process.pid}`,
    logPath: join(dir, "run.jsonl"), pollMs: 10, exitWaitMs: 2000, ...extra };
}

describe("the connector reports what it does", () => {
  it("a run: ready once the row is held, then the session binding, every update as received, and the outcome", async () => {
    const q = memoryQueue("scenario:reply PONG");
    const e = sink();
    const outcome = await runAcpAssignment(q.queue, run({ events: e.s }));
    expect(outcome.kind).toBe("completed");
    expect(e.readyAt()).toBe(0);
    expect(e.claim()).toBe(CLAIMED); // read after the claim, so it names this one
    // run.state and the terminal run.outcome are its callers' (at the run record's start and end), never the connector's.
    expect(e.events.map((x) => x.type)).toEqual(["session.bound", "prompt.started", "session.update", "session.update", "session.update"]);
    expect(e.events[1]!.data).toEqual({ promptId: expect.stringMatching(/:1$/) });
    expect(e.events.slice(2).every((x) => x.data.sessionId === "fake-session-1")).toBe(true);
    // The outcome carries what the issue's run.outcome needs: the stop reason, and on failure the error.
    expect(outcome.stopReason).toBe("end_turn");
    expect(e.events[0]!.data).toEqual({ sessionId: "fake-session-1", loaded: false });
    expect(e.events.slice(2, 5).map((x) => x.data.update.sessionUpdate)).toEqual(["agent_message_chunk", "agent_message_chunk", "usage_update"]);
  });

  it("a run whose agent sends an update nested 3,000 levels ends as it would have, and what follows is still reported", async () => {
    const q = memoryQueue("scenario:nested 3000");
    const d = daemon();
    const events = new RunEventReporter(d.send, { qitemId: "qitem-task", retryMs: 5 });
    const outcome = await runAcpAssignment(q.queue, run({ events }));
    events.emit("run.outcome", runOutcome(outcome));
    await events.close();
    expect(outcome).toMatchObject({ kind: "completed", text: "done" });
    const sent = d.batches.flatMap((b) => b.events);
    expect(sent.map((e) => e.type)).toEqual(["session.bound", "prompt.started", "session.update", "session.update", "run.outcome"]);
    expect(sent.map((e) => e.truncated ?? false)).toEqual([false, false, true, false, false]);
    expect(sent.at(-1)!.data).toMatchObject({ outcome: "completed" });
  });

  it("a permission: requested right after its row is created, with that row's id, and answered with the option sent to the agent", async () => {
    const q = memoryQueue("scenario:permission");
    const e = sink();
    expect((await runAcpAssignment(q.queue, run({ events: e.s }))).kind).toBe("completed");
    const requested = e.events.find((x) => x.type === "permission.requested")!;
    const answered = e.events.find((x) => x.type === "permission.answered")!;
    expect(requested.data).toMatchObject({ permissionQitemId: "qitem-ask-1", toolCall: { toolCallId: "call-fake-session-1", title: "Write notes.txt" },
      options: [{ optionId: "allow-once" }, { optionId: "reject-once" }] });
    expect(typeof requested.data.requestId).not.toBe("undefined");
    expect(answered.data).toEqual({ requestId: requested.data.requestId, permissionQitemId: "qitem-ask-1", outcome: "selected", optionId: "allow-once" });
    expect(e.events.indexOf(requested)).toBeLessThan(e.events.indexOf(answered));
  });

  it("a permission whose turn was cancelled is answered cancelled", async () => {
    const q = memoryQueue("scenario:permission", "not-an-option");
    // An answer that isn't an offered option makes the connector ask again; a cancel ends the wait.
    let cancel!: () => void;
    const cancelRequested = new Promise<void>((resolve) => { cancel = resolve; });
    const e = sink();
    const running = runAcpAssignment(q.queue, run({ events: e.s, cancelRequested }));
    // Cancel once the permission is asked, however long the agent takes to get there.
    const deadline = Date.now() + 10_000;
    while (!e.events.some((x) => x.type === "permission.requested") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    cancel();
    await running;
    const answered = e.events.filter((x) => x.type === "permission.answered");
    expect(answered.at(-1)!.data).toMatchObject({ outcome: "cancelled" });
    expect(e.events.filter((x) => x.type === "permission.requested").length).toBeGreaterThanOrEqual(1);
  });
});

describe("run.outcome, as the issue's table has it", () => {
  it("maps the connector's outcome to the issue's five values, with the stop reason and the error", () => {
    expect(runOutcome({ kind: "completed", summary: "the agent ended its turn (end_turn)", stopReason: "end_turn", usage: { tokens: { total: 5 } } }))
      .toEqual({ outcome: "completed", stopReason: "end_turn", usage: { tokens: { total: 5 } } });
    expect(runOutcome({ kind: "missing", summary: "session s-1 doesn't exist for this agent" }))
      .toEqual({ outcome: "failed", error: { code: "session_missing", message: "the session to load doesn't exist for this agent" } });
    expect(runOutcome({ kind: "failed", summary: "session/prompt returned error -32603 Internal error", error: { code: "-32603", message: "Internal error" } }))
      .toEqual({ outcome: "failed", error: { code: "-32603", message: "Internal error" } });
    // A failure that isn't the agent's own error says only a fixed message: a summary can hold local text.
    expect(runOutcome({ kind: "failed", summary: "spawn /private/agent ENOENT" }))
      .toEqual({ outcome: "failed", error: { code: "run_failed", message: "the run failed" } });
    for (const kind of ["stopped", "cancelled", "unknown"] as const) expect(runOutcome({ kind, summary: "x" }).outcome).toBe(kind);
  });

  it("an agent's JSON-RPC error reaches the outcome as its code and message", async () => {
    const q = memoryQueue("scenario:error");
    const outcome = await runAcpAssignment(q.queue, run());
    expect(outcome.kind).toBe("failed");
    expect(outcome.error).toEqual({ code: "-32603", message: "Internal error" });
  });
});

describe("nothing local reaches the stream", () => {
  it("an agent that can't be started fails with a fixed error, and no event carries the local path", async () => {
    const q = memoryQueue("scenario:reply PONG");
    const e = sink();
    const missing = join(mkdtempSync(join(tmpdir(), "acp-missing-")), "no-such-agent");
    const outcome = await runAcpAssignment(q.queue, run({ agent: [missing], events: e.s }));
    expect(outcome.kind).toBe("failed");
    expect(outcome.error).toEqual({ code: "agent_not_started", message: "the agent couldn't be started" });
    expect(runOutcome(outcome)).toEqual({ outcome: "failed", error: { code: "agent_not_started", message: "the agent couldn't be started" } });
    expect(JSON.stringify(e.events)).not.toContain("no-such-agent");
  });

  it("an agent command that can't be found fails with the same fixed error, naming no command", async () => {
    const q = memoryQueue("scenario:reply PONG");
    const e = sink();
    const outcome = await runAcpAssignment(q.queue, run({ agent: ["no-such-agent-command-4903"], events: e.s }));
    expect(outcome.kind).toBe("failed");
    expect(runOutcome(outcome)).toEqual({ outcome: "failed", error: { code: "agent_not_started", message: "the agent couldn't be started" } });
    expect(JSON.stringify(e.events)).not.toContain("no-such-agent-command-4903");
  });

  it("an agent command Windows can't resolve fails with the fixed error, naming no path", async () => {
    resolver.fail = "C:\\Users\\someone\\agents\\agent.cmd isn't on PATH";
    try {
      const q = memoryQueue("scenario:reply PONG");
      const e = sink();
      const outcome = await runAcpAssignment(q.queue, run({ events: e.s }));
      expect(outcome.kind).toBe("failed");
      expect(runOutcome(outcome)).toEqual({ outcome: "failed", error: { code: "agent_not_started", message: "the agent couldn't be started" } });
      expect(JSON.stringify(e.events)).not.toContain("someone");
      expect(JSON.stringify(runOutcome(outcome))).not.toContain("agent.cmd");
    } finally { resolver.fail = undefined; }
  });

  it("an agent without loadSession fails with a fixed error naming no session", async () => {
    const q = memoryQueue("scenario:reply PONG");
    const outcome = await runAcpAssignment(q.queue, run({ loadSession: "local-session-xyz", agent: [process.execPath, FAKE_AGENT] }));
    expect(outcome.kind).toBe("failed");
    expect(JSON.stringify(runOutcome(outcome))).not.toContain("local-session-xyz");
  });
});
