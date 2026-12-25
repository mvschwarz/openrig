import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { EXEC_RUN_MAX_SEQ, ExecRunEvents, type ExecRunItem } from "../src/domain/exec-run-events.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { DefaultOccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { runQueueRetentionSweep } from "../src/domain/queue-retention.js";
import { execRunRoutes, streamRunEvents } from "../src/routes/exec-runs.js";
import { startQueueRetentionScheduler } from "../src/index.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { createTestApp } from "./helpers/test-app.js";

const closes: Array<() => void> = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

const SEAT = "builder@test", OTHER = "reviewer@test", NOW = "2026-12-14T18:00:00.000Z";

function fixture(bounds: { maxEvents?: number; maxBytes?: number } = {}, opts: { hearsRows?: boolean } = {}) {
  const db = cloneAllMigrationsTestDb(); closes.push(() => db.close());
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, transport: { send: async () => ({ ok: true, verified: true, sent: true }) } });
  // A store that hears the queue's events ends a run whose row leaves its claim; without them it only refuses.
  const events = new ExecRunEvents(db, repo, bounds, opts.hearsRows === false ? undefined : bus);
  const app = new Hono(); app.route("/api/exec", execRunRoutes({ events }));
  // As the connector does, a run's batches all name the claim its row had when the run first reported; a body can name another.
  const claims = new Map<string, string>();
  const post = (runId: string, body: { qitemId: string } & Record<string, unknown>, session: string | null = SEAT) => {
    const run = `${runId} ${body.qitemId}`, now = repo.getById(body.qitemId)?.claimedAt;
    if (now && !claims.has(run)) claims.set(run, now);
    return app.request(`/api/exec/runs/${runId}/events`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(session ? { "X-OpenRig-Session": session } : {}) },
      body: JSON.stringify({ claimedAt: claims.get(run) ?? null, ...body }),
    });
  };
  const get = (runId: string, query = "", headers: Record<string, string> = {}, signal?: AbortSignal, peer = "127.0.0.1") =>
    app.request(`/api/exec/runs/${runId}/events${query}`, { headers, signal }, from(peer));
  const claimed = async (qitemId: string, destination = SEAT) => {
    await repo.create({ qitemId, sourceSession: OTHER, destinationSession: destination, body: "Synthetic run row", nudge: false });
    repo.claim({ qitemId, destinationSession: destination });
  };
  return { db, repo, events, post, get, claimed, request: app.request };
}

/** The request's TCP peer, as the Node server gives it. */
const from = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

const update = (seq: number, text = `chunk ${seq}`) => ({ seq, type: "session.update", at: NOW,
  data: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
/** `levels` objects, one in another, as JSON. */
const nestedJson = (levels: number) => `${'{"in":'.repeat(levels)}1${"}".repeat(levels)}`;
const nested = (levels: number) => JSON.parse(nestedJson(levels)) as Record<string, unknown>;
const state = (seq: number, value: string) => ({ seq, type: "run.state", at: NOW, data: { state: value } });

/** Reads SSE frames until `count` are in or the stream ends; `event` is the SSE event name, `message` when none. */
async function frames(response: Response, count: number, timeoutMs = 1000): Promise<Array<{ id?: string; event: string; data: any }>> {
  const out: Array<{ id?: string; event: string; data: any }> = [];
  const reader = response.body!.getReader(); const decoder = new TextDecoder(); let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (out.length < count && Date.now() < deadline) {
    const { value, done } = await Promise.race([reader.read(),
      new Promise<{ value: undefined; done: true }>((resolve) => setTimeout(() => resolve({ value: undefined, done: true }), Math.max(1, deadline - Date.now())))]);
    if (value) buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n"); buffer = blocks.pop()!;
    for (const block of blocks) {
      const frame: { id?: string; event: string; data: any } = { event: "message", data: null };
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) frame.id = line.slice(4);
        else if (line.startsWith("event: ")) frame.event = line.slice(7);
        else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
      }
      if (frame.data !== null) out.push(frame);
    }
    if (done) break;
  }
  await reader.cancel().catch(() => {});
  return out;
}

describe("exec run events: ingest", () => {
  it("accepts a run's batches only from the seat holding its row's claim, and only while that claim stands", async () => {
    const f = fixture();
    // No such row; a row not claimed; a row claimed by another seat.
    expect((await f.post("run-a", { qitemId: "qitem-missing", events: [state(1, "running")] })).status).toBe(404);
    await f.repo.create({ qitemId: "qitem-pending", sourceSession: OTHER, destinationSession: SEAT, body: "Synthetic", nudge: false });
    expect((await f.post("run-a", { qitemId: "qitem-pending", events: [state(1, "running")] })).status).toBe(409);
    await f.claimed("qitem-a");
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running")] }, OTHER)).status).toBe(409);
    // The claimant's batch binds the run to that claim.
    const accepted = await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2)] });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ ok: true, runId: "run-a", lastSeq: 2 });
    // A run names one row: another row under the same run id is refused.
    await f.claimed("qitem-b");
    expect((await f.post("run-a", { qitemId: "qitem-b", events: [update(3)] })).status).toBe(409);
    // Once the row is claimed again (a new claim), the old run's batches are refused.
    f.repo.unclaim("qitem-a", SEAT, "test");
    f.repo.claim({ qitemId: "qitem-a", destinationSession: SEAT });
    const stale = await f.post("run-a", { qitemId: "qitem-a", events: [update(3)] });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ ok: false, code: "claim_changed" });
  });

  it("stores each numbered event once, so a retried batch changes nothing", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    const batch = { qitemId: "qitem-a", events: [state(1, "running"), update(2), update(3)] };
    expect((await f.post("run-a", batch)).status).toBe(200);
    expect((await f.post("run-a", batch)).status).toBe(200);
    expect(f.db.prepare("SELECT seq FROM exec_run_events WHERE run_id = 'run-a' ORDER BY seq").all()).toEqual([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
  });

  it("refuses an event that isn't one of the stream's types or isn't numbered", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    for (const events of [[{ seq: 1, type: "agent.stderr", data: {} }], [{ seq: 0, type: "run.state", data: {} }], [{ type: "run.state", data: {} }]]) {
      expect((await f.post("run-a", { qitemId: "qitem-a", events })).status).toBe(400);
    }
  });

  it("keeps an event's size bounded: an oversized one is stored cut, marked truncated", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [update(1, "x".repeat(70 * 1024))] })).status).toBe(200);
    const row = f.db.prepare("SELECT data_json, truncated FROM exec_run_events WHERE run_id = 'run-a'").get() as { data_json: string; truncated: number };
    expect(row.truncated).toBe(1);
    expect(row.data_json.length).toBeLessThanOrEqual(64 * 1024);
  });
});

describe("exec run events: data nested without a limit", () => {
  const ask = (toolCall: Record<string, unknown>) => ({ seq: 1, type: "permission.requested", at: NOW, data: { requestId: 7, toolCall, permissionQitemId: "qitem-ask" } });

  it("is kept whole to 200 levels; deeper, the event is stored cut, marked truncated", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    // Sent as text: how deep JSON.stringify gets depends on the stack, and 5,000 levels are too many for it on Linux.
    const events = [200, 201, 5_000].map((levels, i) => `{"seq":${i + 1},"type":"session.update","at":"${NOW}","data":${nestedJson(levels)}}`);
    const response = await f.request("/api/exec/runs/run-a/events", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": SEAT },
      body: `{"qitemId":"qitem-a","claimedAt":"${f.repo.getById("qitem-a")!.claimedAt}","events":[${events.join()}]}`,
    });
    expect(response.status).toBe(200);
    const rows = f.db.prepare("SELECT data_json, truncated FROM exec_run_events WHERE run_id = 'run-a' ORDER BY seq").all();
    expect(rows).toEqual([{ data_json: nestedJson(200), truncated: 0 }, { data_json: "{}", truncated: 1 }, { data_json: "{}", truncated: 1 }]);
  });

  for (const how of ["scrub", "delete", "the daily pass"] as const) {
    for (const stored of [false, true]) {
      it(`never keeps its permission row from being erased (${how})${stored ? ", though it's stored whole" : ""}`, async () => {
        const f = fixture(); await f.claimed("qitem-a");
        await f.repo.create({ qitemId: "qitem-ask", sourceSession: SEAT, destinationSession: OTHER, body: "Synthetic ask", nudge: false });
        await f.post("run-a", { qitemId: "qitem-a", events: [ask(nested(1_005))] });
        if (stored) f.db.prepare("UPDATE exec_run_events SET data_json = ?, truncated = 0").run(JSON.stringify(ask(nested(1_005)).data));
        if (how === "the daily pass") {
          f.repo.claim({ qitemId: "qitem-ask", destinationSession: OTHER });
          await f.repo.update({ qitemId: "qitem-ask", actorSession: OTHER, state: "done", closureReason: "no-follow-on", transitionNote: "test" } as never);
          await runQueueRetentionSweep(f.db, { nowIso: new Date(Date.now() + 10 * 86_400_000).toISOString(), closedContentDays: 1, execRunEventsRetentionDays: 0 });
        } else await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-ask", action: how }] }, apply: true, nowIso: NOW });
        expect(f.db.prepare("SELECT body FROM queue_items WHERE qitem_id = 'qitem-ask'").get()).toEqual(how === "delete" ? undefined : { body: "" });
        const row = f.db.prepare("SELECT data_json, truncated FROM exec_run_events WHERE run_id = 'run-a'").get() as { data_json: string; truncated: number };
        expect(row.truncated).toBe(1);
        expect(JSON.parse(row.data_json)).toEqual(stored ? { permissionQitemId: "qitem-ask" } : {});
      });
    }
  }
});

