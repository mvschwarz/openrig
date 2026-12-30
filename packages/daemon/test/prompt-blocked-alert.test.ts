import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { makeParkedOwnerConsumerPolicy, makeRigAnchor, PARKED_OWNER_POLICY_NAME, REFUSED_PREFIX, RESERVE_PREFIX } from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import { WatchdogHistoryLog, type WatchdogHistoryEntry } from "../src/domain/watchdog-history-log.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { tmuxAttachCommand } from "../src/adapters/tmux-server.js";
import { makeKernelHookReviewReader } from "../src/domain/kernel-hook-review.js";
import { verifyCodexPaneProcess, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { runWakeLadderTick, queueRecoveryOwnsWake, classifyPromptAfterRefusal } from "../src/domain/queue-wake-ladder.js";
import { makeOperatorDeliveryEngine } from "../src/domain/gateway/operator-delivery-engine.js";
import { buildSlackGatewayWire } from "../src/domain/gateway/slack/slack-subsystem.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/domain/gateway/slack/config.js";
import { DispatchBuffer } from "../src/domain/gateway/dispatch-buffer.js";
import { SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { OUTBOUND_OP } from "../src/domain/gateway/slack/outbound-driver.js";
import type { LoadResult } from "../src/domain/gateway/human-registry.js";
import { GatewayDispatcher } from "../src/domain/gateway/dispatcher.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { NO_HUMAN_CONFIGURED, resolveSlackHandle } from "../src/domain/gateway/human-registry.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const seat = "worker@fixture";
const registry = { ok: true as const, entities: [{
  entityId: "human-owner", class: "human" as const, displayName: "Owner", address: "human-owner@external",
  connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UFIXTURE" }],
  prefs: { deliveryClass: "B" as const, availability: "available" as const },
}] };
// Nobody registered, in both shapes a read takes: an empty projection, and the registry's own refusal when nothing
// was ever projected, which is what a fresh install reads.
const nobodyRegistered: Array<[string, LoadResult]> = [
  ["an empty list", { ok: true, entities: [] }],
  ["the registry's nobody-registered refusal", { ok: false, error: NO_HUMAN_CONFIGURED, noHumans: true }],
];

// Real policy -> durable queue -> real ladder -> production operator port -> real
// gateway dispatcher/Slack formatter. Only the external HTTP sink is replaced.
// No daemon, tmux process, provider, or real human is involved.
describe("prompt-blocked outstanding work reaches the configured route", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let state: "blocked" | "clear" | "unknown";
  let episodeRows: string[];
  const acceptedAtSink: string[] = [];
  const wires: ReturnType<typeof buildSlackGatewayWire>[] = [];
  beforeEach(() => {
    state = "blocked"; episodeRows = []; acceptedAtSink.length = 0;
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    home = mkdtempSync(join(tmpdir(), "prompt-alert-"));
  });
  afterEach(() => { for (const w of wires.splice(0)) w.stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  function engine(posts: unknown[], registered: boolean | (() => LoadResult) = true, to?: string[], readiness = async () => ({ ready: true, reason: "fixture delivery ready" })) {
    const load = typeof registered === "function" ? registered : () => registered ? registry : { ok: true as const, entities: [] };
    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=fixture-only\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "CFIXTURE", secretsEnvFile: secrets }, home);
    const wire = buildSlackGatewayWire({ home, queueRepo: repo,
      registry: { loadHumanRegistry: load, resolveSlackHandle },
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe("https://slack.com/api/chat.postMessage");
        // Re-open the on-disk buffer at the real HTTP boundary. Acceptance is
        // persistence-before-send, not a stub's ok=true response.
        const pending = new DispatchBuffer(home).pending();
        expect(pending.length).toBeGreaterThan(0);
        acceptedAtSink.push(...pending.map(d => d.decisionId));
        posts.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true, ts: `1.${posts.length}` }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    wires.push(wire); wire.startServices?.();
    return makeOperatorDeliveryEngine({ home, queueRepo: repo, ...{ readiness },
      registry: { loadHumanRegistry: load },
      dispatch: (op, ref, payload, opts) => { to?.push(ref); return wire.dispatcher.dispatch(op, ref, payload, opts); },
    });
  }

  async function refusal(count = 1, deliveryReason = `Refused: '${seat}' is at an interactive prompt (target_needs_input). No text was sent.`) {
    for (let i = 0; i < count; i++) {
      const row = await repo.create({ sourceSession: "sender@fixture", destinationSession: seat, body: "finish the assigned work", summary: `assigned work ${i}`, nudge: false });
      repo.claim({ qitemId: row.qitemId, destinationSession: seat });
      episodeRows.push(row.qitemId);
    }
    episodeRows.sort();
    const row = repo.getById(episodeRows[0]!)!;
    const history: WatchdogHistoryEntry[] = [];
    const policy = makeParkedOwnerConsumerPolicy({
      diagnoseRig: () => ({ seats: [{ sessionName: seat, parked: true,
        activity: { value: "idle-at-prompt", needsInput: { count: 1, reason: "permission prompt" } },
        obligations: { items: episodeRows.map(qitemId => ({ qitemId, state: "in-progress", summary: "assigned work" })), held: [] },
      }] }),
      history: { listForJob: () => history, countForJob: () => history.length },
      rows: {
        listTransitions: id => repo.listTransitions(id),
        appendNote: (id, note) => { repo.update({ qitemId: id, actorSession: "watchdog@system", transitionNote: note }); return { ok: true }; },
        recordNudgeResult: (id, result) => repo.recordNudgeAttempt(id, result),
        listOpenIds: () => episodeRows,
        recoveryOwnsWake: id => queueRecoveryOwnsWake(db, repo.getById(id)),
      },
    });
    const job = { jobId: "fixture-job", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor("fixture") }, context: {} } as PolicyJob;
    const wake = await policy.evaluate(job);
    expect(wake.action).toBe("send");
    history.push({ historyId: "fixture-history", jobId: job.jobId, evaluatedAt: new Date().toISOString(), outcome: "sent", skipReason: null,
      deliveryTargetSession: seat, deliveryStatus: "failed", deliveryMessage: "wake", evaluationNotes: {
        ...wake.notes, deliveryReason,
      },
    });
    await policy.evaluate(job);
    if (deliveryReason.startsWith("Refused:")) {
      expect(repo.listTransitions(row.qitemId).some(t => t.transitionNote?.startsWith(REFUSED_PREFIX))).toBe(true);
      expect(repo.getById(row.qitemId)?.lastNudgeResult ?? "").not.toMatch(/^failed:/);
    }
    return repo.getById(row.qitemId)!;
  }


  it.each([false, true])("ordinary operator fallback retains its cross-rig carrier through readiness (consumedHop=%s)", async consumedHop => {
    const rigs = new RigRepository(db); rigs.createRig("fixture"); const carrierRig = rigs.createRig("carrier");
    const jobs = new WatchdogJobsRepository(db);
    const first = await repo.create({ sourceSession: "sender@carrier", destinationSession: "relay@carrier", body: "work", nudge: false,
      ...(consumedHop ? { tags: ["escalation-route:one-hop"] } : {}) });
    const { created: row } = await repo.handoff({ qitemId: first.qitemId, fromSession: "relay@carrier", toSession: seat, nudge: false });
    db.prepare("UPDATE queue_items SET last_nudge_attempt=?,last_nudge_result='failed:offline' WHERE qitem_id=?")
      .run(new Date(Date.now() - 3600_000).toISOString(), row.qitemId);
    const posts: unknown[] = [], dispatchedTo: string[] = [];
    let release!: (value: { ready: boolean; reason: string }) => void;
    const pending = new Promise<{ ready: boolean; reason: string }>(resolve => { release = resolve; });
    const readiness = vi.fn(() => pending);
    const port = engine(posts, true, dispatchedTo, readiness);
    const now = new Date(Date.now() + 301_000);
    const run = () => runWakeLadderTick({ db, queueRepo: repo, now, retryCap: 0, resolveOrchestrator: () => null,
      readPromptState: () => "clear", humanRung: "always", deliveryEngine: port });
    const inFlight = run();
    await vi.waitFor(() => expect(readiness).toHaveBeenCalledTimes(1));
    const carriers = repo.list({ limit: 100 }).filter(x => x.tags?.includes("recovery-for:" + row.qitemId));
    expect(carriers).toHaveLength(1);
    expect(carriers[0]!.destinationSession).toBe("relay@carrier");
    const before = repo.listTransitions(row.qitemId);
    const drain = repo.deliveryDrains.begin(carrierRig.id, { drainId: "carrier-readiness", owner: "owner@fixture",
      reviewAt: new Date(Date.now() + 600_000).toISOString() }, jobs);
    release({ ready: true, reason: "readiness resumed after carrier BEGIN" });
    expect((await inFlight).outcome).not.toBe("failed");
    expect(dispatchedTo).toEqual([]);
    expect(new DispatchBuffer(home).pending()).toEqual([]);
    expect(repo.listTransitions(row.qitemId)).toEqual(before);
    repo.deliveryDrains.end(carrierRig.id, drain.drainId, jobs);
    await run();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(dispatchedTo).toHaveLength(1);
    expect(repo.list({ limit: 100 }).filter(x => x.tags?.includes("recovery-for:" + row.qitemId)).map(x => x.qitemId)).toEqual([carriers[0]!.qitemId]);
    await run();
    expect(dispatchedTo).toHaveLength(1);
  });

  it.each(["negative", "rejected"])("cross-rig %s readiness during a destination drain preserves the carrier rung", async failure => {
    const original = await refusal();
    const rigs = new RigRepository(db), target = rigs.createRig("fixture");
    rigs.createRig("carrier");
    db.prepare("UPDATE queue_items SET source_session=? WHERE qitem_id=?").run("sender@carrier", original.qitemId);
    const jobs = new WatchdogJobsRepository(db);
    const posts: unknown[] = [], dispatchedTo: string[] = [];
    let release!: (value: { ready: boolean; reason: string }) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<{ ready: boolean; reason: string }>((resolve, fail) => { release = resolve; reject = fail; });
    const readiness = vi.fn(() => pending);
    const port = engine(posts, true, dispatchedTo, readiness);
    const now = new Date(Date.now() + 120_000);
    const inFlight = tick(port, { humanRung: "always", now });
    await vi.waitFor(() => expect(readiness).toHaveBeenCalledTimes(1));
    const alert = alerts()[0]!;
    expect(alert.destinationSession).toBe("sender@carrier");
    const before = repo.listTransitions(alert.qitemId);
    const lastRung = () => repo.listTransitions(alert.qitemId).filter(t => t.transitionNote?.startsWith("escalation-rung:"));
    const previousRung = lastRung();
    expect(previousRung.length).toBeGreaterThan(0);
    const drain = repo.deliveryDrains.begin(target.id, { drainId: "cross-rig-readiness", owner: "owner@fixture",
      reviewAt: new Date(Date.now() + 600_000).toISOString() }, jobs);
    if (failure === "negative") release({ ready: false, reason: "fixture not ready" });
    else reject(new Error("fixture readiness rejected"));
    const result = await inFlight;
    expect(dispatchedTo).toEqual([]);
    expect(new DispatchBuffer(home).pending()).toEqual([]);
    expect(repo.listTransitions(alert.qitemId)).toEqual(before);
    expect(lastRung()).toEqual(previousRung);
    expect(result.actions.filter(a => a.action === "escalate-operator")).toEqual([]);
    repo.deliveryDrains.end(target.id, drain.drainId, jobs);
    readiness.mockResolvedValue({ ready: true, reason: "ready after END" });
    // Same time and episode: END must not wait out a marker written during the hold.
    await tick(port, { humanRung: "always", now });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(dispatchedTo).toHaveLength(1);
    expect(alerts()[0]?.qitemId).toBe(alert.qitemId);
    await tick(port, { humanRung: "always", now: new Date(now.getTime() + 120_000) });
    expect(dispatchedTo).toHaveLength(1);
  });

  it("a drain begun during operator readiness defers the originating prompt episode before gateway enqueue", async () => {
    await refusal();
    const rig = new RigRepository(db).createRig("fixture");
    const jobs = new WatchdogJobsRepository(db);
    const posts: unknown[] = [], dispatchedTo: string[] = [];
    let release!: (value: { ready: boolean; reason: string }) => void;
    const pending = new Promise<{ ready: boolean; reason: string }>(resolve => { release = resolve; });
    const readiness = vi.fn(() => pending);
    const port = engine(posts, true, dispatchedTo, readiness);
    const inFlight = tick(port, { humanRung: "always" });
    await vi.waitFor(() => expect(readiness).toHaveBeenCalledTimes(1));
    const alert = alerts()[0]!;
    const before = repo.listTransitions(alert.qitemId);
    const drain = repo.deliveryDrains.begin(rig.id, { drainId: "readiness-window", owner: "owner@fixture",
      reviewAt: new Date(Date.now() + 600_000).toISOString() }, jobs);
    release({ ready: true, reason: "readiness resumed after BEGIN" });
    await inFlight;
    expect(dispatchedTo).toEqual([]);
    expect(new DispatchBuffer(home).pending()).toEqual([]);
    expect(repo.listTransitions(alert.qitemId)).toEqual(before);
    repo.deliveryDrains.end(rig.id, drain.drainId, jobs);
    await tick(port, { humanRung: "always", now: new Date(Date.now() + 240_000) });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(dispatchedTo).toHaveLength(1);
    expect(alerts()[0]?.qitemId).toBe(alert.qitemId);
    await tick(port, { humanRung: "always", now: new Date(Date.now() + 360_000) });
    expect(dispatchedTo).toHaveLength(1);
  });

  it.each([false, true])("watchdog drain admission uses its target, not registrar (holdTarget=%s)", async holdTarget => {
    const rigs = new RigRepository(db); const source = rigs.createRig("source"), target = rigs.createRig("fixture");
    const jobs = new WatchdogJobsRepository(db); const { jobId } = reminder(["refused"]);
    db.prepare("UPDATE watchdog_jobs SET registered_by_session=? WHERE job_id=?").run("owner@source", jobId);
    const held = holdTarget ? target : source;
    repo.deliveryDrains.begin(held.id, { drainId: "watchdog-window", owner: "owner@source",
      reviewAt: new Date(Date.now() + 600_000).toISOString() }, jobs);
    const posts: unknown[] = [], to: string[] = []; state = "unknown";
    const wakes = vi.fn(async () => "verified");
    // The registrar and the actual escalation carrier are independent roles.
    await tick(engine(posts, true, to), { resolveOrchestrator: () => "lead@fixture", attemptWake: wakes });
    if (holdTarget) { expect(alerts()).toEqual([]); expect(wakes).not.toHaveBeenCalled(); }
    else {
      expect(alerts()).toHaveLength(1);
      expect(wakes).toHaveBeenCalledWith(alerts()[0]!.qitemId, "lead@fixture");
      expect(repo.deliveryDrains.status(source.id, jobs).retained.dueWatchdogJobs).toBe(0);
    }
  });

  it("an undrained destination cannot escalate into a drained target", async () => {
    const row = await refusal(); const rig = new RigRepository(db).createRig("escalation");
    const jobs = new WatchdogJobsRepository(db);
    const drain = repo.deliveryDrains.begin(rig.id, { drainId: "escalation-window", owner: "owner@fixture",
      reviewAt: new Date(Date.now() + 600_000).toISOString() }, jobs);
    const attemptWake = vi.fn(async () => "verified"); const before = notes(row.qitemId); const port = engine([], false);
    await tick(port, { resolveOrchestrator: () => "lead@escalation", attemptWake });
    expect(alerts()).toEqual([]); expect(attemptWake).not.toHaveBeenCalled(); expect(notes(row.qitemId)).toEqual(before);
    repo.deliveryDrains.end(rig.id, drain.drainId, jobs);
    await tick(port, { resolveOrchestrator: () => "lead@escalation", attemptWake });
    expect(attemptWake).toHaveBeenCalledWith(expect.any(String), "lead@escalation"); expect(alerts()).toHaveLength(1);
  });

  it("single seat: prompt refusal reaches the actual notification sink without retrying the seat", async () => {
    const row = await refusal(); const posts: unknown[] = []; const wakeTargets: string[] = [];
    const result = await runWakeLadderTick({ db, queueRepo: repo, resolveOrchestrator: () => null,
      readPromptState: () => state, retryIntervalSeconds: 1, now: new Date(Date.now() + 60_000), deliveryEngine: engine(posts),
      attemptWake: async (_id, target) => { wakeTargets.push(target); return "failed:fixture"; }, log: () => {},
    });
    expect(result.outcome).not.toBe("failed");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(wakeTargets).not.toContain(seat);
    expect(posts).toHaveLength(1);
    expect(JSON.stringify(posts)).toContain("assigned work");
    expect(repo.getById(row.qitemId)?.state).toBe("in-progress");
  });

  it("a stale cross-host sender cannot prevent a prompt alert reaching the existing human route", async () => {
    const row = await refusal();
    const staleSource = "sender@remote@retired-host";
    db.prepare("UPDATE queue_items SET source_session=? WHERE qitem_id=?").run(staleSource, row.qitemId);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: target => target !== staleSource });
    const posts: unknown[] = [], wakes: string[] = [];
    const port = engine(posts);
    const result = await tick(port, { attemptWake: async (_id, target) => { wakes.push(target); return "failed:fixture"; } });
    expect(result.outcome).not.toBe("failed");
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(wakes).toEqual([]);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]?.destinationSession).toBe(seat); // carrier only, never a pane nudge
    expect(alerts()[0]?.sourceSession).toBe("daemon@kernel"); // scheduling is OpenRig; member provenance remains in its own row
    expect(JSON.stringify(posts)).toContain(row.qitemId);
    await tick(port);
    expect(posts).toHaveLength(1);
  });

  it("a human operator setting uses a local carrier and preserves explicit-only for a choice", async () => {
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "human-owner@external");
    try {
      await refusal(1, `Refused: '${seat}' is at an interactive prompt (selection_prompt). No text was sent.`);
      const posts: unknown[] = [];
      await tick(engine(posts), { humanRung: "explicit-only", loadHumanRegistry: () => registry });
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]!.destinationSession).not.toBe("human-owner@external");
      expect(posts).toEqual([]);
      expect(repo.getById(episodeRows[0]!)!.state).toBe("in-progress");
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["not-ready", "indeterminate"])("%s delivery retains one visible alert, then uses the same episode when ready", async status => {
    await refusal(); let ready = false; const posts: unknown[] = [];
    const port = engine(posts, true, undefined, async () => ({ ready, reason: status }));
    await tick(port); await tick(port);
    expect(posts).toEqual([]);
    expect(alerts()).toHaveLength(1);
    const id = alerts()[0]!.qitemId;
    expect(notes(id).join("\n")).toContain("unavailable:human-delivery");
    expect(notes(id).join("\n")).not.toContain("dispatched-to-engine");
    ready = true; await tick(port, { now: new Date(Date.now() + 240_000) });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    await tick(port); expect(posts).toHaveLength(1); expect(alerts()[0]!.qitemId).toBe(id);
  });

  it("the real readiness check keeps a disabled connector out of the dispatch buffer", async () => {
    const row = await refusal(); const dispatch = vi.fn(() => ({ ok: true as const, decisionId: "disabled-fixture" }));
    const secrets = join(home, "disabled.env"); writeFileSync(secrets, "SLACK_BOT_TOKEN=fixture-only\n");
    saveConfig({ ...DEFAULT_CONFIG, enabled: false, channel: "CFIXTURE", secretsEnvFile: secrets }, home);
    const port = makeOperatorDeliveryEngine({ home, queueRepo: repo, registry: { loadHumanRegistry: () => registry }, dispatch });
    const result = await port.dispatchEscalation(row, "permission prompt");
    expect(result).toMatchObject({ dispatched: false, resolved: false });
    expect(result.decision).toContain("unavailable:human-delivery");
    expect(dispatch).not.toHaveBeenCalled(); expect(new DispatchBuffer(home).pending()).toEqual([]);
  });

  it.each([true, false])("an undelivered notice about a ladder alert does not recurse (ladder=%s)", async ladderNotice => {
    const notice = await repo.create({ sourceSession: "sender@fixture", destinationSession: "human-owner@external",
      body: "original undelivered notice", tags: ladderNotice ? ["wake-escalation"] : [], nudge: false });
    const finding = await refusal();
    db.prepare("UPDATE queue_items SET tags=? WHERE qitem_id=?").run(JSON.stringify([
      `stuck-sweep:undelivered-human-notice:${notice.qitemId}`, `recovery-for:${notice.qitemId}`,
    ]), finding.qitemId);
    const posts: unknown[] = []; const port = engine(posts);
    await tick(port); await tick(port);
    expect(alerts()).toHaveLength(ladderNotice ? 0 : 1);
    if (!ladderNotice) await vi.waitFor(() => expect(posts).toHaveLength(1));
    else expect(posts).toEqual([]);
    expect(repo.getById(finding.qitemId)!.state).toBe("in-progress");
    expect(repo.getById(notice.qitemId)!.state).toBe("pending");
  });

  it("an unreadable human registry still permits a valid agent carrier", async () => {
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "ops@fixture");
    try {
      await refusal(); const posts: unknown[] = [];
      await tick(engine(posts, false), { loadHumanRegistry: () => ({ ok: false, error: "no registered people" }) });
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]!.destinationSession).toBe("ops@fixture");
      expect(posts).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    { choice: true, orchMarker: false }, { choice: true, orchMarker: true },
    { choice: false, orchMarker: false }, { choice: false, orchMarker: true },
  ])("an unaccepted old human carrier is repaired in place ($choice/$orchMarker)", async ({ choice, orchMarker }) => {
    await refusal(1, `Refused: '${seat}' is at an interactive prompt (${choice ? "selection_prompt" : "target_needs_input"}). No text was sent.`);
    let ready = false; const posts: unknown[] = [];
    const port = engine(posts, true, undefined, async () => ({ ready, reason: "not-ready" }));
    await tick(port, { humanRung: "always" });
    const old = alerts()[0]!;
    db.prepare("UPDATE queue_items SET destination_session=? WHERE qitem_id=?").run("human-owner@external", old.qitemId);
    if (!orchMarker) db.prepare("DELETE FROM queue_transitions WHERE qitem_id=? AND transition_note LIKE 'escalation-rung: orchestrator%'").run(old.qitemId);
    ready = choice; // a choice must not use restored readiness to bypass explicit-only
    const wakes: string[] = [];
    await tick(port, { humanRung: "explicit-only", loadHumanRegistry: () => registry, now: new Date(Date.now() + 240_000),
      attemptWake: async (_id, target) => { wakes.push(target); return "failed:fixture"; } });
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]!.qitemId).toBe(old.qitemId);
    expect(alerts()[0]!.body).toBe(old.body);
    expect(alerts()[0]!.destinationSession).not.toBe("human-owner@external");
    expect(wakes).toEqual([]); expect(posts).toEqual([]);
    expect(repo.getById(episodeRows[0]!)!.state).toBe("in-progress");
    if (!choice) {
      ready = true; await tick(port, { humanRung: "explicit-only", now: new Date(Date.now() + 360_000) });
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      expect(alerts()[0]!.qitemId).toBe(old.qitemId);
    }
  });

  it.each([true, false])("a repaired carrier wakes its newly configured lead before the human rung (choice=%s)", async choice => {
    await refusal(1, `Refused: '${seat}' is at an interactive prompt (${choice ? "selection_prompt" : "target_needs_input"}). No text was sent.`);
    const posts: unknown[] = []; let ready = false;
    const port = engine(posts, true, undefined, async () => ({ ready, reason: "fixture" }));
    await tick(port, { humanRung: "always" });
    const old = alerts()[0]!;
    db.prepare("UPDATE queue_items SET destination_session=? WHERE qitem_id=?").run("human-owner@external", old.qitemId);
    expect(notes(old.qitemId).join("\n")).toContain("orchestrator self-skip");
    if (choice) repo.transitionLog.append({ qitemId: old.qitemId, state: old.state, actorSession: "wake-ladder@system",
      transitionNote: "ladder-exhausted: explicit-only floor: a visible row, not posted to a person" });
    ready = true; const wakes: string[] = [];
    const opts = { humanRung: "explicit-only" as const, loadHumanRegistry: () => registry, resolveOrchestrator: () => "lead@fixture",
      attemptWake: async (_id: string, target: string) => { wakes.push(target); return "failed:offline"; } };
    await tick(port, opts);
    expect(wakes).toEqual(["lead@fixture"]); expect(posts).toEqual([]);
    expect(alerts()[0]!.qitemId).toBe(old.qitemId); expect(alerts()[0]!.body).toBe(old.body);
    expect(alerts()[0]!.destinationSession).toBe("lead@fixture");
    await tick(port, { ...opts, now: new Date(Date.now() + 240_000) });
    if (choice) expect(posts).toEqual([]);
    else await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(wakes).toEqual(["lead@fixture"]);
    expect(repo.getById(episodeRows[0]!)!.state).toBe("in-progress");
  });

  it.each([
    { kind: "posted", boundary: "progress" }, { kind: "terminated", boundary: "progress" },
    { kind: "posted", boundary: "dispatch" }, { kind: "terminated", boundary: "dispatch" },
  ])("a fixed-key old $kind does not resolve a later $boundary episode", async ({ kind, boundary }) => {
    const row = await refusal(); const key = `${row.qitemId}:operator-rung`;
    expect(repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)).toBeNull();
    repo.transitionLog.append({ qitemId: row.qitemId, state: row.state, actorSession: "daemon@kernel",
      transitionNote: `${kind === "posted" ? "slack-owner-notification-posted" : "delivery-termination:"} notification_key=${key}` });
    if (boundary === "progress") await repo.update({ qitemId: row.qitemId, actorSession: seat, transitionNote: "continuing the obligation" });
    else repo.transitionLog.append({ qitemId: row.qitemId, state: row.state, actorSession: "wake-ladder@system",
      transitionNote: `escalation-rung: operator dispatched-to-engine notification_key=${key}` });
    const posts: unknown[] = []; const port = engine(posts);
    expect(port.hasAcceptedEscalation!(repo.getById(row.qitemId)!)).toBe(false);
    expect(await port.dispatchEscalation(repo.getById(row.qitemId)!, "later episode")).toMatchObject({ dispatched: true, resolved: false });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(port.hasAcceptedEscalation!(repo.getById(row.qitemId)!)).toBe(true);
  });

  it("a later ordinary episode posts once after the real gateway ACKed its earlier delivery", async () => {
    const source = await repo.create({ sourceSession: "sender@fixture", destinationSession: "relay@fixture", body: "work", nudge: false });
    const { created } = await repo.handoff({ qitemId: source.qitemId, fromSession: "relay@fixture", toSession: seat, nudge: false });
    db.prepare("UPDATE queue_items SET last_nudge_result=?, last_nudge_attempt=? WHERE qitem_id=?")
      .run("failed:offline", new Date(Date.now() - 600_000).toISOString(), created.qitemId);
    const posts: unknown[] = []; const port = engine(posts); const buffer = new DispatchBuffer(home);
    const delivered = new SeenStore(join(home, "state", "slack-delivered-decisions.jsonl"));
    const opts = { humanRung: "always" as const, retryCap: 0, attemptWake: async () => "failed:offline" };
    await tick(port, opts);
    const firstKey = notes(created.qitemId).join(" ").match(/notification_key=(\S+)/)![1]!;
    await vi.waitFor(() => { expect(posts).toHaveLength(1); expect(buffer.pending()).toEqual([]);
      expect(delivered.load().has(`operator:${firstKey}`)).toBe(true); });
    await tick(port, opts);
    expect(notes(created.qitemId).some(n => n.startsWith("ladder-exhausted:"))).toBe(true);
    await repo.update({ qitemId: created.qitemId, actorSession: seat, transitionNote: "continued work; another wake is needed" });
    await tick(port, { ...opts, now: new Date(Date.now() + 240_000) });
    await tick(port, { ...opts, now: new Date(Date.now() + 360_000) });
    await vi.waitFor(() => { expect(posts).toHaveLength(2); expect(buffer.pending()).toEqual([]); });
    const receipts = notes(created.qitemId).filter(n => n.startsWith("slack-owner-notification-posted "));
    expect(receipts).toHaveLength(2);
    const secondKey = receipts[1]!.match(/notification_key=(\S+)/)![1]!;
    expect(secondKey).not.toBe(firstKey); expect(delivered.load().has(`operator:${secondKey}`)).toBe(true);
    await tick(port, { ...opts, now: new Date(Date.now() + 480_000) });
    const transitions = repo.listTransitions(created.qitemId);
    expect(transitions.at(-1)!.transitionNote).toContain("ladder-exhausted:");
    await tick(port, { ...opts, now: new Date(Date.now() + 600_000) });
    expect(posts).toHaveLength(2); expect(buffer.pending()).toEqual([]);
  });

  it.each([false, true])("legacy fixed-key custody survives in the same ordinary episode (ACKed=%s)", async acked => {
    const row = await refusal(); const posts: unknown[] = []; const port = engine(posts);
    const key = `${row.qitemId}:operator-rung`;
    const accepted = wires.at(-1)!.dispatcher.dispatch(OUTBOUND_OP, "human-owner@external", {
      qitemId: row.qitemId, notificationKey: key, destinationSession: "human-owner@external", sourceSession: row.sourceSession,
      body: row.body, ownerNotificationLevel: "ALERT", tags: ["escalation"],
    }, { decisionId: `operator:${key}` });
    expect(accepted.ok).toBe(true);
    if (acked) await vi.waitFor(() => { expect(posts).toHaveLength(1); expect(new DispatchBuffer(home).pending()).toEqual([]); });
    expect(port.hasAcceptedEscalation!(row)).toBe(true);
    expect(await port.dispatchEscalation(row, "same episode")).toMatchObject({ dispatched: true, resolved: acked });
    await vi.waitFor(() => { expect(posts).toHaveLength(1); expect(new DispatchBuffer(home).pending()).toEqual([]); });
  });

  it.each([false, true, "posted", "terminated"] as const)("an accepted old human carrier is not rerouted or woken (marker=%s)", async marker => {
    await refusal(1, `Refused: '${seat}' is at an interactive prompt (selection_prompt). No text was sent.`);
    await tick(engine([], false), { humanRung: "always" });
    const old = alerts()[0]!;
    db.prepare("UPDATE queue_items SET destination_session=? WHERE qitem_id=?").run("human-owner@external", old.qitemId);
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id=? AND transition_note LIKE 'escalation-rung: orchestrator%'").run(old.qitemId);
    const buffer = new DispatchBuffer(home);
    const dispatcher = new GatewayDispatcher({ buffer, send: () => { throw new Error("fixture interrupted after persistence"); } });
    dispatcher.onCapability({ kind: "capability", connectorId: "fixture", platform: "slack", protocolVersion: 1, ops: ["post_message"] });
    const accepting = makeOperatorDeliveryEngine({ home, queueRepo: repo, registry: { loadHumanRegistry: () => registry },
      readiness: async () => ({ ready: true, reason: "fixture" }), dispatch: (op, ref, payload, opts) => dispatcher.dispatch(op, ref, payload, opts) });
    const accepted = await accepting.dispatchEscalation(repo.getById(old.qitemId)!, "permission prompt");
    expect(accepted.dispatched).toBe(true); const pending = buffer.pending(); expect(pending).toHaveLength(1);
    if (marker === true) repo.transitionLog.append({ qitemId: old.qitemId, state: old.state, actorSession: "wake-ladder@system",
      transitionNote: `escalation-rung: operator dispatched-to-engine decision=accepted-pending resolved=false notification_key=${accepted.notificationKey} decision_id=${accepted.decisionId}` });
    if (marker === "posted" || marker === "terminated") {
      buffer.ack(pending[0]!.decisionId);
      repo.transitionLog.append({ qitemId: old.qitemId, state: old.state, actorSession: "gateway@system",
        transitionNote: `${marker === "posted" ? "slack-owner-notification-posted" : "delivery-termination:"} notification_key=${accepted.notificationKey}` });
    }
    const expectedPending = buffer.pending();
    const readReady = vi.fn(async () => ({ ready: false, reason: "unavailable after acceptance" }));
    const send = vi.fn(() => { throw new Error("must not dispatch again"); }); const wakes = vi.fn(async () => "failed:fixture");
    const port = makeOperatorDeliveryEngine({ home, queueRepo: repo, registry: { loadHumanRegistry: () => registry }, readiness: readReady, dispatch: send });
    await tick(port, { humanRung: "explicit-only", loadHumanRegistry: () => registry, now: new Date(Date.now() + 240_000), attemptWake: wakes });
    expect(repo.getById(old.qitemId)!.destinationSession).toBe("human-owner@external");
    expect(repo.getById(old.qitemId)!.body).toBe(old.body);
    expect(buffer.pending()).toEqual(expectedPending); expect(wakes).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled(); expect(readReady).not.toHaveBeenCalled();
  });

  it("an invalid sender does not turn an explicit-only choice alert into a human post", async () => {
    const row = await refusal(1, `Refused: '${seat}' is at an interactive prompt (selection_prompt). No text was sent.`);
    const staleSource = "sender@remote@retired-host";
    db.prepare("UPDATE queue_items SET source_session=? WHERE qitem_id=?").run(staleSource, row.qitemId);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: target => target !== staleSource });
    const posts: unknown[] = [];
    await tick(engine(posts), { humanRung: "explicit-only", loadHumanRegistry: () => registry });
    expect(alerts()).toHaveLength(1);
    expect(posts).toEqual([]);
    expect(notes(alerts()[0]!.qitemId).some(note => note.includes("human rung explicit-only"))).toBe(true);
  });

  it("HUMAN RUNG EXPLICIT-ONLY: a prompt-blocked seat still reaches a person, since only a person can clear it", async () => {
    await refusal(); const posts: unknown[] = [];
    await runWakeLadderTick({ db, queueRepo: repo, resolveOrchestrator: () => null,
      readPromptState: () => state, retryIntervalSeconds: 1, now: new Date(Date.now() + 60_000), deliveryEngine: engine(posts),
      humanRung: "explicit-only", loadHumanRegistry: () => ({ ok: true as const, entities: [] }),
      attemptWake: async () => "failed:fixture", log: () => {},
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(posts).toHaveLength(1);
    expect(JSON.stringify(posts)).toContain("assigned work");
  });

  it("positive sink control: the existing production operator port posts and records the receipt", async () => {
    const row = await refusal(); const posts: unknown[] = [];
    const result = await engine(posts).dispatchEscalation(row, "interactive prompt blocks outstanding work");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(result).toMatchObject({ decision: "interrupt", resolved: false });
    expect(posts).toHaveLength(1);
    expect(JSON.stringify(posts)).toContain("assigned work");
    expect(repo.listTransitions(row.qitemId).some(t => t.transitionNote?.startsWith("slack-owner-notification-posted "))).toBe(true);
  });

  it.each(nobodyRegistered)("missing human is unresolved, never a delivered or resolved outcome (%s)", async (_shape, empty) => {
    const row = await refusal(); const posts: unknown[] = [];
    const result = await engine(posts, () => empty).dispatchEscalation(row, "interactive prompt blocks outstanding work");
    expect(result.decision).toBe("undeliverable:no-registered-human");
    expect(result.resolved).toBe(false);
    expect(posts).toEqual([]);
  });

  function notes(id: string) { return repo.listTransitions(id).map(t => t.transitionNote ?? ""); }
  function alerts() { return repo.list({ state: ["pending", "in-progress", "blocked"], limit: 1000 }).filter(r => r.tags?.includes("wake-prompt-refusal")); }
  function tick(port: ReturnType<typeof engine>, opts: Partial<Parameters<typeof runWakeLadderTick>[0]> = {}) {
    return runWakeLadderTick({ db, queueRepo: repo, resolveOrchestrator: () => null, readPromptState: () => state,
      readHookReviewCandidates: () => db.prepare("SELECT tmux_session FROM bindings WHERE tmux_session IS NOT NULL")
        .all().map(row => (row as { tmux_session: string }).tmux_session),
      retryIntervalSeconds: 60, now: new Date(Date.now() + 120_000), deliveryEngine: port,
      attemptWake: async () => { throw new Error("unexpected seat input"); }, log: () => {}, ...opts });
  }

  describe("kernel hook review without a refused wake", () => {
    const observedAt = new Date("2030-01-01T00:00:00Z");
    let hookState: "blocked" | "clear" | "unknown";
    let sampledAt: string;
    beforeEach(() => { hookState = "blocked"; sampledAt = observedAt.toISOString(); });
    function hookTick(port: ReturnType<typeof engine>, opts: Partial<Parameters<typeof runWakeLadderTick>[0]> = {}) {
      const observation = { destination: seat, episode: "session-1:%1:123", state: hookState, observedAt: sampledAt };
      return tick(port, { now: observedAt, readHookReviewCandidates: () => [seat],
        ...{ readHookReviews: async () => [observation] }, ...opts });
    }

    it("posts one named hook-review alert with no row or send and retires on a fresh clear", async () => {
      expect(repo.list({ limit: 1000 })).toHaveLength(0);
      const posts: unknown[] = []; const port = engine(posts);
      expect((await hookTick(port)).outcome).not.toBe("failed");
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      const alert = alerts()[0]!;
      expect(alert.body).toContain(seat);
      expect(alert.body).toContain("Hooks need review");
      expect(alert.body).toContain("Codex's hook review");
      expect(alert.body).toContain("does not approve");
      for (let n = 0; n < 3; n++) await hookTick(port);
      expect(posts).toHaveLength(1);
      expect(alerts()).toHaveLength(1);
      hookState = "unknown";
      await hookTick(port);
      expect(alerts()).toHaveLength(1); // uncertainty cannot resolve or alert again
      hookState = "clear";
      await hookTick(port);
      expect(alerts()).toHaveLength(0);
      expect(repo.getById(alert.qitemId)?.state).toBe("done");
      expect(posts).toHaveLength(1);
    });

    it.each(["unknown", "stale"])("does not create an ask from %s observation", async kind => {
      if (kind === "unknown") hookState = "unknown";
      else sampledAt = new Date(observedAt.getTime() - 60_000).toISOString();
      const posts: unknown[] = [];
      await hookTick(engine(posts));
      expect(alerts()).toHaveLength(0);
      expect(posts).toHaveLength(0);
    });

    it("joins the existing refused-wake episode rather than posting a second alert", async () => {
      await refusal(1, `Refused: '${seat}' is at an interactive prompt (selection_prompt). No text was sent.`);
      const posts: unknown[] = []; const port = engine(posts);
      await hookTick(port);
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]!.tags).toContain(`recovery-for:${episodeRows[0]}`);
      await hookTick(port);
      expect(posts).toHaveLength(1);
    });

    it.each([
      { handling: "untouched", claim: false, title: null },
      { handling: "claimed", claim: true, title: null },
      { handling: "retitled while pending", claim: false, title: "Person will review after lunch" },
      { handling: "retitled with generated prefix", claim: false, title: "Wake escalation: person will review after lunch" },
      { handling: "retitled while claimed", claim: true, title: "Wake escalation: person will review after lunch" },
      // The ladder's person-facing title, as its permission guidance writes it, is still its own to replace.
      { handling: "untouched with the person-facing title", claim: false, title: "Waiting on the person: a permission prompt",
        titledBy: "wake-ladder@system" },
      { handling: "retitled with the person-facing prefix", claim: false, title: "Waiting on the person: person will review after lunch" },
    ])("adds hook guidance once without another delivery when the alert is $handling", async ({ handling, claim, title, titledBy }) => {
      await refusal();
      const posts: unknown[] = []; const port = engine(posts);
      await tick(port, { now: observedAt }); // prior tick has no hook observation
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      const alert = alerts()[0]!;
      expect(alert.body).not.toContain("Hooks need review");
      await vi.waitFor(() => expect(notes(alert.qitemId).some(n => n.startsWith("slack-owner-notification-posted "))).toBe(true));
      await tick(port, { now: observedAt });
      expect(notes(alert.qitemId).some(n => n.startsWith("ladder-exhausted:"))).toBe(true);
      if (claim) repo.claim({ qitemId: alert.qitemId, destinationSession: alert.destinationSession });
      if (title) await repo.update({ qitemId: alert.qitemId, actorSession: titledBy ?? alert.destinationSession, summary: title });
      const before = repo.getById(alert.qitemId)!;
      expect(before.state).toBe(claim ? "in-progress" : "pending");
      const receipts = notes(alert.qitemId).filter(n => n.startsWith("slack-owner-notification-") || n.includes("dispatched-to-engine"));
      await hookTick(port);
      const updated = repo.getById(alert.qitemId)!;
      if (handling.startsWith("untouched")) {
        expect(updated.summary).toContain("Hooks need review");
        expect(updated.summary).toContain(tmuxAttachCommand(seat));
      } else expect(updated.summary).toBe(before.summary);
      expect(notes(alert.qitemId).filter(n => n.startsWith("hook-review observed:"))).toHaveLength(1);
      expect(notes(alert.qitemId).join("\n")).toContain("through Codex's hook review");
      expect(updated.body).toBe(before.body); // retain the original delivered content and receipt
      expect([updated.qitemId, updated.state, updated.destinationSession, updated.claimedAt])
        .toEqual([before.qitemId, before.state, before.destinationSession, before.claimedAt]);
      for (let n = 0; n < 3; n++) await hookTick(port);
      expect(posts).toHaveLength(1);
      expect(alerts()).toHaveLength(1);
      expect(notes(alert.qitemId).filter(n => n.startsWith("hook-review observed:"))).toHaveLength(1);
      expect(notes(alert.qitemId).filter(n => n.startsWith("slack-owner-notification-") || n.includes("dispatched-to-engine")))
        .toEqual(receipts);
    });

    it.each(["unreadable", "empty"])("keeps the title with %s history while joining hook guidance once", async historyState => {
      await refusal();
      const posts: unknown[] = []; const port = engine(posts);
      await tick(port, { now: observedAt });
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      const alert = alerts()[0]!;
      await vi.waitFor(() => expect(notes(alert.qitemId).some(n => n.startsWith("slack-owner-notification-posted "))).toBe(true));
      await tick(port, { now: observedAt });
      const before = repo.getById(alert.qitemId)!;
      const read = repo.transitionLog.listForQitem.bind(repo.transitionLog);
      const history = vi.spyOn(repo.transitionLog, "listForQitem").mockImplementation(id => {
        if (id !== alert.qitemId) return read(id);
        if (historyState === "unreadable") throw new Error("title history unavailable");
        return [];
      });
      const log = vi.fn();
      try { await hookTick(port, { log }); } finally { history.mockRestore(); }
      const updated = repo.getById(alert.qitemId)!;
      expect(updated).toMatchObject({ summary: before.summary, body: before.body, state: before.state });
      expect(updated.tags?.some(t => t.includes("|hook-review:session-1:%1:123|"))).toBe(true);
      expect(notes(alert.qitemId).filter(n => n.startsWith("hook-review observed:"))).toHaveLength(1);
      expect(notes(alert.qitemId).join("\n")).toContain("through Codex's hook review");
      if (historyState === "unreadable") expect(log).toHaveBeenCalledWith(expect.stringContaining("title history unavailable"));
      await hookTick(port); // A healthy read later must not repeat an already joined episode.
      expect(posts).toHaveLength(1);
      expect(alerts()).toHaveLength(1);
      expect(notes(alert.qitemId).filter(n => n.startsWith("hook-review observed:"))).toHaveLength(1);
    });

    it("retains unresolved routing without claiming delivery when no person is registered", async () => {
      const posts: unknown[] = []; const port = engine(posts, false);
      await hookTick(port);
      expect(alerts()).toHaveLength(1);
      const log = notes(alerts()[0]!.qitemId).join("\n");
      expect(log).toContain("undeliverable:no-registered-human");
      expect(log).not.toContain("operator rung resolved");
      expect(posts).toHaveLength(0);
    });

    it("honors an intentional suspension and checks the gate again before delivery", async () => {
      const posts: unknown[] = []; const port = engine(posts);
      const old = process.env.OPENRIG_WAKE_SUSPEND;
      process.env.OPENRIG_WAKE_SUSPEND = `${seat}:2030-01-01T01:00:00Z`;
      try { await hookTick(port); expect(alerts()).toHaveLength(0); }
      finally { if (old === undefined) delete process.env.OPENRIG_WAKE_SUSPEND; else process.env.OPENRIG_WAKE_SUSPEND = old; }
      let reads = 0;
      await hookTick(port, { ...{ readHookReviews: async () => [{ destination: seat, episode: "session-1:%1:123",
        state: ++reads === 1 ? "blocked" as const : "clear" as const, observedAt: sampledAt }] } });
      expect(posts).toHaveLength(0);
    });
  });

  it("routes a real kernel binding's current hook screen through the production observation reader", async () => {
    const rigs = new RigRepository(db); const sessions = new SessionRegistry(db);
    const rig = rigs.createRig("kernel"); const node = rigs.addNode(rig.id, "operator", { runtime: "codex" });
    const destination = "operator@kernel";
    const session = sessions.registerSession(node.id, destination); sessions.updateStatus(session.id, "running");
    sessions.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: destination, tmuxPane: "%17" });
    let screen: string | null = "OpenAI Codex (v0.164.0)\nHooks need review\nTrust all and continue";
    let dead: boolean | undefined = false;
    let pane = "%17";
    let changeBinding = false;
    const tmux = {
      getPanePid: vi.fn(async () => 123),
      listPanes: vi.fn(async () => [{ id: pane, index: 0, cwd: "/fixture", width: 80, height: 24, active: true }]),
      readAllPaneProcesses: vi.fn(async () => new Map([["%17", { pid: 123, command: "codex", dead }]])),
      capturePaneScreen: vi.fn(async () => {
        if (changeBinding) sessions.updateBinding(node.id, { tmuxPane: "%18" });
        return screen;
      }),
    };
    const now = new Date("2030-01-01T00:00:00Z");
    const readHookReviews = makeKernelHookReviewReader({ db, tmux, now: () => now });
    const posts: unknown[] = []; const port = engine(posts);
    await tick(port, { now, readHookReviews });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(alerts()[0]!.body).toContain(destination);
    for (const unavailable of [null, "unrecognised screen"]) {
      screen = unavailable;
      await tick(port, { now, readHookReviews });
      expect(alerts()).toHaveLength(1);
      expect(posts).toHaveLength(1);
    }
    screen = "OpenAI Codex (v0.164.0)\nmodel: gpt-5\n› ";
    expect((await readHookReviews())[0]?.state).toBe("clear");
    await tick(port, { now, readHookReviews });
    expect(alerts()).toHaveLength(0);
    screen = "Hooks need review\nTrust all and continue";
    for (dead of [true, undefined]) expect((await readHookReviews())[0]?.state).toBe("unknown");
    dead = false; pane = "%18";
    expect((await readHookReviews())[0]?.state).toBe("unknown");
    pane = "%17"; changeBinding = true;
    expect((await readHookReviews())[0]?.state).toBe("unknown");
    expect(posts).toHaveLength(1);
  });

  function shellHookReaderFixture(rigName = "kernel") {
    const rigs = new RigRepository(db); const sessions = new SessionRegistry(db);
    const rig = rigs.createRig(rigName); const node = rigs.addNode(rig.id, "operator", { runtime: "codex" });
    const destination = `operator@${rigName}`;
    const session = sessions.registerSession(node.id, destination); sessions.updateStatus(session.id, "running");
    sessions.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: destination, tmuxPane: "%17" });
    const hookScreen = "OpenAI Codex (v0.164.0)\nHooks need review\nTrust all and continue";
    let screen = hookScreen;
    let panePid = 123, nativePid = 126;
    const processes = (): NativeProcessRow[] => [
      { pid: panePid, ppid: 1, pgid: panePid, tpgid: 124, executableName: "zsh", command: "-zsh", startedAt: "start" },
      { pid: 124, ppid: panePid, pgid: 124, tpgid: 124, executableName: "sh", command: "/bin/sh /fixture/start.sh", startedAt: "start" },
      { pid: 125, ppid: 124, pgid: 124, tpgid: 124, executableName: "node", command: "node /opt/bin/codex", startedAt: "start" },
      { pid: nativePid, ppid: 125, pgid: 124, tpgid: 124, executableName: "codex", command: "/opt/native/codex",
        argv: ["/opt/native/codex"], startedAt: "start" },
    ];
    const tmux = {
      getPanePid: vi.fn(async () => panePid),
      listPanes: vi.fn(async () => [{ id: "%17", index: 0, cwd: "/fixture", width: 80, height: 24, active: true }]),
      readAllPaneProcesses: vi.fn(async () => new Map([["%17", { pid: panePid, command: "sh", dead: false }]])),
      capturePaneScreen: vi.fn(async () => screen),
    };
    const listProcesses = vi.fn(async () => processes()); const now = new Date("2030-01-01T00:00:00Z");
    const deps = { db, tmux, listProcesses, now: () => now };
    return { tmux, listProcesses, processes, now, destination, hookScreen, read: makeKernelHookReviewReader(deps),
      screen: (value: string) => { screen = value; }, changeNative: () => { nativePid++; },
      changePanePid: () => { panePid += 1000; }, changeBinding: () => sessions.updateBinding(node.id, { tmuxPane: "%18" }) };
  }

  it("escalates a verified non-kernel Codex hook review with the attach route and no menu input", async () => {
    const f = shellHookReaderFixture("product-team");
    expect((await f.read())[0]?.state).toBe("blocked");
    const posts: unknown[] = [];
    await tick(engine(posts), { now: f.now, readHookReviews: f.read });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(alerts()[0]!.body).toContain("hook_trust_gate");
    expect(alerts()[0]!.body).toContain(tmuxAttachCommand(f.destination));
    expect(alerts()[0]!.body).toContain("No input was sent");
  });

  it("does not live-read an ordinary Codex seat on a tick", async () => {
    const f = shellHookReaderFixture("ordinary-team");
    const read = vi.fn(f.read);
    await tick(engine([]), { now: f.now, readHookReviewCandidates: () => [], readHookReviews: read });
    expect(read).not.toHaveBeenCalled();
    expect(f.tmux.listPanes).not.toHaveBeenCalled();
    expect(f.tmux.readAllPaneProcesses).not.toHaveBeenCalled();
    expect(f.tmux.capturePaneScreen).not.toHaveBeenCalled();
  });

  it("filters an explicit live read before any tmux or lineage work", async () => {
    const f = shellHookReaderFixture("ordinary-team");
    expect(await f.read(["other@team"])).toEqual([]);
    expect(f.tmux.listPanes).not.toHaveBeenCalled();
    expect(f.tmux.readAllPaneProcesses).not.toHaveBeenCalled();
    expect(f.listProcesses).not.toHaveBeenCalled();
  });

  it("confirms only its hook-review destination and retains it to clear after the cached candidate disappears", async () => {
    const f = shellHookReaderFixture("product-team");
    const read = vi.fn(f.read); const port = engine([]);
    await tick(port, { now: f.now, readHookReviewCandidates: () => [f.destination], readHookReviews: read });
    expect(read.mock.calls).toEqual([[[f.destination]], [[f.destination]]]);
    expect(alerts()).toHaveLength(1);
    read.mockClear();
    f.screen("OpenAI Codex (v0.164.0)\nmodel: gpt-5\n› ");
    await tick(port, { now: f.now, readHookReviewCandidates: () => [], readHookReviews: read });
    expect(read.mock.calls).toEqual([[[f.destination]]]);
    expect(alerts()).toHaveLength(0);
  });

  it("escalates a verified shell-backed kernel Codex and leaves its alert unresolved while lineage is unknown", async () => {
    const f = shellHookReaderFixture();
    expect(await verifyCodexPaneProcess({ target: "%17", tmux: f.tmux, listProcesses: f.listProcesses })).not.toBeNull();
    expect((await f.read())[0]?.state).toBe("blocked");
    const posts: unknown[] = []; const port = engine(posts);
    await tick(port, { now: f.now, readHookReviews: f.read });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(alerts()[0]!.body).toContain(f.destination);
    f.screen("OpenAI Codex (v0.164.0)\nmodel: gpt-5\n› ");
    f.listProcesses.mockResolvedValue([]);
    expect((await f.read())[0]?.state).toBe("unknown");
    await tick(port, { now: f.now, readHookReviews: f.read });
    expect(alerts()).toHaveLength(1); expect(posts).toHaveLength(1);
    f.listProcesses.mockImplementation(async () => f.processes());
    expect((await f.read())[0]?.state).toBe("clear");
    await tick(port, { now: f.now, readHookReviews: f.read });
    expect(alerts()).toHaveLength(0);
  });

  it.each(["missing", "unavailable", "changing", "capture-change", "pane-change", "binding-change"])(
    "a shell-backed kernel observation stays unknown without a stable chain: %s", async kind => {
      const f = shellHookReaderFixture();
      if (kind === "missing") f.listProcesses.mockResolvedValue([]);
      if (kind === "unavailable") f.listProcesses.mockRejectedValue(new Error("unavailable process table"));
      if (kind === "changing") f.listProcesses.mockImplementation(async () => { f.changeNative(); return f.processes(); });
      if (kind === "capture-change") f.tmux.capturePaneScreen.mockImplementation(async () => { f.changeNative(); return f.hookScreen; });
      if (kind === "pane-change") f.tmux.capturePaneScreen.mockImplementation(async () => { f.changePanePid(); return f.hookScreen; });
      if (kind === "binding-change") f.tmux.capturePaneScreen.mockImplementation(async () => { f.changeBinding(); return f.hookScreen; });
      expect((await f.read())[0]?.state).toBe("unknown");
      const posts: unknown[] = [];
      await tick(engine(posts), { now: f.now, readHookReviews: f.read });
      expect(alerts()).toHaveLength(0); expect(posts).toHaveLength(0);
    });

  it("several rows share one alert, persisted acceptance and receipt across reconstructed ticks", async () => {
    await refusal(3); const posts: unknown[] = []; const port = engine(posts);
    expect((await tick(port)).outcome).not.toBe("failed");
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    const alert = alerts()[0]!;
    for (const id of episodeRows) expect(JSON.stringify(posts)).toContain(id);
    expect(acceptedAtSink).toHaveLength(1);
    expect(notes(alert.qitemId).join("\n")).toContain(`decision_id=${acceptedAtSink[0]}`);
    for (let i = 0; i < 3; i++) await tick(port); // all state is re-read from the DB
    expect(posts).toHaveLength(1);
    expect(notes(alert.qitemId).filter(n => n.startsWith("ladder-exhausted:"))).toHaveLength(1);
    for (const id of episodeRows) expect(repo.getById(id)?.state).toBe("in-progress");
  });

  it("a fallback finding at the same blocked seat cannot mask the human route", async () => {
    const row = await refusal(); const posts: unknown[] = [];
    const fallback = await repo.create({ sourceSession: "sender@fixture", destinationSession: seat, body: "retained recovery finding",
      tags: [`recovery-for:${row.qitemId}`], nudge: false });
    await tick(engine(posts)); await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts)).toContain(fallback.qitemId);
    expect(repo.getById(fallback.qitemId)?.body).toBe("retained recovery finding");
    expect(repo.getById(fallback.qitemId)?.state).toBe("pending");
  });

  it("recovery held by another destination is respected", async () => {
    const row = await refusal(); const posts: unknown[] = [];
    await repo.create({ sourceSession: "sender@fixture", destinationSession: "lead@fixture", body: "owned recovery",
      tags: [`recovery-for:${row.qitemId}`], nudge: false });
    await tick(engine(posts)); expect(posts).toEqual([]); expect(alerts()).toHaveLength(0);
  });

  it.each(["row", "seat"])("a recovery parked on the prompted %s leaves its hold intact and reaches the operator once", async blocker => {
    const row = await refusal();
    const rigs = new RigRepository(db), kernel = rigs.createRig("kernel");
    const operator = rigs.addNode(kernel.id, "operator.agent", { role: "operator", runtime: "claude-code" });
    const sessions = new SessionRegistry(db);
    sessions.updateStatus(sessions.registerSession(operator.id, "operator-agent@kernel").id, "running");
    const recovery = await repo.create({ sourceSession: "sender@fixture", destinationSession: "lead@fixture",
      body: "Waiting for the reviewer", tags: [`recovery-for:${row.qitemId}`], nudge: false });
    repo.update({ qitemId: recovery.qitemId, actorSession: "lead@fixture", state: "blocked",
      blockedOn: blocker === "row" ? row.qitemId : seat });
    const before = repo.listTransitions(recovery.qitemId);
    const posts: unknown[] = [], wakes: string[] = [], port = engine(posts, false);
    const opts = { resolveOrchestrator: () => "lead@fixture",
      attemptWake: async (_id: string, target: string) => { wakes.push(target); return "verified"; } };
    await tick(port, opts);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]!.destinationSession).toBe("operator-agent@kernel");
    expect(notes(alerts()[0]!.qitemId).join("\n")).toContain("undeliverable:no-registered-human");
    await tick(port, opts);
    expect(alerts()).toHaveLength(1);
    expect(wakes).toEqual([]);
    expect(posts).toEqual([]);
    expect(repo.listTransitions(recovery.qitemId)).toEqual(before);
    expect(repo.getById(recovery.qitemId)).toMatchObject({ state: "blocked",
      blockedOn: blocker === "row" ? row.qitemId : seat, body: "Waiting for the reviewer" });
    expect(repo.getById(row.qitemId)?.state).toBe("in-progress");
  });

  it("ordinary orchestrator receives one aggregate and no human post", async () => {
    await refusal(2); const posts: unknown[] = []; const port = engine(posts); const wakes: string[] = [];
    const opts = { resolveOrchestrator: () => "lead@fixture", attemptWake: async (_id: string, target: string) => { wakes.push(target); return "verified"; } };
    await tick(port, opts);
    repo.claim({ qitemId: alerts()[0]!.qitemId, destinationSession: "lead@fixture" });
    await tick(port, opts);
    expect(wakes).toEqual(["lead@fixture"]); expect(posts).toEqual([]);
    expect(alerts()).toHaveLength(1); expect(alerts()[0]?.destinationSession).toBe("lead@fixture");
  });

  it("orchestrator failure advances once after backoff, never wakes the blocked seat", async () => {
    await refusal(); const posts: unknown[] = []; const port = engine(posts); const wakes: string[] = [];
    const opts = { resolveOrchestrator: () => "lead@fixture", attemptWake: async (_id: string, target: string) => { wakes.push(target); return "failed:offline"; } };
    await tick(port, { ...opts, now: new Date() });
    await tick(port, { ...opts, now: new Date() });
    expect(posts).toEqual([]);
    await tick(port, opts);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(wakes).toEqual(["lead@fixture"]);
  });

  it.each(nobodyRegistered)("no binding stays silent through repeated ticks, then uses a newly bound human once (%s)", async (_shape, empty) => {
    await refusal(); let reg: LoadResult = empty; const posts: unknown[] = []; const port = engine(posts, () => reg);
    await tick(port);
    const alert = alerts()[0]!; const before = repo.listTransitions(alert.qitemId);
    for (let i = 0; i < 4; i++) expect((await tick(port)).outcome).toBe("clean");
    expect(repo.listTransitions(alert.qitemId)).toEqual(before);
    expect(posts).toEqual([]); expect(new DispatchBuffer(home).pending()).toEqual([]);
    expect(notes(alert.qitemId).join("\n")).toContain("unresolved-route decision=undeliverable:no-registered-human");
    expect(notes(alert.qitemId).join("\n")).not.toContain("dispatched-to-engine");
    expect(notes(alert.qitemId).join("\n")).not.toContain("ladder-exhausted:");
    reg = registry; await tick(port);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    await tick(port); expect(posts).toHaveLength(1);
  });

  it("only needs-input evidence observed after the refusal can retire a positive refusal", () => {
    const refusedAt = "2026-01-01T00:00:02.000Z";
    const before = "2026-01-01T00:00:01.000Z";
    const after = "2026-01-01T00:00:03.000Z";
    const clearAt = (observedAt: string) => ({ rung: "needs-input-chrome" as const, observedAt });
    // The chrome rung is declared authoritative throughout; only the evidence differs.
    const idle = { activity: "idle-at-prompt" as const, needsInput: { count: 0, reason: null }, changedAt: before,
      needsInputEvidence: clearAt(before),
      rungs: [{ rung: "needs-input-chrome" as const, sourceId: "fixture", trust: "authoritative" as const, lastEvidenceAt: before }] };
    expect(classifyPromptAfterRefusal(idle, refusedAt)).toBe("unknown");
    expect(classifyPromptAfterRefusal({ ...idle, changedAt: refusedAt, needsInputEvidence: clearAt(refusedAt) }, refusedAt)).toBe("unknown");
    expect(classifyPromptAfterRefusal({ ...idle, changedAt: after, needsInputEvidence: clearAt(after) }, refusedAt)).toBe("clear");
    // An older clear plus a newer busy/idle update is not a clear observed after the refusal.
    expect(classifyPromptAfterRefusal({ ...idle, changedAt: after }, refusedAt)).toBe("unknown");
    // A declared rung that never reported needs-input is not a clear either.
    expect(classifyPromptAfterRefusal({ ...idle, changedAt: after, needsInputEvidence: null }, refusedAt)).toBe("unknown");
    expect(classifyPromptAfterRefusal({ ...idle, needsInput: { count: 1, reason: "permission prompt" } }, refusedAt)).toBe("blocked");
    // A dialog only the seat's own report shows (a Claude settings panel: no screen reader knows it, closing it fires no hook) isn't
    // held as blocked: the retried wake reaches the send gate, which reads the input box and holds the send only while no box shows.
    expect(classifyPromptAfterRefusal({ ...idle, needsInput: { count: 1, reason: "selection_prompt" },
      needsInputEvidence: { rung: "self-report" as const, observedAt: before } }, refusedAt)).toBe("clear");
    expect(classifyPromptAfterRefusal({ ...idle, activity: "unknown", changedAt: after, needsInputEvidence: clearAt(after) }, refusedAt)).toBe("unknown");
    expect(classifyPromptAfterRefusal(null, refusedAt)).toBe("unknown");
    expect(classifyPromptAfterRefusal({ ...idle, activity: "working", needsInputEvidence: clearAt(after) }, refusedAt)).toBe("clear");
    expect(classifyPromptAfterRefusal({ ...idle, activity: "working", needsInputEvidence: null }, refusedAt)).toBe("unknown");
  });

  it("activity-only Codex and generic changes cannot clear a refused prompt", () => {
    const refusedAt = "2026-01-01T00:00:02.000Z";
    const sampling = { rung: "window-sampling" as const, sourceId: "tmux", trust: "authoritative" as const, lastEvidenceAt: "2026-01-01T00:00:03.000Z" };
    const codex = { activity: "working" as const, needsInput: { count: 0, reason: null }, changedAt: "2026-01-01T00:00:03.000Z", needsInputEvidence: null,
      rungs: [sampling, { rung: "lifecycle-hooks" as const, sourceId: "codex", trust: "trial" as const, lastEvidenceAt: "2026-01-01T00:00:03.000Z" }] };
    expect(classifyPromptAfterRefusal(codex, refusedAt)).toBe("unknown");
    const generic = { ...codex, rungs: [sampling] };
    expect(classifyPromptAfterRefusal(generic, refusedAt)).toBe("unknown");
  });

  it("a malformed prompt row logs once without stopping another destination's retry", async () => {
    const broken = await refusal();
    const source = await repo.create({ sourceSession: "sender@fixture", destinationSession: "relay@fixture", body: "other work", nudge: false });
    const { created } = await repo.handoff({ qitemId: source.qitemId, fromSession: "relay@fixture", toSession: "other@fixture", nudge: false });
    db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:offline' WHERE qitem_id = ?").run(created.qitemId);
    db.prepare("UPDATE queue_items SET tags = '{' WHERE qitem_id = ?").run(broken.qitemId);
    const log = vi.fn(); const attemptWake = vi.fn(async () => "failed:offline");
    const result = await tick(engine([]), { log, attemptWake });
    expect(result.outcome).not.toBe("failed");
    expect(attemptWake).toHaveBeenCalledWith(created.qitemId, "other@fixture");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain(`unreadable prompt row ${JSON.stringify(broken.qitemId)}`);
  });

  it("malformed unrelated tags do not hide a valid prompt alert", async () => {
    const unrelated = await repo.create({ sourceSession: "sender@fixture", destinationSession: "other@fixture", body: "other work", nudge: false });
    await refusal();
    db.prepare("UPDATE queue_items SET tags = '{' WHERE qitem_id = ?").run(unrelated.qitemId);
    const posts: unknown[] = []; const log = vi.fn();
    const result = await tick(engine(posts), { log });
    expect(result.outcome).not.toBe("failed");
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(log).not.toHaveBeenCalled();
  });

  // A final disposition holds the alert tag and this exact episode tag. A handoff transfers custody;
  // it cannot tombstone the successor's episode.
  function episodeKey(id: string) {
    return notes(id).find(n => n.startsWith(REFUSED_PREFIX))!.slice(REFUSED_PREFIX.length).trim().split(";")[0]!.trim();
  }
  async function disposition(tagsText: string, rowState: string) {
    const row = await repo.create({ sourceSession: "sender@fixture", destinationSession: "archive@fixture", body: "earlier disposition", nudge: false });
    db.prepare("UPDATE queue_items SET tags = ?, state = ? WHERE qitem_id = ?").run(tagsText, rowState, row.qitemId);
    return row.qitemId;
  }
  const exact = (key: string) => JSON.stringify(["wake-prompt-refusal", `prompt-episode:${key}`]);
  const escaped = (tags: string[]) => `[${tags.map(t => `"${[...t].map(c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`).join(",")}]`;

  it.each([
    ["exact tags on a done row", exact, "done", false],
    ["exact tags on a canceled row", exact, "canceled", false],
    ["exact tags on a handed-off row without a local tagged successor", exact, "handed-off", false],
    ["exact tags on a failed row", exact, "failed", false],
    ["exact tags on a denied row", exact, "denied", false],
    ["fully escaped tags", (k: string) => escaped(["wake-prompt-refusal", `prompt-episode:${k}`]), "done", false],
    ["object-form tags", (k: string) => JSON.stringify({ alert: "wake-prompt-refusal", episode: `prompt-episode:${k}` }), "done", false],
    ["both tags among others, with no recovery-for tag", (k: string) => JSON.stringify(["review", "wake-prompt-refusal", "prompt-destination:x@fixture", `prompt-episode:${k}`]), "done", false],
    ["exact tags on a pending row", exact, "pending", true],
    ["exact tags on an in-progress row", exact, "in-progress", true],
    ["exact tags on a blocked row", exact, "blocked", true],
    ["invalid JSON holding both strings", (k: string) => `["wake-prompt-refusal","prompt-episode:${k}"`, "done", true],
    ["the episode tag without the alert tag", (k: string) => JSON.stringify(["review", `prompt-episode:${k}`]), "done", true],
    ["a longer key sharing this key as a prefix", (k: string) => exact(`${k}0`), "done", true],
    ["another attempt for the same obligation set", (k: string) => exact(`${k.split("#")[0]}#another-attempt`), "done", true],
    ["the episode tag in another case", (k: string) => exact(k.toUpperCase()), "done", true],
    ["the alert tag as an object key, not a value", (k: string) => JSON.stringify({ "wake-prompt-refusal": `prompt-episode:${k}` }), "done", true],
    ["both tags nested one level down", (k: string) => JSON.stringify([["wake-prompt-refusal", `prompt-episode:${k}`]]), "done", true],
  ])("closed-episode lookup: %s -> alerts again: %s", async (_label, tags, rowState, alertsAgain) => {
    const row = await refusal();
    const decoy = await disposition(tags(episodeKey(row.qitemId)), rowState);
    await tick(engine([], false));
    expect(alerts().filter(a => a.qitemId !== decoy)).toHaveLength(alertsAgain ? 1 : 0);
  });

  it("one closed-episode read per tick serves every open episode, and only the closed episode stays final", async () => {
    const keys = [0, 1, 2].map(i => `${seat}|fixture${i}#1`);
    for (const [i, key] of keys.entries()) {
      const row = await repo.create({ sourceSession: "sender@fixture", destinationSession: seat, body: `episode work ${i}`, nudge: false });
      repo.update({ qitemId: row.qitemId, actorSession: "watchdog@system", transitionNote: `${RESERVE_PREFIX} ${key}; obligations ${row.qitemId}` });
      repo.update({ qitemId: row.qitemId, actorSession: "watchdog@system", transitionNote: `${REFUSED_PREFIX} ${key}; Refused: '${seat}' is at an interactive prompt` });
    }
    await disposition(exact(keys[0]!), "done");
    const prepare = vi.spyOn(db, "prepare");
    let lookups = -1;
    try {
      await tick(engine([], false));
      lookups = prepare.mock.calls.filter(([sql]) => String(sql).includes("WITH alerts AS MATERIALIZED")).length;
    } finally { prepare.mockRestore(); }
    expect(lookups).toBe(1); // one per tick; the per-episode lookup ran once per open episode (3 here)
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]!.tags).toEqual(expect.arrayContaining([`prompt-episode:${keys[1]}`, `prompt-episode:${keys[2]}`]));
    expect(alerts()[0]!.tags).not.toContain(`prompt-episode:${keys[0]}`);
  });

  it("an open prompt recovery owns the shared failed-class escalation", async () => {
    const row = await refusal();
    // Exercise the claimed failed-class escalation seam separately from the
    // unclaimed retained-result composition below.
    repo.transitionLog.append({ qitemId: row.qitemId, state: row.state, actorSession: "watchdog@system", transitionNote: "parked-owner wake delivery failed: fixture" });
    db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:fixture' WHERE qitem_id = ?").run(row.qitemId);
    const posts: unknown[] = []; const port = engine(posts, false);
    for (let i = 0; i < 2; i++) expect((await tick(port, { retryCap: 0 })).outcome).not.toBe("failed");
    const escalations = repo.list({ state: ["pending", "in-progress", "blocked"], limit: 1000 }).filter(r => r.tags?.includes("wake-escalation"));
    expect(escalations).toHaveLength(1);
    expect(escalations[0]!.tags).toContain("wake-prompt-refusal");
    expect(notes(row.qitemId).join("\n")).not.toContain("ladder-exhausted:");
    expect(posts).toEqual([]);
  });

  it.each(["failed:fixture", "retained:typing_guard"])("a pending %s baton delegates retries and readback to its open prompt recovery", async lastNudgeResult => {
    const source = await repo.create({ sourceSession: "sender@fixture", destinationSession: "relay@fixture", body: "work", nudge: false });
    const { created } = await repo.handoff({ qitemId: source.qitemId, fromSession: "relay@fixture", toSession: seat, nudge: false });
    // Both ordinary failure and #623's retained typing-guard result must leave
    // continuation with the already-open prompt recovery.
    const key = `${seat}|fixture#1`;
    for (const transitionNote of [
      `parked-owner wake reserved: ${key}; obligations ${created.qitemId}`,
      `${REFUSED_PREFIX} ${key}; Refused: interactive prompt`,
    ]) repo.transitionLog.append({ qitemId: created.qitemId, state: "pending", actorSession: "watchdog@system", transitionNote });
    repo.recordNudgeAttempt(created.qitemId, lastNudgeResult);
    const posts: unknown[] = []; const port = engine(posts, false);
    const dispatch = vi.spyOn(port, "dispatchEscalation");
    const attemptWake = vi.fn(async () => "failed:fixture");
    const result = await tick(port, { attemptWake });
    expect(result.outcome).not.toBe("failed");
    expect(dispatch).toHaveBeenCalledTimes(1);
    const alert = alerts()[0]!;
    expect.soft(attemptWake).not.toHaveBeenCalled();
    expect.soft(repo.getById(created.qitemId)?.waiting?.nextBackstop).toMatchObject({
      owner: alert.destinationSession, mechanism: "queue-recovery:delegated", dueAt: null,
      recovery: { qitemId: alert.qitemId, state: "pending" },
    });
    await tick(port, { attemptWake });
    expect(attemptWake).not.toHaveBeenCalled();
    expect(alerts()).toHaveLength(1);
    expect(posts).toEqual([]);
    expect(notes(created.qitemId).join("\n")).not.toContain("ladder-exhausted:");
  });

  it.each(["clear", "unknown"] as const)("%s activity neither dispatches nor fabricates a refusal", async value => {
    await refusal(); const posts: unknown[] = []; state = value;
    await tick(engine(posts));
    expect(posts).toEqual([]); expect(alerts()).toHaveLength(0);
    expect(notes(episodeRows[0]!).some(n => n.includes("interactive prompt cleared"))).toBe(value === "clear");
  });

  it("unknown preserves an unresolved episode; positive clearing retires it without delivery", async () => {
    await refusal(); const posts: unknown[] = []; const port = engine(posts, false);
    await tick(port); const id = alerts()[0]!.qitemId;
    state = "unknown"; await tick(port); expect(repo.getById(id)?.state).toBe("pending");
    state = "clear"; await tick(port); expect(repo.getById(id)?.state).toBe("done");
    expect(posts).toEqual([]); expect(notes(id).join("\n")).not.toContain("slack-owner-notification-posted");
  });

  it("closed original work cannot imply its still-blocked prompt cleared", async () => {
    const row = await refusal(); const posts: unknown[] = []; let reg: LoadResult = { ok: true, entities: [] };
    const port = engine(posts, () => reg); await tick(port); const id = alerts()[0]!.qitemId;
    repo.update({ qitemId: row.qitemId, actorSession: seat, state: "done", closureReason: "no-follow-on" });
    reg = registry; await tick(port);
    expect(repo.getById(id)?.state).toBe("pending"); expect(posts).toEqual([]);
    expect(notes(id)).toContain("prompt escalation retained: original episode ended; prompt blocked; not evidence of clearing");
    state = "clear"; await tick(port);
    expect(repo.getById(id)?.state).toBe("done");
  });

  it("closing work during aggregate creation prevents dispatch at the final boundary", async () => {
    const original = await refusal(); const posts: unknown[] = [];
    const create = repo.create.bind(repo);
    const spy = vi.spyOn(repo, "create").mockImplementation(async input => {
      const row = await create(input);
      if (input.tags?.includes("wake-prompt-refusal")) repo.update({ qitemId: original.qitemId, actorSession: seat, state: "done", closureReason: "no-follow-on" });
      return row;
    });
    try { await tick(engine(posts)); } finally { spy.mockRestore(); }
    expect(posts).toEqual([]);
    expect(alerts().flatMap(row => notes(row.qitemId)).join("\n")).not.toContain("dispatched-to-engine");
  });

  it("closing the primary row keeps the remaining episode members and sends no second alert", async () => {
    const row = await refusal(3); const posts: unknown[] = []; const port = engine(posts);
    await tick(port); await vi.waitFor(() => expect(posts).toHaveLength(1));
    const id = alerts()[0]!.qitemId;
    repo.update({ qitemId: row.qitemId, actorSession: seat, state: "done", closureReason: "no-follow-on" });
    await tick(port); expect(alerts().map(r => r.qitemId)).toEqual([id]); expect(posts).toHaveLength(1);
  });

  it("registry read failure is unavailable, not evidence of no human", async () => {
    const row = await refusal(); const posts: unknown[] = [];
    const port = engine(posts, () => ({ ok: false, error: "fixture read failure" }));
    expect(await port.dispatchEscalation(row, "blocked")).toMatchObject({ decision: "unavailable:human-registry", resolved: false, dispatched: false });
    expect(await engine(posts, () => { throw new Error("read failed"); }).dispatchEscalation(row, "blocked"))
      .toMatchObject({ decision: "unavailable:human-registry", resolved: false, dispatched: false });
    expect(posts).toEqual([]);
  });

  it("generic transport failure retains its retry class, rather than a prompt alert", async () => {
    const row = await refusal(1, "transport unavailable"); const posts: unknown[] = []; const wakes: string[] = [];
    await tick(engine(posts), { attemptWake: async (_id, target) => { wakes.push(target); return "failed:offline"; } });
    expect(wakes).toEqual([seat]); expect(alerts()).toHaveLength(0); expect(posts).toEqual([]);
    expect(repo.getById(row.qitemId)?.lastNudgeResult).toMatch(/^failed:/);
  });

  it.each(["failed:offline", "delivered-ack-pending"])("shared seam: %s stays unresolved without a human; historical exhaustion is not reopened", async result => {
    const src = await repo.create({ sourceSession: "sender@fixture", destinationSession: "relay@fixture", body: "work", nudge: false });
    const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@fixture", toSession: seat, nudge: false });
    db.prepare("UPDATE queue_items SET last_nudge_result=?, ts_created=? WHERE qitem_id=?").run(result, new Date(Date.now() - 3600_000).toISOString(), created.qitemId);
    const posts: unknown[] = []; const port = engine(posts, false);
    await tick(port, { retryCap: 0 });
    const before = repo.listTransitions(created.qitemId);
    await tick(port, { retryCap: 0 }); await tick(port, { retryCap: 0 });
    expect(repo.listTransitions(created.qitemId)).toEqual(before);
    expect(notes(created.qitemId).join("\n")).toContain("unresolved-route");
    expect(notes(created.qitemId).join("\n")).not.toContain("ladder-exhausted:");
    repo.transitionLog.append({ qitemId: created.qitemId, state: created.state, actorSession: "wake-ladder@system", transitionNote: "ladder-exhausted: historical undeliverable disposition" });
    await tick(engine(posts), { retryCap: 0 });
    expect(posts).toEqual([]);
  });

  it("a durable gateway decision survives a connector interruption without a second acceptance", async () => {
    const row = await refusal(); const buffer = new DispatchBuffer(home); let sends = 0;
    const dispatcher = new GatewayDispatcher({ buffer, send: () => { sends++; throw new Error("connector disconnected after persist"); } });
    dispatcher.onCapability({ kind: "capability", connectorId: "fixture", platform: "slack", protocolVersion: 1, ops: ["post_message"] });
    const port = makeOperatorDeliveryEngine({ home, queueRepo: repo, ...{ readiness: async () => ({ ready: true, reason: "fixture" }) }, registry: { loadHumanRegistry: () => registry },
      dispatch: (op, ref, payload, opts) => dispatcher.dispatch(op, ref, payload, opts) });
    expect(await port.dispatchEscalation(row, "blocked")).toMatchObject({ decision: "accepted-pending", dispatched: true, resolved: false });
    const pending = new DispatchBuffer(home).pending(); expect(pending).toHaveLength(1);
    expect(await port.dispatchEscalation(row, "blocked")).toMatchObject({ dispatched: true, resolved: false, decisionId: pending[0]!.decisionId });
    expect(new DispatchBuffer(home).pending()).toHaveLength(1); expect(sends).toBe(1);
    const unavailable = makeOperatorDeliveryEngine({ home, queueRepo: repo,
      registry: { loadHumanRegistry: () => ({ ok: false, error: "registry unavailable after acceptance" }) },
      dispatch: () => { throw new Error("must not dispatch again"); } });
    expect(await unavailable.dispatchEscalation(row, "blocked")).toMatchObject({ decision: "accepted-pending", dispatched: true, resolved: false });
  });

  it.each(["away", "off"] as const)("%s keeps explicit termination and its existing post/deferral policy", async availability => {
    await refusal(); const posts: unknown[] = [];
    const reg: LoadResult = { ok: true, entities: [{ ...registry.entities[0]!, prefs: { deliveryClass: "B", availability } }] };
    const port = engine(posts, () => reg); await tick(port);
    const id = alerts()[0]!.qitemId;
    await vi.waitFor(() => expect(notes(id).filter(n => n.startsWith("delivery-termination:"))).toHaveLength(1));
    if (availability === "off") await vi.waitFor(() => expect(posts).toHaveLength(1));
    await tick(port); await tick(port);
    expect(posts).toHaveLength(availability === "off" ? 1 : 0);
    if (availability === "off") expect(JSON.stringify(posts)).not.toContain("<@UFIXTURE>");
    expect(notes(id).filter(n => n.includes("dispatched-to-engine"))).toHaveLength(1);
    expect(notes(id).filter(n => n.startsWith("delivery-termination:"))).toHaveLength(1);
  });

  it("deferred delivery remains accepted once, rather than being re-resolved or sent early", async () => {
    await refusal(); const posts: unknown[] = [];
    const reg: LoadResult = { ok: true, entities: [{ ...registry.entities[0]!, prefs: { deliveryClass: "B", availability: "away" } }] };
    const port = engine(posts, () => reg); await tick(port);
    const id = alerts()[0]!.qitemId;
    await vi.waitFor(() => expect(notes(id).some(n => n.startsWith("delivery-deferral-"))).toBe(true));
    await tick(port); await tick(port);
    expect(posts).toEqual([]);
    expect(notes(id).filter(n => n.includes("dispatched-to-engine"))).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM watchdog_jobs WHERE policy = ? AND state = ?").get("delivery-deferral", "active")).toEqual({ n: 1 });
  });

  it("an unadvertised connector is unresolved with no buffer entry or repeated note", async () => {
    await refusal(); const sends = vi.fn();
    const dispatcher = new GatewayDispatcher({ buffer: new DispatchBuffer(home), send: sends });
    const port = makeOperatorDeliveryEngine({ home, queueRepo: repo, ...{ readiness: async () => ({ ready: true, reason: "fixture" }) }, registry: { loadHumanRegistry: () => registry },
      dispatch: (op, ref, payload, opts) => dispatcher.dispatch(op, ref, payload, opts) });
    await tick(port); const id = alerts()[0]!.qitemId; const before = repo.listTransitions(id);
    await tick(port); await tick(port);
    expect(repo.listTransitions(id)).toEqual(before); expect(sends).not.toHaveBeenCalled();
    expect(new DispatchBuffer(home).pending()).toEqual([]);
    expect(notes(id).join("\n")).toContain("unresolved-route decision=dispatch-refused:");
    expect(notes(id).join("\n")).not.toContain("dispatched-to-engine");
  });

  it("a manually closed alert does not reopen while its original refused episode remains", async () => {
    await refusal(); const posts: unknown[] = []; const port = engine(posts, false);
    await tick(port); const alert = alerts()[0]!;
    repo.update({ qitemId: alert.qitemId, actorSession: alert.destinationSession, state: "done", closureReason: "no-follow-on" });
    await tick(port); await tick(port);
    expect(alerts()).toHaveLength(0); expect(posts).toEqual([]);
    expect(repo.list({ limit: 1000 }).filter(row => row.tags?.includes("wake-prompt-refusal"))).toHaveLength(1);
    expect(queueRecoveryOwnsWake(db, repo.getById(episodeRows[0]!))).toBe(true);
  });

  it("a new refusal after positive clearing gets a new episode, without reopening the old alert", async () => {
    await refusal(); const posts: unknown[] = []; const port = engine(posts);
    await tick(port); await vi.waitFor(() => expect(posts).toHaveLength(1));
    const oldId = alerts()[0]!.qitemId;
    state = "clear"; await tick(port); expect(repo.getById(oldId)?.state).toBe("done");
    state = "blocked"; await refusal(0); await tick(port);
    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect(alerts()[0]!.qitemId).not.toBe(oldId);
    expect(repo.getById(oldId)?.state).toBe("done");
  });

  it("the actual transport refuses the permission prompt without any text or key input", async () => {
    const rigRepo = new RigRepository(db); const sessions = new SessionRegistry(db);
    const rig = rigRepo.createRig("fixture"); const node = rigRepo.addNode(rig.id, "worker", { role: "worker", runtime: "claude-code" });
    const session = sessions.registerSession(node.id, seat); sessions.updateStatus(session.id, "running");
    sessions.updateBinding(node.id, { tmuxSession: seat });
    const sendText = vi.fn(), sendKeys = vi.fn();
    const tmuxAdapter = { hasSession: async () => true, probeSession: async () => ({ state: "present" }),
      capturePaneContent: async () => "› 1. Yes, continue\n  2. No, cancel", getPaneCommand: async () => null,
      sendText, sendKeys } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry: sessions, tmuxAdapter });
    expect(await transport.send(seat, "wake")).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sendText).not.toHaveBeenCalled(); expect(sendKeys).not.toHaveBeenCalled();
  });

  it("QA independent: malformed prompt-bearing row cannot hide another valid prompt alert", async () => {
    const bad = await repo.create({sourceSession:"sender@fixture",destinationSession:"broken@fixture",body:"broken",nudge:false});
    const key = "broken@fixture|qa-broken#1";
    for (const transitionNote of [
      `parked-owner wake reserved: ${key}; obligations ${bad.qitemId}`,
      `${REFUSED_PREFIX} ${key}; Refused: interactive prompt`,
    ]) repo.transitionLog.append({qitemId:bad.qitemId,state:"pending",actorSession:"watchdog@system",transitionNote});
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run("{",bad.qitemId);
    await refusal(); const posts: unknown[] = []; const log=vi.fn();
    // One engine for both ticks, as a daemon runs one Slack wire: a second wire would re-present the first's dispatch,
    // still unconfirmed, as a possible repeat.
    const port = engine(posts);
    for (let i=0;i<2;i++) expect((await tick(port,{log})).outcome).not.toBe("failed");
    await vi.waitFor(() => expect(posts).toHaveLength(1));
  });

  it("an unreadable episode member leaves other destinations actionable", async () => {
    const primary = await repo.create({ sourceSession: "sender@fixture", destinationSession: "broken@fixture", body: "primary", nudge: false });
    const member = await repo.create({ sourceSession: "sender@fixture", destinationSession: "broken@fixture", body: "member", nudge: false });
    const key = "broken@fixture|member#1";
    for (const transitionNote of [
      `parked-owner wake reserved: ${key}; obligations ${primary.qitemId},${member.qitemId}`,
      `${REFUSED_PREFIX} ${key}; Refused: interactive prompt`,
    ]) repo.transitionLog.append({ qitemId: primary.qitemId, state: "pending", actorSession: "watchdog@system", transitionNote });
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run("{", member.qitemId);
    await refusal(); const posts: unknown[] = []; const port = engine(posts); const log = vi.fn();
    for (let i = 0; i < 2; i++) expect((await tick(port, { log })).outcome).not.toBe("failed");
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts)).toContain(episodeRows[0]);
    expect(JSON.stringify(posts)).not.toContain(primary.qitemId);
    expect(log.mock.calls.filter(([message]) => String(message).includes(member.qitemId))).toHaveLength(2);
  });

  it.each(["primary", "member"] as const)("an unreadable %s cannot retire an existing alert or clear its episode", async (which) => {
    await refusal(2); const posts: unknown[] = []; const port = engine(posts, false);
    await tick(port); const alert = alerts()[0]!;
    const badId = episodeRows[which === "primary" ? 0 : 1]!;
    const before = repo.listTransitions(alert.qitemId);
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run("{", badId);
    const log = vi.fn(); state = "clear";
    for (let i = 0; i < 2; i++) expect((await tick(port, { log })).outcome).not.toBe("failed");
    expect(repo.getById(alert.qitemId)?.state).toBe("pending");
    expect(repo.listTransitions(alert.qitemId)).toEqual(before);
    expect(notes(episodeRows[0]!).some(note => note.includes("interactive prompt cleared"))).toBe(false);
    expect(log.mock.calls.filter(([message]) => String(message).includes(badId))).toHaveLength(2);
    expect(posts).toEqual([]);
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run("[]", badId);
    await tick(port);
    expect(repo.getById(alert.qitemId)?.state).toBe("done");
  });

  // A two-hour reminder refused at the seat's prompt, recorded the way the watchdog engine records its attempts.
  function reminder(outcomes: Array<"refused" | "sent">) {
    const { jobId } = new WatchdogJobsRepository(db).register({ policy: "periodic-reminder", targetSession: seat, intervalSeconds: 7200,
      specYaml: `policy: periodic-reminder\ntarget:\n  session: ${seat}\ninterval_seconds: 7200\nmessage: sweep\n`, registeredBySession: seat });
    // Distinct default timestamps order history; tests crossing a queue clear marker must supply event times.
    const log = new WatchdogHistoryLog(db); let last = 0;
    const record = (outcome: "refused" | "sent", kind = "selection_prompt",
      evaluatedAt = new Date(last = Math.max(Date.now(), last + 1)).toISOString()) => log.record({ jobId, evaluatedAt, outcome,
      deliveryTargetSession: seat, deliveryStatus: outcome === "sent" ? "ok" : "failed",
      evaluationNotes: outcome === "refused" ? { deliveryReason: `Refused: '${seat}' is at an interactive prompt (${kind}). No text was sent.` } : null });
    outcomes.forEach(outcome => record(outcome));
    return { jobId, record };
  }

  it.each(["blocked", "unknown", "clear"] as const)("a handed-off choice alert preserves its owner's hold and wake when prompt state is %s", async observed => {
    reminder(["refused"]);
    const port = engine([], false);
    await tick(port);
    const original = alerts()[0]!;
    const { created: held } = await repo.handoff({ qitemId: original.qitemId,
      fromSession: original.destinationSession, toSession: "desk@fixture", nudge: false });
    repo.claim({ qitemId: held.qitemId, destinationSession: held.destinationSession });
    repo.update({ qitemId: held.qitemId, actorSession: held.destinationSession, state: "blocked",
      blockedOn: "external:owner-decision", wakeAfterSeconds: 21_600 });
    const before = db.prepare("SELECT * FROM queue_transition_wakes WHERE qitem_id = ?").all(held.qitemId);
    expect(before).toHaveLength(1);
    state = observed;
    await tick(port);
    await tick(port);
    expect(repo.getById(held.qitemId)).toMatchObject({ state: "blocked", blockedOn: "external:owner-decision" });
    expect(db.prepare("SELECT * FROM queue_transition_wakes WHERE qitem_id = ?").all(held.qitemId)).toEqual(before);
    expect(alerts().map(row => row.qitemId)).toEqual([held.qitemId]);
    // A retained choice refusal older than one retry interval still positively reads blocked when the oracle is unknown.
    expect(notes(held.qitemId).filter(note => note.startsWith("prompt escalation retained:"))).toHaveLength(observed === "clear" ? 1 : 0);
  });

  it("a handed-off choice alert remains the same open escalation", async () => {
    reminder(["refused"]);
    const port = engine([], false);
    await tick(port);
    const original = alerts()[0]!;
    const { created } = await repo.handoff({ qitemId: original.qitemId,
      fromSession: original.destinationSession, toSession: "desk@fixture", nudge: false });
    await tick(port);
    expect(alerts().map(row => row.qitemId)).toEqual([created.qitemId]);
    state = "clear";
    await tick(port);
    expect(repo.getById(created.qitemId)?.state).toBe("done");
    expect(notes(created.qitemId)).toContain("prompt escalation retired: the seat's prompt read clear; not a delivery receipt");
  });

  it("a held clear then owner close cannot suppress the same watchdog's later prompt", async () => {
    const epoch = Date.parse("2030-01-01T00:00:00Z");
    const at = (seconds: number) => new Date(epoch + seconds * 1000);
    vi.useFakeTimers({ toFake: ["Date"], now: at(0) });
    try {
      const { jobId, record } = reminder([]);
      const port = engine([], false);
      record("refused", "selection_prompt", at(0).toISOString());
      vi.setSystemTime(at(60));
      await tick(port, { now: at(60) });
      const original = alerts()[0]!;
      const { created: held } = await repo.handoff({ qitemId: original.qitemId,
        fromSession: original.destinationSession, toSession: "desk@fixture", nudge: false });
      repo.claim({ qitemId: held.qitemId, destinationSession: held.destinationSession });
      repo.update({ qitemId: held.qitemId, actorSession: held.destinationSession, state: "blocked",
        blockedOn: "external:owner-decision", wakeAfterSeconds: 21_600 });
      const wake = db.prepare("SELECT * FROM queue_transition_wakes WHERE qitem_id = ?").all(held.qitemId);
      vi.setSystemTime(at(90)); state = "clear";
      await tick(port, { now: at(90) });
      vi.setSystemTime(at(91));
      await tick(port, { now: at(91) });
      expect(repo.getById(held.qitemId)?.state).toBe("blocked");
      expect(db.prepare("SELECT * FROM queue_transition_wakes WHERE qitem_id = ?").all(held.qitemId)).toEqual(wake);
      vi.setSystemTime(at(95));
      repo.update({ qitemId: held.qitemId, actorSession: held.destinationSession, state: "done",
        closureReason: "no-follow-on", transitionNote: "owner finished the held decision" });
      vi.setSystemTime(at(100)); state = "unknown";
      record("refused", "selection_prompt", at(100).toISOString()); // No intervening delivered reminder.
      vi.setSystemTime(at(160));
      await tick(port, { now: at(160) });
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]!.qitemId).not.toBe(held.qitemId);
      expect(alerts()[0]!.tags).toContain(`prompt-episode:${seat}|watchdog:${jobId}|after:alert:${held.qitemId}`);
      expect(repo.getById(held.qitemId)?.state).toBe("done");
      expect(notes(held.qitemId).filter(note => note === "prompt escalation: the seat's prompt read clear")).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("a handoff with replaced tags and a manually closed successor stays final", async () => {
    reminder(["refused"]);
    const port = engine([], false);
    await tick(port);
    const original = alerts()[0]!;
    const { created } = await repo.handoff({ qitemId: original.qitemId,
      fromSession: original.destinationSession, toSession: "desk@fixture", tags: ["owner-decision"], nudge: false });
    repo.update({ qitemId: created.qitemId, actorSession: created.destinationSession,
      state: "done", closureReason: "no-follow-on" });
    await tick(port);
    expect(alerts()).toEqual([]);
  });

  it("a handed-off alert with no local successor does not re-alert locally", async () => {
    reminder(["refused"]);
    const port = engine([], false);
    await tick(port);
    const original = alerts()[0]!;
    db.prepare("UPDATE queue_items SET state = 'handed-off' WHERE qitem_id = ?").run(original.qitemId);
    await tick(port);
    expect(alerts()).toEqual([]);
  });

  it.each(["blocked", "unknown"] as const)("an ended watchdog episode retains its notice when prompt state is %s", async observed => {
    const { record } = reminder(["refused"]);
    const port = engine([], false);
    await tick(port);
    const alert = alerts()[0]!;
    record("sent");
    state = observed;
    await tick(port);
    await tick(port);
    expect(repo.getById(alert.qitemId)?.state).toBe("pending");
    expect(notes(alert.qitemId).filter(note => note.startsWith("prompt escalation retained:"))).toEqual([
      `prompt escalation retained: original episode ended; prompt ${observed}; not evidence of clearing`,
    ]);
  });

  it("an unknown prompt read is recorded without clearing the alert", async () => {
    await refusal();
    const port = engine([], false);
    await tick(port);
    const alert = alerts()[0]!;
    state = "unknown";
    await tick(port);
    await tick(port);
    expect(repo.getById(alert.qitemId)?.state).toBe("pending");
    expect(notes(alert.qitemId).filter(note => note.startsWith("prompt escalation retained:"))).toEqual([
      "prompt escalation retained: prompt state unknown; not evidence of clearing",
    ]);
  });

  it.each(["automatic-ended", "automatic-cleared", "manual"] as const)("only an unproven automatic retirement can restart a still-blocked reminder: %s", async kind => {
    reminder(["refused"]);
    const port = engine([], false);
    await tick(port);
    const alert = alerts()[0]!;
    if (kind === "automatic-cleared") repo.transitionLog.append({ qitemId: alert.qitemId, state: alert.state,
      actorSession: "wake-ladder@system", transitionNote: "prompt escalation: the seat's prompt read clear" });
    const manual = kind === "manual";
    repo.update({ qitemId: alert.qitemId, actorSession: manual ? alert.destinationSession : alert.sourceSession,
      state: "done", closureReason: "no-follow-on", transitionNote: manual ? "owner resolved" :
        "prompt escalation retired: prompt cleared or original episode ended; not a delivery receipt" });
    await tick(port);
    expect(alerts()).toHaveLength(kind === "automatic-ended" ? 1 : 0);
    if (kind === "automatic-ended") expect(alerts()[0]!.qitemId).not.toBe(alert.qitemId);
  });

  it("a reminder refused at a confirmed prompt reaches the seat's orchestrator without waiting for its next scheduled attempt", async () => {
    const posts: unknown[] = []; const port = engine(posts); const wakes: string[] = [];
    const opts = { resolveOrchestrator: () => "lead@fixture", attemptWake: async (_id: string, target: string) => { wakes.push(target); return "verified"; } };
    const { jobId, record } = reminder(["refused"]);
    await tick(port, opts);
    expect(alerts()).toHaveLength(1);
    record("refused");
    await tick(port, opts);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]?.destinationSession).toBe("lead@fixture");
    expect(alerts()[0]?.body).toContain(jobId);
    record("sent");
    await tick(port, opts);
    expect(alerts()).toHaveLength(1); // Delivery ended this job's run, not the positively observed prompt.
    state = "clear";
    await tick(port, opts);
    expect(alerts()).toEqual([]);
    expect(wakes).toEqual(["lead@fixture"]); expect(posts).toEqual([]);
  });

  it("a seat with no orchestrator: its twice-refused reminder reaches a person, never the blocked seat", async () => {
    const posts: unknown[] = []; const port = engine(posts);
    const { jobId } = reminder(["refused", "refused"]);
    await tick(port);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts)).toContain(jobId);
  });


  const toLead = (wakes: string[]) => ({ resolveOrchestrator: () => "lead@fixture",
    attemptWake: async (_id: string, target: string) => { wakes.push(target); return "verified"; } });

  it.each([[49, false], [50, false], [51, false], [51, true]] as const)("%i refusals after a delivered reminder stay one episode (first alert closed by hand: %s)", async (count, closed) => {
    const port = engine([]); const wakes: string[] = [];
    const { record } = reminder(["sent", "refused", "refused"]);
    await tick(port, toLead(wakes));
    const [alert] = alerts();
    if (closed) repo.update({ qitemId: alert!.qitemId, actorSession: "lead@fixture", state: "done", closureReason: "no-follow-on", transitionNote: "handled by hand" });
    for (let i = 2; i < count; i++) record("refused");
    await tick(port, toLead(wakes));
    expect(alerts().map(a => a.qitemId)).toEqual(closed ? [] : [alert!.qitemId]);
    expect(wakes).toEqual(["lead@fixture"]);
  });

  it.each([-1, 0])("a prompt that clears and comes back between reminders gets a fresh choice age (last old refusal at clear %i ms)", async lastOldOffset => {
    const clearAt = Date.parse("2030-01-01T00:00:00Z");
    const at = (offset: number) => new Date(clearAt + offset).toISOString();
    vi.useFakeTimers({ toFake: ["Date"], now: clearAt - 3 });
    try {
      const port = engine([]); const wakes: string[] = [];
      const { record } = reminder([]);
      vi.setSystemTime(clearAt);
      record("refused", "selection_prompt", at(-2));
      record("refused", "selection_prompt", at(lastOldOffset));
      await tick(port, toLead(wakes));
      const [first] = alerts();
      state = "clear"; await tick(port, toLead(wakes));
      expect(alerts()).toEqual([]);
      state = "unknown"; await tick(port, toLead(wakes));
      vi.setSystemTime(clearAt + 1);
      record("refused", "selection_prompt", at(1)); await tick(port, { ...toLead(wakes), now: new Date(clearAt + 1) });
      expect(alerts()).toEqual([]);
      await tick(port, { ...toLead(wakes), now: new Date(clearAt + 60_001) });
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]?.qitemId).not.toBe(first!.qitemId);
      expect(wakes).toEqual(["lead@fixture", "lead@fixture"]);
    } finally { vi.useRealTimers(); }
  });

  it("another job stopping while the prompt stays blocked doesn't restart an episode closed by hand", async () => {
    const port = engine([]); const wakes: string[] = [];
    const a = reminder(["sent", "refused", "refused"]);
    await tick(port, toLead(wakes));
    const [closedByHand] = alerts();
    repo.update({ qitemId: closedByHand!.qitemId, actorSession: "lead@fixture", state: "done", closureReason: "no-follow-on", transitionNote: "handled by hand" });
    const b = reminder(["refused", "refused"]);
    await tick(port, toLead(wakes));
    expect(alerts()).toHaveLength(1);
    const retained = alerts()[0]!.qitemId;
    new WatchdogJobsRepository(db).stop(b.jobId);
    await tick(port, toLead(wakes));
    expect(alerts().map(row => row.qitemId)).toEqual([retained]);
    a.record("refused"); a.record("refused");
    await tick(port, toLead(wakes));
    expect(alerts().map(row => row.qitemId)).toEqual([retained]);
    expect(alerts()[0]!.tags!.some(tag => tag.includes(`|watchdog:${a.jobId}|`))).toBe(false);
    expect(wakes).toEqual(["lead@fixture", "lead@fixture"]);
  });

  it("a prompt alert routed to a fallback still records a cleared prompt, so the next blocked episode alerts", async () => {
    const clearAt = Date.parse("2030-01-01T00:00:00Z");
    const at = (offset: number) => new Date(clearAt + offset).toISOString();
    // Queue transitions use Date, not tick's injected now. History times describe the causal sequence explicitly.
    vi.useFakeTimers({ toFake: ["Date"], now: clearAt - 4 });
    try {
      const port = engine([]); const wakes: string[] = [];
      const { record } = reminder([]);
      vi.setSystemTime(clearAt);
      record("sent", "selection_prompt", at(-3));
      record("refused", "selection_prompt", at(-2));
      record("refused", "selection_prompt", at(-1));
      await tick(port, toLead(wakes));
      const first = alerts()[0]!;
      repo.routeToFallback(first.qitemId, "backup@fixture", "lead removed");
      state = "clear"; await tick(port, toLead(wakes));
      expect(alerts()).toEqual([]);
      state = "blocked"; vi.setSystemTime(clearAt + 1);
      record("refused", "selection_prompt", at(1));
      record("refused", "selection_prompt", at(1));
      await tick(port, toLead(wakes));
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]!.qitemId).not.toBe(first.qitemId);
      expect(repo.getById(first.qitemId)?.state).toBe("done");
      expect(wakes).toEqual(["lead@fixture", "lead@fixture"]);
    } finally { vi.useRealTimers(); }
  });

  it("a reminder that joins a seat's existing prompt alert is named on it, and nothing is sent again", async () => {
    await refusal(); const port = engine([]); const wakes: string[] = [];
    await tick(port, toLead(wakes));
    const [alert] = alerts();
    const { jobId } = reminder(["refused", "refused"]);
    await tick(port, toLead(wakes));
    expect(alerts().map(a => a.qitemId)).toEqual([alert!.qitemId]);
    expect(notes(alert!.qitemId)).toContain(`wake-escalation watchdog reminders added: ${jobId}`);
    expect(wakes).toEqual(["lead@fixture"]);
  });

  // #81: a Claude seat at a choice prompt no hook announces (its weekly usage-limit dialog) holds open rows. Its own
  // evidence stays unknown, so before this only the transport's refusal knew, and nothing escalated.
  const choiceRefusal = `Refused: '${seat}' is at an interactive prompt (selection_prompt). A message must not select or approve it.`;

  it.each([1, 2])("a watchdog-only choice refusal reaches an owner after the bounded interval with %i recorded attempts and no hook", async count => {
    const { jobId } = reminder(Array(count).fill("refused")); state = "unknown";
    const posts: unknown[] = []; const to: string[] = []; const port = engine(posts, true, to);
    await tick(port, { now: new Date() });
    expect(alerts()).toEqual([]);
    await tick(port);
    expect(alerts()).toHaveLength(1);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(to).toEqual(["human-owner@external"]);
    expect(JSON.stringify(posts)).toContain(jobId);
  });

  it("frequent watchdog choice refusals keep their original age beyond the retained history window", async () => {
    const now = Date.now(); const { record } = reminder([]);
    for (let i = 69; i >= 0; i--) record("refused", "selection_prompt", new Date(now - i * 1000).toISOString());
    state = "unknown"; const posts: unknown[] = []; const port = engine(posts);
    await tick(port, { now: new Date(now + 1) });
    expect(alerts()).toHaveLength(1);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
  });

  it.each([1, 70])("a choice returning after a clear without a prior alert ages from its first uncleared refusal (%i returns)", async count => {
    const initial = Date.now() - 120_000; const clearAt = initial + 1_000; const returnedAt = clearAt + 1_000;
    const { jobId, record } = reminder([]); const posts: unknown[] = []; const port = engine(posts);
    let observedClear = false;
    const readPromptState = (_dest: string, refusedAt: string) => observedClear ? classifyPromptAfterRefusal({
      activity: "idle-at-prompt", needsInput: { count: 0, reason: null },
      needsInputEvidence: { rung: "lifecycle-hooks", observedAt: new Date(clearAt).toISOString() },
    }, refusedAt) : "unknown";
    record("refused", "selection_prompt", new Date(initial).toISOString());
    await tick(port, { readPromptState, now: new Date(initial) });
    observedClear = true;
    await tick(port, { readPromptState, now: new Date(clearAt) });
    expect(alerts()).toEqual([]); // Nothing existed for the clear tick to retire.
    for (let i = 0; i < count; i++) record("refused", "selection_prompt", new Date(returnedAt + i * 10).toISOString());
    await tick(port, { readPromptState, now: new Date(returnedAt + 59_999) });
    expect(alerts()).toEqual([]); expect(posts).toEqual([]);
    await tick(port, { readPromptState, now: new Date(returnedAt + 60_000) });
    expect(alerts()).toHaveLength(1);
    const alertId = alerts()[0]!.qitemId;
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts)).toContain(jobId);
    await tick(port, { readPromptState, now: new Date(returnedAt + 120_000) });
    expect(alerts().map(a => a.qitemId)).toEqual([alertId]); expect(posts).toHaveLength(1);
  });

  it("a watchdog choice refusal with current clearing evidence stays quiet", async () => {
    reminder(["refused"]); state = "clear"; const posts: unknown[] = [];
    await tick(engine(posts));
    expect(alerts()).toEqual([]); expect(posts).toEqual([]);
  });

  it("a watchdog's other refusal with unknown evidence cannot borrow a choice refusal's age", async () => {
    const now = Date.now(); const { record } = reminder([]);
    record("refused", "selection_prompt", new Date(now - 120_000).toISOString());
    record("refused", "permission_prompt", new Date(now - 1).toISOString());
    state = "unknown"; const posts: unknown[] = []; const port = engine(posts);
    await tick(port, { now: new Date(now) });
    expect(alerts()).toEqual([]);
    record("refused", "selection_prompt", new Date(now).toISOString());
    await tick(port, { now: new Date(now + 1) });
    expect(alerts()).toEqual([]); expect(posts).toEqual([]);
    await tick(port, { now: new Date(now + 60_000) });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
  });

  it("#81: a choice prompt no hook announces reaches the registry's first human after one retry interval, never the seat", async () => {
    const row = await refusal(1, choiceRefusal); state = "unknown";
    const posts: unknown[] = []; const to: string[] = []; const port = engine(posts, true, to);
    // Inside the interval: a prompt someone answers within seconds never escalates.
    await tick(port, { now: new Date() });
    expect(alerts()).toEqual([]);
    await tick(port);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    // The operator rung's only route is the human registry's first entry; the blocked seat is never typed into.
    expect(to).toEqual(["human-owner@external"]);
    expect(JSON.stringify(posts)).toContain("assigned work");
    expect(repo.getById(row.qitemId)?.state).toBe("in-progress");
    await tick(port); expect(posts).toHaveLength(1);
  });

  it("#81: other refusals with no evidence keep waiting for it, as before", async () => {
    await refusal(); state = "unknown"; const posts: unknown[] = []; const port = engine(posts);
    await tick(port); await tick(port);
    expect(alerts()).toEqual([]); expect(posts).toEqual([]);
  });

  it("#81: a choice prompt with newer clearing evidence stays quiet past the interval", async () => {
    await refusal(1, choiceRefusal); state = "clear"; const posts: unknown[] = []; const port = engine(posts);
    await tick(port);
    expect(alerts()).toEqual([]); expect(posts).toEqual([]);
    expect(notes(episodeRows[0]!).some(note => note.includes("interactive prompt cleared"))).toBe(true);
  });

  // An open refused episode at `who`, as the parked-owner policy records it; `at` backdates its notes.
  async function refusedEpisode(who: string, kind = "selection_prompt", at?: string, n = 1) {
    const row = await repo.create({ sourceSession: "sender@fixture", destinationSession: who, body: `work held by ${who}`, summary: `work held by ${who}`, nudge: false });
    const key = `${who}|fixture#${n}`;
    for (const transitionNote of [`${RESERVE_PREFIX} ${key}; obligations ${row.qitemId}`,
      `${REFUSED_PREFIX} ${key}; Refused: '${who}' is at an interactive prompt (${kind}). No text was sent.`]) {
      repo.transitionLog.append({ qitemId: row.qitemId, state: "pending", actorSession: "watchdog@system", transitionNote });
    }
    if (at) db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND (transition_note LIKE ? OR transition_note LIKE ?)")
      .run(at, row.qitemId, `${RESERVE_PREFIX}%`, `${REFUSED_PREFIX}%`);
    return row;
  }

  it("#81: seats blocked at a prompt together (a shared usage limit) post to the person once; the next posts after that alert retires", async () => {
    await refusedEpisode("first@fixture"); await refusedEpisode("second@fixture");
    const posts: unknown[] = []; const to: string[] = []; const port = engine(posts, true, to);
    const states: Record<string, "blocked" | "clear" | "unknown"> = { "first@fixture": "blocked", "second@fixture": "blocked" };
    const read = { readPromptState: (dest: string) => states[dest] ?? "unknown" };
    await tick(port, read); await tick(port, read);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    const dispatched = alerts().filter(a => notes(a.qitemId).some(n => n.includes("operator dispatched-to-engine")));
    const waiting = alerts().filter(a => notes(a.qitemId).some(n => n.includes("operator waiting on")));
    expect(dispatched).toHaveLength(1); expect(waiting).toHaveLength(1);
    expect(notes(waiting[0]!.qitemId).join("\n")).toContain(`operator waiting on ${dispatched[0]!.qitemId}`);
    expect(to).toEqual(["human-owner@external"]);
    const postedSeat = dispatched[0]!.tags!.find(t => t.startsWith("prompt-destination:"))!.slice("prompt-destination:".length);
    states[postedSeat] = "clear";
    await tick(port, read); await tick(port, read);
    expect(repo.getById(dispatched[0]!.qitemId)?.state).toBe("done");
    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect(to).toEqual(["human-owner@external", "human-owner@external"]);
  });

  it("#81: a permission prompt never waits behind a posted choice-prompt alert", async () => {
    await refusedEpisode("choice@fixture"); await refusedEpisode("approve@fixture", "permission_prompt");
    const posts: unknown[] = []; const port = engine(posts);
    const read = { readPromptState: () => "blocked" as const };
    await tick(port, read); await tick(port, read);
    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect(alerts().some(a => notes(a.qitemId).some(n => n.includes("operator waiting on")))).toBe(false);
  });

  const ago = (base: number, seconds: number) => new Date(base - seconds * 1000).toISOString();

  it.each(["selection_prompt", "permission_prompt"])("#81: a choice prompt cleared before a new %s refusal lends it no age", async kind => {
    const base = Date.now(); const clearedAt = Date.parse(ago(base, 2));
    await refusedEpisode("again@fixture", "selection_prompt", ago(base, 300), 1);
    await refusedEpisode("again@fixture", kind, ago(base, 1), 2);
    const posts: unknown[] = []; const port = engine(posts);
    // Evidence at T-2s cleared the first prompt; the new refusal at T-1s has nothing newer.
    await tick(port, { now: new Date(base), readPromptState: (_dest, refusedAt) => Date.parse(refusedAt) < clearedAt ? "clear" : "unknown" });
    expect(alerts()).toEqual([]); expect(posts).toEqual([]);
  });

  it("#81: a choice prompt that never cleared keeps its age when new work's refusal arrives", async () => {
    const base = Date.now();
    await refusedEpisode("again@fixture", "selection_prompt", ago(base, 300), 1);
    await refusedEpisode("again@fixture", "selection_prompt", ago(base, 1), 2);
    const posts: unknown[] = []; const port = engine(posts);
    await tick(port, { now: new Date(base), readPromptState: () => "unknown" });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
  });

  const toOps = { humanRung: "explicit-only" as const, loadHumanRegistry: () => ({ ok: true as const, entities: [] }) };

  it("#81: under explicit-only a choice-prompt alert stays with an agent operator seat; a permission prompt beside it still posts", async () => {
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "ops@fixture");
    try {
      await refusedEpisode("choice@fixture"); await refusedEpisode("approve@fixture", "permission_prompt");
      const posts: unknown[] = []; const port = engine(posts);
      const opts = { ...toOps, readPromptState: () => "blocked" as const };
      await tick(port, opts); await tick(port, opts);
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      await tick(port, opts); expect(posts).toHaveLength(1);
      expect(JSON.stringify(posts)).toContain("approve@fixture");
      const alertFor = (dest: string) => alerts().find(a => a.tags?.includes(`prompt-destination:${dest}`))!;
      expect(alertFor("choice@fixture").destinationSession).toBe("ops@fixture");
      expect(alertFor("choice@fixture").tags).toContain("prompt-kind:choice");
      expect(alertFor("approve@fixture").tags).not.toContain("prompt-kind:choice");
      expect(notes(alertFor("choice@fixture").qitemId).join("\n")).toContain("human rung explicit-only; not posted to a person");
    } finally { vi.unstubAllEnvs(); }
  });

  it("#81: a reminder refused twice at a choice prompt follows explicit-only too", async () => {
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "ops@fixture");
    try {
      const posts: unknown[] = []; const port = engine(posts);
      reminder(["refused", "refused"]);
      await tick(port, toOps);
      const [alert] = alerts();
      expect(alert?.tags).toContain("prompt-kind:choice");
      expect(notes(alert!.qitemId).join("\n")).toContain("human rung explicit-only; not posted to a person");
      expect(new DispatchBuffer(home).pending()).toEqual([]);
      expect(posts).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("#81: a permission prompt that joins a choice alert the explicit-only floor kept from a person still posts, once", async () => {
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "ops@fixture");
    try {
      await refusedEpisode("mixed@fixture", "selection_prompt", undefined, 1);
      const posts: unknown[] = []; const port = engine(posts);
      const opts = { ...toOps, readPromptState: () => "blocked" as const };
      await tick(port, opts);
      const [alert] = alerts();
      expect(posts).toEqual([]);
      await refusedEpisode("mixed@fixture", "permission_prompt", undefined, 2);
      await tick(port, { ...opts, now: new Date(Date.now() + 240_000) });
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      await tick(port, { ...opts, now: new Date(Date.now() + 360_000) }); expect(posts).toHaveLength(1);
      expect(alerts().map(a => a.qitemId)).toEqual([alert!.qitemId]);
      expect(alerts()[0]!.tags).not.toContain("prompt-kind:choice");
      expect(notes(alert!.qitemId).join("\n")).toContain("explicit-only floor");
    } finally { vi.unstubAllEnvs(); }
  });

  it("#81: a reminder whose latest refusal turns from a choice to a permission prompt still posts after the explicit-only floor", async () => {
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "ops@fixture");
    try {
      const posts: unknown[] = []; const port = engine(posts);
      const { record } = reminder(["refused", "refused"]);
      await tick(port, toOps);
      expect(posts).toEqual([]);
      record("refused", "permission_prompt");
      await tick(port, { ...toOps, now: new Date(Date.now() + 240_000) });
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      expect(alerts()[0]!.tags).not.toContain("prompt-kind:choice");
    } finally { vi.unstubAllEnvs(); }
  });

});