describe("exec run events: the stream", () => {
  it("replays what's kept with ids, resumes after Last-Event-ID, and sends live events once", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2), update(3)] });
    const all = await frames(await f.get("run-a", "?replay=all"), 3);
    // Each event is named for its type; its data is flat, as the issue's table has it: no envelope, no seq (that's the id).
    expect(all.map((e) => [e.id, e.event])).toEqual([["1", "run.state"], ["2", "session.update"], ["3", "session.update"]]);
    expect(all[1]!.data).toEqual({ runId: "run-a", at: NOW, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "chunk 2" } } });
    const resumed = await frames(await f.get("run-a", "", { "Last-Event-ID": "2" }), 1);
    expect(resumed.map((e) => e.id)).toEqual(["3"]);
    // Live: an event posted while the stream is open arrives once, after the replay.
    const controller = new AbortController();
    const open = await f.get("run-a", "?replay=all", {}, controller.signal);
    const reading = frames(open, 4);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await f.post("run-a", { qitemId: "qitem-a", events: [update(4), update(3)] });
    expect((await reading).map((e) => e.id)).toEqual(["1", "2", "3", "4"]);
    controller.abort();
  });

  it("replays what's kept by default, with neither ?replay nor Last-Event-ID", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2)] });
    expect((await frames(await f.get("run-a"), 2)).map((e) => e.id)).toEqual(["1", "2"]);
  });

  it("with ?replay=none, sends only what arrives from now on", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running")] });
    const controller = new AbortController();
    const reading = frames(await f.get("run-a", "?replay=none", {}, controller.signal), 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await f.post("run-a", { qitemId: "qitem-a", events: [update(2)] });
    expect((await reading).map((e) => e.id)).toEqual(["2"]);
    controller.abort();
  });

  it("answers 404 with no content for a run it has never seen", async () => {
    const f = fixture();
    const missing = await f.get("run-nothing", "?replay=all");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("");
  });

  it("reports events the connector couldn't deliver as a gap, in place", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(5)], lost: [{ fromSeq: 2, toSeq: 4 }] });
    const replayed = await frames(await f.get("run-a", "?replay=all"), 3);
    expect(replayed.map((e) => [e.event, e.id ?? null])).toEqual([["run.state", "1"], ["gap", null], ["session.update", "5"]]);
    expect(replayed[1]!.data).toEqual({ runId: "run-a", fromSeq: 2, toSeq: 4, reason: "not-received" });
  });

  it("over its bound trims the oldest session.updates first, and says what was trimmed", async () => {
    const f = fixture({ maxEvents: 4 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2), update(3), update(4), update(5), state(6, "ended")] });
    const kept = f.db.prepare("SELECT seq FROM exec_run_events WHERE run_id = 'run-a' ORDER BY seq").all();
    expect(kept).toEqual([{ seq: 1 }, { seq: 4 }, { seq: 5 }, { seq: 6 }]);
    expect(f.db.prepare("SELECT first_kept_seq FROM exec_runs WHERE run_id = 'run-a'").get()).toEqual({ first_kept_seq: 4 });
    const replayed = await frames(await f.get("run-a", "?replay=all"), 5);
    expect(replayed.map((e) => e.id ?? e.event)).toEqual(["1", "gap", "4", "5", "6"]);
    expect(replayed[1]!.data).toEqual({ runId: "run-a", fromSeq: 2, toSeq: 3, reason: "trimmed" });
    // A resume point inside the trimmed range starts with the gap.
    const resumed = await frames(await f.get("run-a", "", { "Last-Event-ID": "2" }), 2);
    expect(resumed.map((e) => e.id ?? e.event)).toEqual(["gap", "4"]);
    expect(resumed[0]!.data).toEqual({ runId: "run-a", fromSeq: 3, toSeq: 3, reason: "trimmed" });
  });

  it("bounds a run by bytes too", async () => {
    const f = fixture({ maxBytes: 3_000 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2, "a".repeat(1_000)), update(3, "b".repeat(1_000)), update(4, "c".repeat(1_000))] });
    const total = f.db.prepare("SELECT SUM(LENGTH(data_json)) AS bytes FROM exec_run_events WHERE run_id = 'run-a'").get() as { bytes: number };
    expect(total.bytes).toBeLessThanOrEqual(3_000);
    expect(f.db.prepare("SELECT seq FROM exec_run_events WHERE run_id = 'run-a' AND seq = 1").get()).toEqual({ seq: 1 });
  });
});

describe("exec run events: erasure", () => {
  for (const action of ["delete", "scrub"] as const) {
    it(`erasing a run's row (${action}) deletes its stored events, and its stream says erased`, async () => {
      const f = fixture(); await f.claimed("qitem-a");
      await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2)], lost: [{ fromSeq: 3, toSeq: 3 }] });
      const controller = new AbortController();
      const live = frames(await f.get("run-a", "?replay=none", {}, controller.signal), 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-a", action }] }, apply: true, nowIso: NOW });
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM exec_run_events WHERE run_id = 'run-a'").get()).toEqual({ n: 0 });
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM exec_run_gaps WHERE run_id = 'run-a'").get()).toEqual({ n: 0 });
      // An open stream ends with the erasure; a new one says so and closes.
      expect((await live).map((e) => [e.event, e.data.reason])).toEqual([["gap", "erased"]]);
      const after = await frames(await f.get("run-a", "?replay=all"), 2);
      expect(after.map((e) => [e.event, e.data.reason])).toEqual([["gap", "erased"]]);
      expect(after[0]!.data).toMatchObject({ runId: "run-a", fromSeq: 1, toSeq: 3 });
      controller.abort();
      // And a batch for the erased run is refused.
      expect((await f.post("run-a", { qitemId: "qitem-a", events: [update(4)] })).status).toBeGreaterThanOrEqual(400);
    });
  }

  it("erasing a permission row strips its tool call and options from the run's permission events, and nothing else", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.repo.create({ qitemId: "qitem-ask", sourceSession: SEAT, destinationSession: OTHER, body: "Synthetic permission ask", nudge: false });
    const toolCall = { toolCallId: "call-1", title: "Edit a file", rawInput: { path: "example.txt" } };
    const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }];
    await f.post("run-a", { qitemId: "qitem-a", events: [
      { seq: 1, type: "permission.requested", at: NOW, data: { requestId: 7, toolCall, options, permissionQitemId: "qitem-ask" } },
      { seq: 2, type: "permission.answered", at: NOW, data: { requestId: 7, permissionQitemId: "qitem-ask", outcome: "selected", optionId: "allow" } },
      update(3),
    ] });
    await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-ask", action: "delete" }] }, apply: true, nowIso: NOW });
    const rows = f.db.prepare("SELECT seq, data_json FROM exec_run_events WHERE run_id = 'run-a' ORDER BY seq").all() as Array<{ seq: number; data_json: string }>;
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(JSON.parse(rows[0]!.data_json)).toEqual({ requestId: 7, permissionQitemId: "qitem-ask" });
    expect(JSON.parse(rows[1]!.data_json)).toEqual({ requestId: 7, permissionQitemId: "qitem-ask", outcome: "selected", optionId: "allow" });
    expect(rows[2]!.data_json).toContain("chunk 3");
  });
});

describe("exec run events: retention by age", () => {
  it("the daily sweep removes a run's events a set number of days after it ends, and never a run that hasn't ended", async () => {
    const f = fixture();
    const daysAgo = (days: number) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();
    for (const [run, qitem] of [["run-old", "qitem-old"], ["run-recent", "qitem-recent"], ["run-abandoned", "qitem-abandoned"]] as const) {
      await f.claimed(qitem);
      await f.post(run, { qitemId: qitem, events: [{ ...state(1, "running"), at: daysAgo(40) }] });
    }
    f.db.prepare("UPDATE exec_runs SET ended_at = ? WHERE run_id = 'run-old'").run(daysAgo(31));
    f.db.prepare("UPDATE exec_runs SET ended_at = ? WHERE run_id = 'run-recent'").run(daysAgo(5));
    // 0 keeps them.
    await runQueueRetentionSweep(f.db, { nowIso: NOW, execRunEventsRetentionDays: 0 });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM exec_runs").get()).toEqual({ n: 3 });
    const summary = await runQueueRetentionSweep(f.db, { nowIso: NOW, execRunEventsRetentionDays: 30 });
    // run-abandoned has no outcome and its row still holds the claim it began under: it hasn't ended, however quiet.
    expect(f.db.prepare("SELECT run_id FROM exec_runs ORDER BY run_id").all()).toEqual([{ run_id: "run-abandoned" }, { run_id: "run-recent" }]);
    expect(f.db.prepare("SELECT DISTINCT run_id FROM exec_run_events ORDER BY run_id").all()).toEqual([{ run_id: "run-abandoned" }, { run_id: "run-recent" }]);
    expect(summary.execRunsDeleted).toBe(1);
  });
});

describe("exec run events: a run erased before it ended", () => {
  for (const action of ["scrub", "delete"] as const) {
    it(`keeps only its run id once its row is erased (${action}), is removed after the window, and stays refused`, async () => {
      const f = fixture(); await f.claimed("qitem-a");
      await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
      await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-a", action }] }, apply: true, nowIso: NOW });
      // Nothing naming the seat or the claim is left on the marker.
      expect(f.db.prepare("SELECT session, claimed_at, ended_at, erased_at FROM exec_runs WHERE run_id = 'run-a'").get())
        .toEqual({ session: "", claimed_at: null, ended_at: null, erased_at: NOW });
      // It never ended, but erased: it goes once the window has passed since the erasure.
      const later = new Date(Date.parse(NOW) + 400 * 86_400_000).toISOString();
      expect((await runQueueRetentionSweep(f.db, { nowIso: later, execRunEventsRetentionDays: 30 })).execRunsDeleted).toBe(1);
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM exec_runs").get()).toEqual({ n: 0 });
      // A late batch from the old connector is still refused, and nothing is kept.
      const late = await f.post("run-a", { qitemId: "qitem-a", events: [update(2)] });
      expect(late.status).toBe(action === "scrub" ? 409 : 404);
      expect(await late.json()).toMatchObject({ code: action === "scrub" ? "run_erased" : "row_not_found" });
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM exec_runs").get()).toEqual({ n: 0 });
    });
  }
});

describe("exec run events: an ended run erased later", () => {
  it("goes once its end is past the window, though its erasure is recent, and its stream answers 404", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), { seq: 2, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
    f.db.prepare("UPDATE exec_runs SET ended_at = ? WHERE run_id = 'run-a'").run(new Date(Date.parse(NOW) - 31 * 86_400_000).toISOString());
    await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-a", action: "scrub" }] }, apply: true, nowIso: NOW });
    expect((await runQueueRetentionSweep(f.db, { nowIso: NOW, execRunEventsRetentionDays: 30 })).execRunsDeleted).toBe(1);
    const read = await f.get("run-a");
    expect(read.status).toBe(404);
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [update(3)] })).status).toBe(409);
  });
});

describe("exec run events: retention past any date", () => {
  it("a retention longer than dates reach keeps every run, and the sweep goes on to its later passes", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), { seq: 2, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
    const summary = await runQueueRetentionSweep(f.db, { nowIso: NOW, execRunEventsRetentionDays: 100_100_000 });
    expect(summary.execRunsDeleted).toBe(0);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM exec_runs").get()).toEqual({ n: 1 });
  });
});

describe("exec run events: the daemon's routes", () => {
  it("are mounted at /api/exec on the daemon's app, with no bearer: the report on the queue's terms, the stream for this machine", async () => {
    const db = cloneAllMigrationsTestDb(); closes.push(() => db.close());
    // The daemon passes its queue repository; the test app takes one through appDeps.
    const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    const { app } = createTestApp(db, { appDeps: { queueRepo } });
    const read = await app.request("/api/exec/runs/run-unknown/events?replay=all", {}, from("127.0.0.1"));
    expect(read.status).toBe(404);
    expect(await read.text()).toBe("");
    // Another machine, with no Origin and no bearer: the queue answers it, a run's stream doesn't.
    const other = from("192.0.2.9");
    expect((await app.request("/api/exec/runs/run-unknown/events", {}, other)).status).toBe(403);
    expect((await app.request("/api/queue/list", {}, other)).status).toBe(200);
    const write = await app.request("/api/exec/runs/run-unknown/events", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": SEAT },
      body: JSON.stringify({ qitemId: "qitem-missing", claimedAt: null, events: [] }) });
    expect(write.status).toBe(404);
    expect(await write.json()).toMatchObject({ ok: false, code: "row_not_found" });
  });
});

describe("exec run events: review of m1+m2", () => {
  it("S1: a claim moved to the seat's successor generation (a runtime switch) is the same claim: the run's batches still land", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running")] });
    // What transferClaimsByGeneration does on a runtime switch: the generation moves, claimed_at doesn't.
    f.db.prepare("UPDATE queue_items SET claimed_by_generation_uuid = 'successor-gen' WHERE qitem_id = 'qitem-a'").run();
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [update(2)] })).status).toBe(200);
  });

  it("S1: what the daemon refuses from the run's own seat once its row is claimed again is recorded as a gap, never silence", async () => {
    // Without the queue's events (they end the run first; see "a run whose connector is gone"), a refusal still records.
    const f = fixture({}, { hearsRows: false }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2)] });
    f.repo.unclaim("qitem-a", SEAT, "test");
    f.repo.claim({ qitemId: "qitem-a", destinationSession: SEAT });
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [update(3), update(4)], lost: [{ fromSeq: 5, toSeq: 5 }] })).status).toBe(409);
    // Another seat's refused batch records nothing.
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [update(9)] }, OTHER)).status).toBe(409);
    const replayed = await frames(await f.get("run-a", "?replay=all"), 3);
    expect(replayed.map((e) => e.id ?? e.event)).toEqual(["1", "2", "gap"]);
    expect(replayed[2]!.data).toEqual({ runId: "run-a", fromSeq: 3, toSeq: 5, reason: "not-received" });
  });

  it("S2: a replay of a finished run sends everything through run.outcome, then the stream ends", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2), state(3, "finished"),
      { seq: 4, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
    const response = await f.get("run-a", "?replay=all");
    const started = Date.now();
    const replayed = await frames(response, 10, 1500);
    expect(replayed.map((e) => e.id)).toEqual(["1", "2", "3", "4"]);
    expect(Date.now() - started).toBeLessThan(1000); // it ended, rather than waiting out the read
    // Resuming at the outcome gets nothing, and ends at once.
    const resumed = Date.now();
    expect(await frames(await f.get("run-a", "", { "Last-Event-ID": "4" }), 1, 1500)).toEqual([]);
    expect(Date.now() - resumed).toBeLessThan(1000);
  });

  it("S2: a live stream ends after the run.outcome it receives", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running")] });
    const reading = frames(await f.get("run-a", "?replay=none"), 10, 1500);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    await f.post("run-a", { qitemId: "qitem-a", events: [state(2, "finished"), { seq: 3, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
    expect((await reading).map((e) => e.id)).toEqual(["2", "3"]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("S3: events a client already has are never sent again, nor reported trimmed once the bound trims them", async () => {
    const f = fixture({ maxEvents: 3 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2), update(3)] });
    const reading = frames(await f.get("run-a", "?replay=all"), 10, 600);
    await new Promise((resolve) => setTimeout(resolve, 30));
    // Over the bound, 2 and 3 (already sent) are trimmed; the client gets only what's new.
    await f.post("run-a", { qitemId: "qitem-a", events: [update(4), update(5)] });
    expect((await reading).map((e) => e.id ?? `${e.event} ${e.data.fromSeq}-${e.data.toSeq}`)).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("bounds a run by bytes, not characters", async () => {
    const f = fixture({ maxBytes: 1_000 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running"), update(2, "é".repeat(450)), update(3, "é".repeat(450))] });
    const bytes = f.db.prepare("SELECT SUM(LENGTH(CAST(data_json AS BLOB))) AS bytes FROM exec_run_events WHERE run_id = 'run-a'").get() as { bytes: number };
    expect(bytes.bytes).toBeLessThanOrEqual(1_000);
  });
});

describe("exec run events: a run whose connector is gone", () => {
  const ending = (fromSeq: number) => [["gap", `${fromSeq}-${fromSeq} not-received`], ["run.outcome", `${fromSeq + 1}`]];
  const shown = (frame: { id?: string; event: string; data: any }) => frame.event === "gap"
    ? ["gap", `${frame.data.fromSeq}-${frame.data.toSeq} ${frame.data.reason}`] : [frame.event, frame.id];

  for (const [how, act] of [
    ["released", (f: ReturnType<typeof fixture>) => { f.repo.unclaim("qitem-a", SEAT, "test"); }],
    ["closed", async (f: ReturnType<typeof fixture>) => { await f.repo.update({ qitemId: "qitem-a", actorSession: SEAT, state: "done", closureReason: "no-follow-on", transitionNote: "test" } as never); }],
  ] as const) {
    it(`ends the run once its row is ${how} with no outcome: a not-received gap, then run.outcome unknown, and the stream ends`, async () => {
      const f = fixture(); await f.claimed("qitem-a");
      await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2)] });
      // The connector is killed: it sends nothing more. The stream stays open while the row is still claimed.
      const live = frames(await f.get("run-a", "?replay=none"), 10, 1500);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const started = Date.now();
      await act(f);
      expect((await live).map(shown)).toEqual(ending(3));
      expect(Date.now() - started).toBeLessThan(1000);
      const outcome = (await frames(await f.get("run-a", "?replay=all"), 10, 1500)).at(-1)!;
      expect([outcome.id, outcome.event]).toEqual(["4", "run.outcome"]);
      expect(outcome.data).toEqual({ runId: "run-a", outcome: "unknown", endedBy: "daemon", at: expect.any(String) });
      // The old connector's later batches are refused, and nothing more is recorded.
      const late = await f.post("run-a", { qitemId: "qitem-a", events: [update(3), update(5)] });
      expect(late.status).toBe(409);
      expect(await late.json()).toMatchObject({ code: "run_ended" });
      expect((await frames(await f.get("run-a", "?replay=all"), 10, 1500)).map(shown)).toEqual([["run.state", "1"], ["session.update", "2"], ...ending(3)]);
    });
  }

  describe("whose claim is released as its seat's occupant retires", () => {
    /** qitem-a is claimed by the retiring occupant, with a run nobody reads; qitem-b by another. */
    async function retiring() {
      const f = fixture();
      for (const name of ["a", "b"]) {
        await f.claimed(`qitem-${name}`);
        await f.post(`run-${name}`, { qitemId: `qitem-${name}`, events: [state(1, "started"), update(2)] });
        f.db.prepare("UPDATE queue_items SET claimed_by_generation_uuid = ? WHERE qitem_id = ?").run(name === "a" ? "gen-retiring" : "gen-other", `qitem-${name}`);
      }
      const invalidator = new DefaultOccupantInvalidator({ enforcer: { invalidateOccupant() {} }, contextUsage: { invalidateOccupantSidecar() {} }, queue: f.repo });
      const retire = () => invalidator.invalidateRetiringOccupant({ retiringSessionName: SEAT, successorSessionName: SEAT, retiringGeneration: "gen-retiring" });
      const ended = () => ["run-a", "run-b"].map((run) => f.events.outcomeSeq(run));
      return { f, retire, ended };
    }

    it("a handover ends it once its transaction commits, with no reader and no other event, and leaves other claims' runs alone", async () => {
      const { f, retire, ended } = await retiring();
      f.db.transaction(() => { retire(); expect(ended()).toEqual([null, null]); })();
      await Promise.resolve();
      expect(ended()).toEqual([4, null]);
      expect((await frames(await f.get("run-a"), 10, 500)).map(shown)).toEqual([["run.state", "1"], ["session.update", "2"], ...ending(3)]);
    });

    it("a handover that rolls back ends nothing", async () => {
      const { f, retire, ended } = await retiring();
      expect(() => f.db.transaction(() => { retire(); throw new Error("rolled back"); })()).toThrow("rolled back");
      await Promise.resolve();
      expect(ended()).toEqual([null, null]);
      expect(f.repo.getById("qitem-a")!.state).toBe("in-progress");
    });

    it("a fresh launch, which releases outside a transaction, ends it whatever becomes of the launch; an open stream hears it at once", async () => {
      const { f, retire, ended } = await retiring();
      const live = frames(await f.get("run-a", "?replay=none"), 10, 1500);
      await new Promise((resolve) => setTimeout(resolve, 30));
      retire();
      expect((await live).map(shown)).toEqual(ending(3));
      expect(ended()).toEqual([4, null]);
    });

    it("a runtime switch, which moves the claims first, ends nothing", async () => {
      const { f, retire, ended } = await retiring();
      f.db.transaction(() => {
        expect(f.repo.transferClaimsByGeneration("gen-retiring", "gen-successor", "moved: test", SEAT)).toBe(1);
        retire();
      })();
      await Promise.resolve();
      expect(ended()).toEqual([null, null]);
      expect((await f.post("run-a", { qitemId: "qitem-a", events: [update(3)] })).status).toBe(200);
    });
  });

  it("a run that can't be ended can still be read, and its release stops nothing", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2)] });
    f.db.exec("CREATE TRIGGER no_ending BEFORE INSERT ON exec_run_events WHEN NEW.type = 'run.outcome' BEGIN SELECT RAISE(ABORT, 'synthetic: cannot store'); END");
    f.db.prepare("UPDATE queue_items SET claimed_by_generation_uuid = 'gen-retiring' WHERE qitem_id = 'qitem-a'").run();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Told outside any caller: an error here would be an uncaught one.
      f.repo.releaseClaimsByGeneration("gen-retiring");
      await Promise.resolve();
      expect(logged).toHaveBeenCalledTimes(1);
      expect(f.events.outcomeSeq("run-a")).toBeNull();
      expect((await frames(await f.get("run-a"), 10, 200)).map(shown)).toEqual([["run.state", "1"], ["session.update", "2"]]);
      // The same seat claims the row again: only the claim's time says the old run is over.
      f.db.exec("DROP TRIGGER no_ending");
      f.repo.claim({ qitemId: "qitem-a", destinationSession: SEAT });
      expect(f.events.outcomeSeq("run-a")).toBe(4);
    } finally { logged.mockRestore(); }
  });

  it("a run that can't be ended when the daemon starts stops neither the daemon nor the ending of the others", async () => {
    const f = fixture({}, { hearsRows: false });
    for (const name of ["a", "b"]) {
      await f.claimed(`qitem-${name}`);
      await f.post(`run-${name}`, { qitemId: `qitem-${name}`, events: [state(1, "started")] });
    }
    f.db.prepare("UPDATE queue_items SET state = 'pending', claimed_at = NULL").run();
    const read = f.repo.getById.bind(f.repo);
    vi.spyOn(f.repo, "getById").mockImplementation((id) => { if (id === "qitem-a") throw new Error("unreadable row"); return read(id); });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const restarted = new ExecRunEvents(f.db, f.repo, {});
      expect([restarted.outcomeSeq("run-a"), restarted.outcomeSeq("run-b")]).toEqual([null, 3]);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally { logged.mockRestore(); }
  });

  it("keeps the bounds when it adds the outcome: a full run trims to make room, and keeps the outcome", async () => {
    const f = fixture({ maxEvents: 3 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2), state(3, "running")] });
    f.repo.unclaim("qitem-a", SEAT, "test");
    const kept = f.db.prepare("SELECT seq, type FROM exec_run_events WHERE run_id = 'run-a' ORDER BY seq").all() as Array<{ seq: number; type: string }>;
    expect(kept.length).toBeLessThanOrEqual(3);
    expect(kept.at(-1)).toEqual({ seq: 5, type: "run.outcome" });
    expect(f.db.prepare("SELECT from_seq, to_seq, reason FROM exec_run_gaps WHERE run_id = 'run-a' AND reason = 'trimmed'").all()).toEqual([{ from_seq: 2, to_seq: 2, reason: "trimmed" }]);
  });

  it("leaves a run alone while its row stays claimed by it: a runtime switch, or no change at all", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
    f.db.prepare("UPDATE queue_items SET claimed_by_generation_uuid = 'successor-gen' WHERE qitem_id = 'qitem-a'").run();
    await f.repo.update({ qitemId: "qitem-a", actorSession: SEAT, transitionNote: "a note on the row" } as never);
    expect(f.events.outcomeSeq("run-a")).toBeNull();
  });

  it("adds nothing to a run that reported its outcome, when its row is closed after", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), { seq: 2, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
    await f.repo.update({ qitemId: "qitem-a", actorSession: SEAT, state: "done", closureReason: "no-follow-on", transitionNote: "test" } as never);
    expect(f.db.prepare("SELECT seq FROM exec_run_events WHERE run_id = 'run-a' ORDER BY seq").all()).toEqual([{ seq: 1 }, { seq: 2 }]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM exec_run_gaps WHERE run_id = 'run-a'").get()).toEqual({ n: 0 });
  });

  it("ends a run whose row was released while the daemon was down, when the daemon starts", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
    // Released with nothing listening: a store built after it (a daemon start) ends the run.
    f.db.prepare("UPDATE queue_items SET state = 'pending', claimed_at = NULL WHERE qitem_id = 'qitem-a'").run();
    const restarted = new ExecRunEvents(f.db, f.repo, {});
    expect(restarted.outcomeSeq("run-a")).toBe(3);
  });
});

describe("exec run events: the issue's data shape", () => {
  it("each event's data carries its runId and at, and run.state's its qitemId, as the issue's table has them", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2)] });
    const replayed = await frames(await f.get("run-a", "?replay=all"), 2);
    expect(replayed[0]!.data).toEqual({ runId: "run-a", qitemId: "qitem-a", state: "started", at: NOW });
    expect(replayed[1]!.data).toMatchObject({ runId: "run-a", at: NOW, update: { sessionUpdate: "agent_message_chunk" } });
  });

  it("marks a cut event truncated in its data, and only then", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [update(1, "x".repeat(70 * 1024)), update(2)] });
    const replayed = await frames(await f.get("run-a"), 2);
    expect(replayed[0]!.data).toMatchObject({ runId: "run-a", truncated: true });
    expect(replayed[1]!.data).not.toHaveProperty("truncated");
  });
});

describe("exec run events: an event's own fields are the daemon's", () => {
  it("never lets an event's data name another run, row or time: dropped at ingest, and set last when served", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [{ seq: 1, type: "run.state", at: NOW, data: { state: "started", runId: "run-other", qitemId: "qitem-other", at: "1999-01-01T00:00:00.000Z" } }] });
    expect(JSON.parse((f.db.prepare("SELECT data_json FROM exec_run_events WHERE run_id = 'run-a'").get() as { data_json: string }).data_json)).toEqual({ state: "started" });
    expect((await frames(await f.get("run-a"), 1))[0]!.data).toEqual({ runId: "run-a", qitemId: "qitem-a", state: "started", at: NOW });
  });
});

describe("exec run events: the bounds are totals over every type", () => {
  const ask = (seq: number, pad = "") => ({ seq, type: "permission.requested", at: NOW,
    data: { requestId: seq, toolCall: { title: `tool ${seq}${pad}` }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], permissionQitemId: `qitem-ask-${seq}` } });
  const answer = (seq: number) => ({ seq, type: "permission.answered", at: NOW, data: { requestId: seq - 1, optionId: "allow", outcome: "selected", permissionQitemId: `qitem-ask-${seq - 1}` } });
  const outcome = (seq: number) => ({ seq, type: "run.outcome", at: NOW, data: { outcome: "completed" } });
  const stored = (f: ReturnType<typeof fixture>) => (f.db.prepare("SELECT seq FROM exec_run_events WHERE run_id = 'run-a' ORDER BY seq").all() as Array<{ seq: number }>).map((r) => r.seq);
  const bytes = (f: ReturnType<typeof fixture>) => (f.db.prepare("SELECT SUM(LENGTH(CAST(data_json AS BLOB))) AS b FROM exec_run_events WHERE run_id = 'run-a'").get() as { b: number }).b;

  it("a permission-heavy run stays within the event total: updates go first, then the oldest other events, never the outcome", async () => {
    const f = fixture({ maxEvents: 4 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2), ask(3), answer(4), ask(5), answer(6), ask(7), answer(8), outcome(9)] });
    // The newest permission history and the outcome are what's kept.
    expect(stored(f)).toEqual([6, 7, 8, 9]);
    const replayed = await frames(await f.get("run-a"), 10, 1500);
    expect(replayed.map((e) => e.event === "gap" ? `gap ${e.data.fromSeq}-${e.data.toSeq} ${e.data.reason}` : e.id))
      .toEqual(["gap 1-5 trimmed", "6", "7", "8", "9"]);
  });

  it("keeps permission history over the run's states: a later state goes before an earlier ask and its answer", async () => {
    const f = fixture({ maxEvents: 3 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), ask(2), answer(3), state(4, "finished"), outcome(5)] });
    expect(stored(f)).toEqual([2, 3, 5]);
  });

  it("a run of only states and its outcome stays within the event total", async () => {
    const f = fixture({ maxEvents: 2 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "requested"), state(2, "started"), state(3, "finished"), outcome(4)] });
    expect(stored(f)).toEqual([3, 4]);
    // A later batch keeps the total too, and joins what it trims to the gap before it.
    expect(f.db.prepare("SELECT from_seq, to_seq, reason FROM exec_run_gaps WHERE run_id = 'run-a'").all()).toEqual([{ from_seq: 1, to_seq: 2, reason: "trimmed" }]);
  });

  it("a permission-heavy run stays within the byte total, keeping its outcome", async () => {
    const f = fixture({ maxBytes: 2_000 }); await f.claimed("qitem-a");
    const events = [state(1, "started")];
    for (let seq = 2; seq <= 20; seq += 2) events.push(ask(seq, "x".repeat(300)) as never, answer(seq + 1) as never);
    events.push(outcome(22) as never);
    await f.post("run-a", { qitemId: "qitem-a", events });
    expect(bytes(f)).toBeLessThanOrEqual(2_000);
    expect(stored(f).at(-1)).toBe(22);
    expect(stored(f).at(-2)).toBe(21);
    // Everything not kept is reported trimmed: kept and gaps cover every number.
    const gaps = f.db.prepare("SELECT from_seq, to_seq FROM exec_run_gaps WHERE run_id = 'run-a' AND reason = 'trimmed'").all() as Array<{ from_seq: number; to_seq: number }>;
    const covered = new Set(stored(f));
    for (const g of gaps) for (let seq = g.from_seq; seq <= g.to_seq; seq += 1) covered.add(seq);
    expect([...covered].sort((a, b) => a - b)).toEqual(Array.from({ length: 22 }, (_, i) => i + 1).filter((seq) => seq !== 0));
  });
});

describe("exec run events: the first run.outcome ends the run, in a batch too", () => {
  const outcome = (seq: number, pad = "") => ({ seq, type: "run.outcome", at: NOW, data: { outcome: "completed", ...(pad ? { usage: { note: pad } } : {}) } });
  const stored = (f: ReturnType<typeof fixture>) => f.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(data_json AS BLOB))), 0) AS bytes FROM exec_run_events WHERE run_id = 'run-a'").get() as { n: number; bytes: number };

  it("keeps one outcome of a batch of 5,001, so the event total holds on the default bounds", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    const response = await f.post("run-a", { qitemId: "qitem-a", events: Array.from({ length: 5_001 }, (_, i) => outcome(i + 1)) });
    expect(response.status).toBe(200);
    expect(stored(f).n).toBe(1);
    expect(f.events.run("run-a")!.lastSeq).toBe(1);
  });

  it("keeps one outcome of 130 near the size cap, so the byte total holds on the default bounds", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: Array.from({ length: 130 }, (_, i) => outcome(i + 1, "x".repeat(64 * 1024 - 200))) });
    expect(stored(f).n).toBe(1);
    expect(stored(f).bytes).toBeLessThanOrEqual(64 * 1024);
  });

  it("drops what a batch carries after its outcome: nothing past the end is stored, counted or reported", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), outcome(2), update(3), update(4)], lost: [{ fromSeq: 5, toSeq: 6 }] });
    expect(f.db.prepare("SELECT seq, type FROM exec_run_events WHERE run_id = 'run-a' ORDER BY seq").all()).toEqual([{ seq: 1, type: "run.state" }, { seq: 2, type: "run.outcome" }]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM exec_run_gaps WHERE run_id = 'run-a'").get()).toEqual({ n: 0 });
    expect(f.events.run("run-a")!.lastSeq).toBe(2);
    // And a later batch past it is refused, as before.
    expect(await (await f.post("run-a", { qitemId: "qitem-a", events: [update(3)] })).json()).toMatchObject({ code: "run_ended" });
  });
});

describe("exec run events: a lost range is what isn't already kept", () => {
  const gaps = (f: ReturnType<typeof fixture>) => f.db.prepare("SELECT from_seq, to_seq, reason FROM exec_run_gaps WHERE run_id = 'run-a' ORDER BY from_seq").all();

  it("never reports a stored event as lost, so trimming it later still works", async () => {
    const f = fixture({ maxEvents: 3 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2), state(3, "running")] });
    // The reporter dropped 2 while it was in flight, then reported it lost; the daemon already has it.
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [], lost: [{ fromSeq: 2, toSeq: 2 }] })).status).toBe(200);
    expect(gaps(f)).toEqual([]);
    // Over the bound, 2 is trimmed: one trimmed gap, and the batch is taken.
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [update(4)] })).status).toBe(200);
    expect(gaps(f)).toEqual([{ from_seq: 2, to_seq: 2, reason: "trimmed" }]);
  });

  it("records what a retry's longer range adds past what's kept", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [update(4), update(5), update(6)], lost: [{ fromSeq: 1, toSeq: 3 }] });
    // The acknowledgement was lost; meanwhile 7 and 8 overflowed, so the retry's range grew to 1-8.
    await f.post("run-a", { qitemId: "qitem-a", events: [update(9)], lost: [{ fromSeq: 1, toSeq: 8 }] });
    expect(gaps(f)).toEqual([{ from_seq: 1, to_seq: 3, reason: "not-received" }, { from_seq: 7, to_seq: 8, reason: "not-received" }]);
    const replayed = await frames(await f.get("run-a"), 10, 1500);
    expect(replayed.map((e) => e.event === "gap" ? `gap ${e.data.fromSeq}-${e.data.toSeq}` : e.id)).toEqual(["gap 1-3", "4", "5", "6", "gap 7-8", "9"]);
  });
});

describe("exec run events: what arrives after an erasure stays erased", () => {
  const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }];
  it("refuses a first batch for a row that was scrubbed while claimed, and keeps nothing", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-a", action: "scrub" }] }, apply: true, nowIso: NOW });
    const late = await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2)] });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ code: "run_erased" });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM exec_run_events").get()).toEqual({ n: 0 });
    expect(f.events.run("run-a") ?? null).toBeNull();
  });

  for (const action of ["scrub", "delete"] as const) {
    it(`stores a permission event that arrives after its permission row was erased (${action}) without its tool call or options`, async () => {
      const f = fixture(); await f.claimed("qitem-a");
      await f.repo.create({ qitemId: "qitem-ask", sourceSession: SEAT, destinationSession: OTHER, body: "Synthetic ask", nudge: false });
      await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
      await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-ask", action }] }, apply: true, nowIso: NOW });
      await f.post("run-a", { qitemId: "qitem-a", events: [{ seq: 2, type: "permission.requested", at: NOW,
        data: { requestId: 7, toolCall: { title: "secret tool" }, options, permissionQitemId: "qitem-ask" } }] });
      const stored = JSON.parse((f.db.prepare("SELECT data_json FROM exec_run_events WHERE run_id = 'run-a' AND seq = 2").get() as { data_json: string }).data_json);
      expect(stored).toEqual({ requestId: 7, permissionQitemId: "qitem-ask" });
    });
  }
});

describe("exec run events: one outcome, last, whatever order batches come in", () => {
  const outcome = (seq: number, value = "completed") => ({ seq, type: "run.outcome", at: NOW, data: { outcome: value } });
  const served = async (f: ReturnType<typeof fixture>) => (await frames(await f.get("run-a"), 200, 1500))
    .map((e) => e.event === "gap" ? `gap ${e.data.fromSeq}-${e.data.toSeq} ${e.data.reason}` : `${e.id} ${e.data.outcome ?? e.event}`);

  it("takes no second outcome numbered before the first: the number it skipped is already a gap", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), outcome(3)] });
    const late = await f.post("run-a", { qitemId: "qitem-a", events: [outcome(2, "failed")] });
    expect([late.status, await late.json()]).toMatchObject([200, { accepted: 0, lastSeq: 3 }]);
    expect(await served(f)).toEqual(["1 run.state", "gap 2-2 not-received", "3 completed"]);
  });

  it("a reader already on the stream hears of the skipped number before the outcome", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
    const reading = frames(await f.get("run-a"), 10, 1500);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await f.post("run-a", { qitemId: "qitem-a", events: [outcome(4)] });
    expect((await reading).map((e) => e.id ?? `${e.data.fromSeq}-${e.data.toSeq}`)).toEqual(["1", "2-3", "4"]);
  });

  it("refuses an outcome numbered before what the run already has, so nothing stored is ever hidden behind it", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(3), update(4)] });
    for (const seq of [2, 3]) {
      const early = await f.post("run-a", { qitemId: "qitem-a", events: [outcome(seq)] });
      expect([early.status, await early.json()]).toMatchObject([409, { code: "outcome_not_last" }]);
    }
    expect(f.events.outcomeSeq("run-a")).toBeNull();
    expect(f.db.prepare("SELECT ended_at FROM exec_runs WHERE run_id = 'run-a'").get()).toEqual({ ended_at: null });
    // The run goes on, and its real outcome ends it.
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [outcome(5)] })).status).toBe(200);
    expect(await served(f)).toEqual(["1 run.state", "gap 2-2 not-received", "3 session.update", "4 session.update", "5 completed"]);
  });

  it("refuses an outcome whose number was already reported lost", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")], lost: [{ fromSeq: 2, toSeq: 4 }] });
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [outcome(3)] })).status).toBe(409);
    expect(f.db.prepare("SELECT ended_at FROM exec_runs WHERE run_id = 'run-a'").get()).toEqual({ ended_at: null });
  });

  for (const first of ["event", "outcome"] as const) {
    it(`an event and the outcome with one number, the ${first} first: the outcome is kept, and the run has ended`, async () => {
      const f = fixture(); await f.claimed("qitem-a");
      const both = [update(2), outcome(2)];
      await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), ...(first === "event" ? both : both.reverse())] });
      expect(await served(f)).toEqual(["1 run.state", "2 completed"]);
      expect(f.events.outcomeSeq("run-a")).toBe(2);
    });
  }

  it("refuses numbers past the ceiling, and a run that reached it still gets its ending from the daemon", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    const past = EXEC_RUN_MAX_SEQ + 1;
    for (const body of [{ events: [update(past)] }, { events: [], lost: [{ fromSeq: 1, toSeq: past }] }, { events: [], lost: [{ fromSeq: 1, toSeq: Number.MAX_SAFE_INTEGER }] }]) {
      const refused = await f.post("run-a", { qitemId: "qitem-a", ...body });
      expect([refused.status, await refused.json()]).toMatchObject([400, { code: "invalid_batch" }]);
    }
    expect((await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")], lost: [{ fromSeq: 2, toSeq: EXEC_RUN_MAX_SEQ }] })).status).toBe(200);
    f.repo.unclaim("qitem-a", SEAT, "test");
    expect(await served(f)).toEqual(["1 run.state", `gap 2-${past} not-received`, `${past + 1} unknown`]);
  });

  it("answers a retry of the batch that ended the run as taken, and changes nothing", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    const last = { qitemId: "qitem-a", events: [state(1, "started"), outcome(3)], lost: [{ fromSeq: 2, toSeq: 2 }] };
    await f.post("run-a", last);
    const before = await served(f);
    expect((await f.post("run-a", last)).status).toBe(200);
    expect(await served(f)).toEqual(before);
  });

  it("a run the daemon ends reports what never arrived before it, too", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(4)] });
    f.repo.unclaim("qitem-a", SEAT, "test");
    expect(await served(f)).toEqual(["1 run.state", "gap 2-3 not-received", "4 session.update", "gap 5-5 not-received", "6 unknown"]);
  });

  it("holds in any order of events, outcomes and lost ranges: one outcome, last, every number told once and with its reason, and no more gaps than kept events and one", async () => {
    // A small repeatable generator, so a failure names its seed.
    const random = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    let endedRuns = 0, sharedNumbers = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed), pick = (n: number) => 1 + Math.floor(next() * n);
      const f = fixture({ maxEvents: 6 }); await f.claimed("qitem-a");
      let ended: number | null = null;
      let items: ExecRunItem[] = [];
      const range = (item: ExecRunItem) => item.kind === "event" ? [item.event.seq, item.event.seq] as const : [item.gap.fromSeq, item.gap.toSeq] as const;
      // Every number the run ever kept, by this test's own account: what a gap's reason is checked against.
      const everKept = new Set<number>();
      for (let batch = 0; batch < 25; batch++) {
        const seqs = Array.from({ length: pick(4) }, () => pick(8 + batch * 3));
        const events: Array<{ seq: number; type: string; at: string; data: Record<string, unknown> }> =
          seqs.map((seq) => next() < 0.5 ? update(seq) : state(seq, "running"));
        if (next() < 0.15) {
          // An outcome among them, half the time with the number of one of them.
          const shared = next() < 0.5;
          events.splice(pick(events.length + 1) - 1, 0, outcome(shared ? seqs[0]! : Math.max(...seqs) + pick(3), `o${batch}`));
          if (shared) sharedNumbers += 1;
        }
        const from = pick(8 + batch * 3);
        const lost = next() < 0.2 ? [{ fromSeq: from, toSeq: from + pick(3) - 1 }] : [];
        const toldBefore = items.map(range);
        const response = await f.post("run-a", { qitemId: "qitem-a", events, lost });
        if (response.status === 200 && ended === null) {
          const end = Math.min(...events.filter((e) => e.type === "run.outcome").map((e) => e.seq));
          for (const { seq } of events) if (seq <= end && !toldBefore.some(([a, b]) => seq >= a && seq <= b)) everKept.add(seq);
        }
        const at = f.events.outcomeSeq("run-a");
        if (ended !== null) expect(at, `seed ${seed}`).toBe(ended);
        else if (at !== null) endedRuns += 1;
        ended = at;
        // Retention counts from here, so it's set with the outcome and never without it.
        const { ended_at } = f.db.prepare("SELECT ended_at FROM exec_runs WHERE run_id = 'run-a'").get() as { ended_at: string | null };
        expect(ended_at !== null, `seed ${seed}`).toBe(ended !== null);
        items = [];
        for (let item = f.events.next("run-a", 0); item; item = f.events.next("run-a", range(item)[1])) items.push(item);
        const outcomes = items.filter((i) => i.kind === "event" && i.event.type === "run.outcome");
        const gaps = items.flatMap((i) => i.kind === "gap" ? [i.gap] : []);
        expect(outcomes.length, `seed ${seed}`).toBeLessThanOrEqual(1);
        expect(gaps.length, `seed ${seed}`).toBeLessThanOrEqual(items.length - gaps.length + 1);
        for (const gap of gaps) {
          const numbers = Array.from({ length: gap.toSeq - gap.fromSeq + 1 }, (_, i) => gap.fromSeq + i);
          const trimmed = numbers.filter((n) => everKept.has(n)).length;
          expect(gap.reason, `seed ${seed}, batch ${batch}, ${gap.fromSeq}-${gap.toSeq}`).toBe(trimmed === 0 ? "not-received" : trimmed === numbers.length ? "trimmed" : "mixed");
        }
        // In order, and no number told twice; once ended, every number up to the outcome is told.
        let told = 0;
        for (const [first, last] of items.map(range)) {
          expect(first, `seed ${seed}`).toBeGreaterThan(told);
          if (ended !== null) expect(first, `seed ${seed}`).toBe(told + 1);
          told = last;
        }
        if (ended !== null) expect(told, `seed ${seed}`).toBe(ended);
      }
    }
    // The orders did meet what they're for.
    expect(endedRuns).toBeGreaterThan(10);
    expect(sharedNumbers).toBeGreaterThan(10);
  });
});

describe("exec run events: gap records stay bounded", () => {
  const ask = (seq: number) => ({ seq, type: "permission.requested", at: NOW, data: { requestId: seq } });
  const gaps = (f: ReturnType<typeof fixture>) => f.db.prepare("SELECT from_seq, to_seq, reason FROM exec_run_gaps WHERE run_id = 'run-a' ORDER BY from_seq").all() as Array<{ from_seq: number; to_seq: number; reason: string }>;
  const kept = (f: ReturnType<typeof fixture>) => (f.db.prepare("SELECT COUNT(*) AS n FROM exec_run_events WHERE run_id = 'run-a'").get() as { n: number }).n;

  it("a run alternating between updates and permission requests keeps no more gaps than kept events and one", async () => {
    const f = fixture({ maxEvents: 50 }); await f.claimed("qitem-a");
    for (let from = 1; from <= 1_000; from += 100) {
      await f.post("run-a", { qitemId: "qitem-a", events: Array.from({ length: 100 }, (_, i) => (from + i) % 2 ? update(from + i) : ask(from + i)) });
    }
    expect(kept(f)).toBe(50);
    expect(gaps(f).length).toBeLessThanOrEqual(51);
    expect(gaps(f)[0]).toEqual({ from_seq: 1, to_seq: 901, reason: "trimmed" });
  });

  it("a trimmed event joins the gap on either side; joined with a lost one it reads mixed, and stays so", async () => {
    const f = fixture({ maxEvents: 3 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2), update(4)], lost: [{ fromSeq: 3, toSeq: 3 }] });
    expect(gaps(f)).toEqual([{ from_seq: 3, to_seq: 3, reason: "not-received" }]);
    await f.post("run-a", { qitemId: "qitem-a", events: [state(5, "running"), state(6, "running")] });
    expect(gaps(f)).toEqual([{ from_seq: 2, to_seq: 4, reason: "mixed" }]);
    // Over the bound again: 7, then 1, which joins the mixed gap.
    await f.post("run-a", { qitemId: "qitem-a", events: [update(7), state(8, "running")] });
    expect(gaps(f)).toEqual([{ from_seq: 1, to_seq: 4, reason: "mixed" }, { from_seq: 7, to_seq: 7, reason: "trimmed" }]);
  });

  it("numbers never told, between two trimmed events, count as not received", async () => {
    const f = fixture({ maxEvents: 3 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2), update(5)] });
    await f.post("run-a", { qitemId: "qitem-a", events: [state(6, "running"), state(7, "running")] });
    expect(gaps(f)).toEqual([{ from_seq: 2, to_seq: 5, reason: "mixed" }]);
  });

  it("events trimmed together, with trimmed gaps between them, are one trimmed gap: nothing was lost", async () => {
    const f = fixture({ maxEvents: 5 }); await f.claimed("qitem-a");
    // 2 and 4 go first, each a gap of its own; then 1, 3 and 5 at once.
    await f.post("run-a", { qitemId: "qitem-a", events: [ask(1), update(2), ask(3), update(4), ask(5), ask(6), ask(7)] });
    expect(gaps(f)).toEqual([{ from_seq: 2, to_seq: 2, reason: "trimmed" }, { from_seq: 4, to_seq: 4, reason: "trimmed" }]);
    await f.post("run-a", { qitemId: "qitem-a", events: [ask(8), ask(9), ask(10)] });
    expect(gaps(f)).toEqual([{ from_seq: 1, to_seq: 5, reason: "trimmed" }]);
  });

  it("lost ranges reported one at a time join, with no kept event between them", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    for (let seq = 1; seq <= 200; seq += 2) await f.post("run-a", { qitemId: "qitem-a", events: [], lost: [{ fromSeq: seq, toSeq: seq }] });
    expect(gaps(f)).toEqual([{ from_seq: 1, to_seq: 199, reason: "not-received" }]);
  });
});

describe("exec run events: who may read a run directly", () => {
  it("a client on this machine; another machine, a relay or a proxy is refused, the same whether or not the run exists", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "running")] });
    for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect((await frames(await f.get("run-a", "", {}, undefined, peer), 1)).map((e) => e.id), peer).toEqual(["1"]);
    }
    const refused = async (runId: string, headers: Record<string, string>, peer?: string) => {
      const response = await f.get(runId, "", headers, undefined, peer);
      return { status: response.status, body: await response.json() };
    };
    const another = await refused("run-a", {}, "192.0.2.9");
    expect(another).toMatchObject({ status: 403, body: { ok: false, code: "exec_run_local_client_required" } });
    expect(await refused("run-never", {}, "192.0.2.9")).toEqual(another);
    expect(await refused("run-a", { "X-Forwarded-For": "192.0.2.9" })).toEqual(another);
    expect(await refused("run-a", { "X-OpenRig-Relay": "1" })).toEqual(another);
  });
});

describe("exec run events: a run is under the claim its connector took", () => {
  it("refuses a first report that comes after its row was released and claimed again by the same seat, and keeps nothing", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    const taken = f.repo.getById("qitem-a")!.claimedAt;
    f.repo.unclaim("qitem-a", SEAT, "test");
    await new Promise((resolve) => setTimeout(resolve, 5));
    f.repo.claim({ qitemId: "qitem-a", destinationSession: SEAT });
    const late = await f.post("run-old", { qitemId: "qitem-a", claimedAt: taken, events: [state(1, "started"), update(2)] });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ ok: false, code: "claim_changed" });
    expect(f.events.run("run-old")).toBeNull();
    // The new claim's own run is taken.
    expect((await f.post("run-new", { qitemId: "qitem-a", events: [state(1, "started")] })).status).toBe(200);
  });

  it("refuses a report that doesn't say which claim it's under", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    const unsaid = await f.post("run-a", { qitemId: "qitem-a", claimedAt: undefined, events: [state(1, "started")] });
    expect(unsaid.status).toBe(400);
    expect(await unsaid.json()).toMatchObject({ code: "invalid_batch" });
  });

  it("ends a run whose row is moved to another seat under the same id, at once", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
    const live = frames(await f.get("run-a", "?replay=none"), 10, 1500);
    await new Promise((resolve) => setTimeout(resolve, 30));
    f.repo.routeToFallback("qitem-a", OTHER, "the seat is gone");
    expect((await live).map((e) => [e.event, e.data.outcome ?? e.data.reason])).toEqual([["gap", "not-received"], ["run.outcome", "unknown"]]);
  });

  it("ends a run whose row is parked, at once: the daemon can't tell whether its agent works on", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.repo.create({ qitemId: "qitem-blocker", sourceSession: SEAT, destinationSession: OTHER, body: "Synthetic blocker", nudge: false });
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
    const live = frames(await f.get("run-a", "?replay=none"), 10, 1500);
    await new Promise((resolve) => setTimeout(resolve, 30));
    f.repo.update({ qitemId: "qitem-a", actorSession: SEAT, state: "blocked", blockedOn: "qitem-blocker" });
    expect((await live).map((e) => [e.event, e.data.outcome ?? e.data.reason])).toEqual([["gap", "not-received"], ["run.outcome", "unknown"]]);
  });
});

describe("exec run events: a reader slower than the run", () => {
  const ask = (seq: number) => ({ seq, type: "permission.requested", at: NOW, data: { requestId: 7, permissionQitemId: "qitem-ask",
    toolCall: { title: "secret tool" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
  /** A reader that takes frames only when told to. The connection holds two ahead of it. */
  const reading: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
  // Before the database closes: a reader left open keeps its stream, with its subscription and timer.
  afterEach(async () => { await Promise.all(reading.splice(0).map((reader) => reader.cancel().catch(() => {}))); });
  function slow(response: Response) {
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    reading.push(reader);
    return async (count: number) => {
      const out: Array<{ event: string; data: any }> = [];
      const deadline = Date.now() + 1000;
      while (out.length < count) {
        const next = await Promise.race([reader.read(), new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(1, deadline - Date.now())))]);
        if (!next || next.done) break;
        const text = decoder.decode(next.value);
        out.push({ event: /^event: (.*)$/m.exec(text)![1]!, data: JSON.parse(/^data: (.*)$/m.exec(text)![1]!) });
      }
      return out;
    };
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

  for (const [how, query, before, after] of [
    ["in a replay", "?replay=all", [state(1, "started"), update(2), update(3), update(4), ask(5)], []],
    ["live", "?replay=none", [state(1, "started")], [update(2), update(3), update(4), ask(5)]],
  ] as const) {
    for (const action of ["scrub", "delete"] as const) {
      it(`isn't sent the tool call of a permission row erased (${action}) before it got there, ${how}`, async () => {
        const f = fixture(); await f.claimed("qitem-a");
        await f.repo.create({ qitemId: "qitem-ask", sourceSession: SEAT, destinationSession: OTHER, body: "Synthetic ask", nudge: false });
        await f.post("run-a", { qitemId: "qitem-a", events: [...before] });
        const take = slow(await f.get("run-a", query));
        await settled();
        if (after.length > 0) await f.post("run-a", { qitemId: "qitem-a", events: [...after] });
        await settled();
        await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-ask", action }] }, apply: true, nowIso: NOW });
        const sent = await take(before.length + after.length - (after.length > 0 ? 1 : 0));
        const permission = sent.find((e) => e.event === "permission.requested")!;
        expect(permission.data).toEqual({ runId: "run-a", at: NOW, requestId: 7, permissionQitemId: "qitem-ask" });
      });
    }
  }

  for (const [how, taken] of [["still in its replay", 0], ["between its replay and live events", 4]] as const) {
    it(`gets no more of a run erased while it's ${how}, only that it was erased`, async () => {
      const f = fixture(); await f.claimed("qitem-a");
      await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2), update(3)] });
      const take = slow(await f.get("run-a"));
      await settled();
      await f.post("run-a", { qitemId: "qitem-a", events: [4, 5, 6, 7, 8, 9].map((seq) => update(seq)) });
      expect((await take(taken)).length).toBe(taken);
      await settled();
      await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-a", action: "scrub" }] }, apply: true, nowIso: NOW });
      const rest = await take(10);
      expect(rest.at(-1)).toMatchObject({ event: "gap", data: { reason: "erased" } });
      // Only what the connection already had when it was erased.
      expect(rest.length - 1).toBeLessThanOrEqual(2);
    });
  }

  it("costs the daemon no more than the run keeps: it gets what's left once it reads, with the rest as a gap", async () => {
    const f = fixture({ maxEvents: 5 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
    const take = slow(await f.get("run-a", "?replay=none"));
    await settled();
    for (let seq = 2; seq <= 60; seq++) {
      await f.post("run-a", { qitemId: "qitem-a", events: [update(seq)] });
      if (seq <= 3) await settled(); // the connection takes these two
    }
    await f.post("run-a", { qitemId: "qitem-a", events: [{ seq: 61, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
    await settled();
    const sent = await take(100);
    // The connection's two, then the run as it's kept: one gap, the last events, the outcome.
    expect(sent.map((e) => e.event === "gap" ? `${e.data.fromSeq}-${e.data.toSeq} ${e.data.reason}` : e.data.update?.content.text ?? e.event))
      .toEqual(["chunk 2", "chunk 3", "4-57 trimmed", "chunk 58", "chunk 59", "chunk 60", "run.outcome"]);
  });

  it("is told of what was trimmed while it was in the middle of a replay, never sent it", async () => {
    const f = fixture({ maxEvents: 6 }); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [1, 2, 3, 4, 5, 6].map((seq) => update(seq)) });
    const take = slow(await f.get("run-a"));
    await settled();
    // The connection has the first two; 3 to 6 still wait when 7 to 10 push them out.
    await f.post("run-a", { qitemId: "qitem-a", events: [state(7, "running"), state(8, "running"), state(9, "running"), { seq: 10, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
    const kept = (f.db.prepare("SELECT seq FROM exec_run_events WHERE run_id = 'run-a' ORDER BY seq").all() as Array<{ seq: number }>).map((r) => r.seq);
    expect(kept).toEqual([5, 6, 7, 8, 9, 10]);
    const sent = await take(100);
    expect(sent.map((e) => e.event === "gap" ? `${e.data.fromSeq}-${e.data.toSeq} ${e.data.reason}` : e.data.update?.content.text ?? e.event))
      .toEqual(["chunk 1", "chunk 2", "3-4 trimmed", "chunk 5", "chunk 6", "run.state", "run.state", "run.state", "run.outcome"]);
  });

  it("gets no more of a run the daily sweep removes while it's in its replay, and its stream ends", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [1, 2, 3, 4, 5].map((seq) => update(seq)).concat({ seq: 6, type: "run.outcome", at: NOW, data: { outcome: "completed" } } as never) });
    f.db.prepare("UPDATE exec_runs SET ended_at = ?").run(new Date(Date.parse(NOW) - 40 * 86_400_000).toISOString());
    let letGo = 0;
    const subscribe = f.events.subscribe.bind(f.events);
    vi.spyOn(f.events, "subscribe").mockImplementation((...args) => { const off = subscribe(...args); return () => { letGo += 1; off(); }; });
    const take = slow(await f.get("run-a"));
    await settled();
    expect((await runQueueRetentionSweep(f.db, { nowIso: NOW, execRunEventsRetentionDays: 30 })).execRunsDeleted).toBe(1);
    // Only what the connection already had when it was removed.
    expect((await take(100)).map((e) => e.data.update?.content.text)).toEqual(["chunk 1", "chunk 2"]);
    expect(letGo).toBeGreaterThan(0);
  });

  it("is told each number once, in order, when more is stored while it's behind and after a gap", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    const told = (sent: Array<{ event: string; data: any }>) => sent.map((e) => e.event === "gap" ? `${e.data.fromSeq}-${e.data.toSeq}` : e.data.update?.content.text ?? e.event);
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2), update(5)], lost: [{ fromSeq: 3, toSeq: 4 }] });
    const take = slow(await f.get("run-a"));
    await settled();
    // The connection has the first two; the gap and 5 still wait when this is stored.
    await f.post("run-a", { qitemId: "qitem-a", events: [update(6)], lost: [{ fromSeq: 7, toSeq: 8 }] });
    expect(told(await take(6))).toEqual(["run.state", "chunk 2", "3-4", "chunk 5", "chunk 6", "7-8"]);
    await settled();
    // The last thing it was sent is a gap: the next read starts after it.
    await f.post("run-a", { qitemId: "qitem-a", events: [update(9), { seq: 10, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
    expect(told(await take(10))).toEqual(["chunk 9", "run.outcome"]);
  });

  for (const how of ["its grant is revoked", "the run is erased"]) {
    it(`is let go at once when ${how}, though it takes nothing`, async () => {
      const f = fixture(); await f.claimed("qitem-a");
      await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started"), update(2), update(3), update(4), update(5)] });
      let may = true, letGo = 0;
      const subscribe = f.events.subscribe.bind(f.events);
      vi.spyOn(f.events, "subscribe").mockImplementation((...args) => { const off = subscribe(...args); return () => { letGo += 1; off(); }; });
      const app = new Hono(); app.get("/", (c) => streamRunEvents(c, f.events, "run-a", { allowed: () => may, tickMs: 10 }));
      const take = slow(await app.request("/"));
      await settled();
      expect(letGo).toBe(0);
      if (how === "the run is erased") await eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: "qitem-a", action: "scrub" }] }, apply: true, nowIso: NOW });
      else may = false;
      await expect.poll(() => letGo).toBeGreaterThan(0);
      // It never took anything until now: what the connection had, and for an erasure that it was erased.
      const rest = await take(10);
      expect(rest.slice(0, 2).map((e) => e.event)).toEqual(["run.state", "session.update"]);
      expect(rest.slice(2).map((e) => e.data.reason)).toEqual(how === "the run is erased" ? ["erased"] : []);
    });
  }

  it("an idle stream sends a comment now and then, and goes on after it", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
    const app = new Hono(); app.get("/", (c) => streamRunEvents(c, f.events, "run-a", { tickMs: 10 }));
    const reader = (await app.request("/?replay=none")).body!.getReader();
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await read()).toBe(": keepalive\n\n");
    await f.post("run-a", { qitemId: "qitem-a", events: [update(2)] });
    let next = await read();
    while (next.startsWith(":")) next = await read();
    expect(next).toContain("id: 2");
    await reader.cancel();
  });

  it("a HEAD opens no stream, since nothing would ever read it", async () => {
    const f = fixture(); await f.claimed("qitem-a");
    await f.post("run-a", { qitemId: "qitem-a", events: [state(1, "started")] });
    const subscribe = vi.spyOn(f.events, "subscribe");
    const head = (runId: string) => f.request(`/api/exec/runs/${runId}/events`, { method: "HEAD" }, from("127.0.0.1"));
    expect([(await head("run-a")).status, (await head("run-never")).status]).toEqual([200, 404]);
    expect(subscribe).not.toHaveBeenCalled();
  });
});

describe("exec run events: the sweep's batch size", () => {
  it("removes at most the sweep's batch of runs at a time", async () => {
    const f = fixture();
    for (const n of [1, 2, 3]) {
      await f.claimed(`qitem-${n}`);
      await f.post(`run-${n}`, { qitemId: `qitem-${n}`, events: [{ seq: 1, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
    }
    f.db.prepare("UPDATE exec_runs SET ended_at = ?").run(new Date(Date.parse(NOW) - 40 * 86_400_000).toISOString());
    const summary = await runQueueRetentionSweep(f.db, { nowIso: NOW, execRunEventsRetentionDays: 30, batchSize: 1, maxBatchesPerTable: 2 });
    expect(summary.execRunsDeleted).toBe(2);
  });
});

describe("exec run events: the setting the sweep uses", () => {
  // 40 days ago and 20 days ago, by the real clock: the scheduler takes none.
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  for (const [setting, left] of [[30, ["run-20"]], [10, []], [60, ["run-20", "run-40"]], [0, ["run-20", "run-40"]], [undefined, ["run-20"]]] as const) {
    it(`retention.exec_run_events_days ${setting ?? "unset"} ${setting === 0 ? "keeps every run" : `leaves ${left.length} of 2`}`, async () => {
      const f = fixture();
      for (const days of [20, 40]) {
        await f.claimed(`qitem-${days}`);
        await f.post(`run-${days}`, { qitemId: `qitem-${days}`, events: [{ seq: 1, type: "run.outcome", at: NOW, data: { outcome: "completed" } }] });
        f.db.prepare("UPDATE exec_runs SET ended_at = ? WHERE run_id = ?").run(ago(days), `run-${days}`);
      }
      const values: Record<string, unknown> = { "retention.enabled": true, "retention.exec_run_events_days": setting };
      let sweeps = 0;
      const handle = startQueueRetentionScheduler({ rigRepo: { db: f.db }, settingsStore: { resolveOne: (key: string) => {
        if (key === "retention.exec_run_events_days") sweeps += 1;
        return { value: values[key] };
      } } });
      try {
        await expect.poll(() => (f.db.prepare("SELECT run_id FROM exec_runs ORDER BY run_id").all() as Array<{ run_id: string }>).map((r) => r.run_id), { timeout: 5000 }).toEqual(left);
        // Nothing more goes later, either.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect((f.db.prepare("SELECT run_id FROM exec_runs ORDER BY run_id").all() as Array<{ run_id: string }>).map((r) => r.run_id)).toEqual(left);
        expect(sweeps).toBe(1);
      } finally {
        if (handle) clearInterval(handle);
      }
    });
  }
});
