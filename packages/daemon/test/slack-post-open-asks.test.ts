// #1679: after Slack is enabled, `rig slack post-open-asks` shows the asks still open that enable seeded as history, through
// ordinary delivery, and reports what became of each. Real SQLite (all migrations), the real queue, the real gateway wire
// over a recording fetch, the real dispatch buffer, seen store and quiet-hours release job. No Slack.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { makeQueuePorts, seedBacklogAsHistory } from "../src/domain/gateway/slack/queue-access.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/domain/gateway/slack/config.js";
import { buildSlackGatewayWire } from "../src/domain/gateway/slack/slack-subsystem.js";
import { OUTBOUND_OP, toPayload } from "../src/domain/gateway/slack/outbound-driver.js";
import { DispatchBuffer, dispatchBufferPath } from "../src/domain/gateway/dispatch-buffer.js";
import { SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { resolveSlackHandle, addHumanFragment, NO_HUMAN_CONFIGURED } from "../src/domain/gateway/human-registry.js";
import { removeParticipantEntry, setSharedChannel, sharedChannelAddresses } from "../src/domain/gateway/participants.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { HumanQuietStore } from "../src/domain/gateway/human-quiet-windows.js";
import { QUIET_RELEASE_POLICY, runQuietRelease } from "../src/domain/policies/quiet-release.js";
import { runDeliveryDigestFlush } from "../src/domain/policies/delivery-digest-flush.js";
import { buildDeferralFirePayload } from "../src/domain/gateway/operator-delivery-engine.js";
import { postOpenAsks, rePresentDecisionId } from "../src/domain/gateway/slack/open-asks.js";
import { gatewayRoutes } from "../src/routes/gateway.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const HUMAN = "human-alex";

function registryWith(prefs: Record<string, unknown>, subscriptions?: unknown[]) {
  return {
    ok: true as const,
    entities: [{
      entityId: HUMAN, class: "human" as const, displayName: "Alex", address: `${HUMAN}@external`,
      connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UALEX" }],
      prefs,
      ...(subscriptions ? { subscriptions } : {}),
    }],
  };
}

describe("rig slack post-open-asks through the gateway", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let registry: ReturnType<typeof registryWith>;
  let failPosts: boolean;
  let unreadablePosts: boolean;
  let historyFails: boolean;
  let historyReads: number;
  let postAttempts: number;
  const posts: Array<Record<string, unknown>> = [];
  const stops: Array<() => void> = [];

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    registry = registryWith({ deliveryClass: "B", availability: "available" });
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => registry });
    home = mkdtempSync(join(tmpdir(), "post-open-asks-"));
    posts.length = 0;
    failPosts = false;
    unreadablePosts = false;
    historyFails = false;
    historyReads = 0;
    postAttempts = 0;
  });
  afterEach(() => { for (const stop of stops.splice(0)) stop(); db.close(); rmSync(home, { recursive: true, force: true }); });

  function wire() {
    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER", secretsEnvFile: secrets }, home);
    const w = buildSlackGatewayWire({
      home, queueRepo: repo, registry: { loadHumanRegistry: () => registry, resolveSlackHandle }, outboundIntervalMs: 60_000,
      fetchImpl: async (url, init) => {
        if (String(url).includes("chat.postMessage")) {
          postAttempts += 1;
          if (failPosts) throw new TypeError("fetch failed");
          // Slack answered 200 and the body read then failed: the post may be in the channel.
          if (unreadablePosts) return new Response(new ReadableStream({ start(c) { c.error(new Error("timeout after 15000ms")); } }), { status: 200 });
          posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(JSON.stringify({ ok: true, ts: `1724.9${posts.length}` }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (String(url).includes("conversations.")) {
          historyReads += 1;
          if (historyFails) return new Response(JSON.stringify({ ok: false, error: "internal_error" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    stops.push(() => w.stop());
    return w;
  }

  let n = 0;
  async function park(): Promise<QueueItem> {
    const row = await repo.create({ sourceSession: "dev-qa@r", destinationSession: "orch-lead@r", body: `decision body ${++n}`, nudge: false });
    repo.update({ qitemId: row.qitemId, actorSession: "orch-lead@r", state: "blocked", blockedOn: `${HUMAN}@kernel`,
      summary: `Choose ${n}`, evidenceRef: `/proof/${n}.md`, transitionNote: "parked" });
    return row;
  }
  const seenPath = () => join(home, "state", "slack-outbound-seen.jsonl");
  /** What `rig slack enable` does to the backlog: every open alert is seeded as history, nothing posts. */
  const enable = () => seedBacklogAsHistory({ queue: makeQueuePorts(repo, { loadHumanRegistry: () => registry }),
    seen: new SeenStore(seenPath()), filter: { minimumLevel: "NOTICE" } });
  const run = (w: ReturnType<typeof wire>, waitMs = 3_000) => postOpenAsks({
    queueRepo: repo, home, loadHumanRegistry: () => registry, minimumLevelThatPosts: "NOTICE", actor: "operator@rig", waitMs,
    dispatch: (op, ref, payload, opts) => w.dispatcher.dispatch(op, ref, payload, opts),
  });
  const notes = (row: QueueItem) => repo.listTransitions(row.qitemId).map((t) => t.transitionNote ?? "");
  const keyOf = (row: QueueItem) => `${row.qitemId}:${repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)!.transitionId}`;
  const resultFor = (r: Awaited<ReturnType<typeof run>>, row: QueueItem) => r.asks.find((a) => a.qitemId === row.qitemId);

  it("posts each ask enable seeded, through ordinary delivery as itself, and reports it posted from its receipt", async () => {
    const rows = [await park(), await park()];
    expect((await enable()).seeded).toBe(2);
    const w = wire();
    w.startServices?.();
    expect(posts, "enable alone posts nothing").toHaveLength(0);

    const result = await run(w);
    expect(result.counts).toEqual({ posted: 2 });
    expect(posts).toHaveLength(2);
    for (const row of rows) {
      const key = keyOf(row);
      expect(resultFor(result, row)).toMatchObject({ outcome: "posted", reshown: true, recipient: `${HUMAN}@external` });
      expect(JSON.stringify(posts)).toContain(String(row.body));
      // In order on the row: who asked for it, then its own thread stamp and posted receipt for the same episode.
      const own = notes(row);
      const requested = own.findIndex((n) => n === `slack-re-present-requested notification_key=${key} by=operator@rig`);
      const receipt = own.findIndex((n) => n.startsWith(`slack-owner-notification-posted notification_key=${key} `));
      expect(requested).toBeGreaterThan(-1);
      expect(receipt).toBeGreaterThan(requested);
      // Its own thread: a reply there reaches this row.
      expect(own.some((n) => n.startsWith("slack-posted ") && n.endsWith(`conversation=${row.qitemId}`))).toBe(true);
      expect(repo.getById(row.qitemId)?.state, "a post is never an answer").toBe("blocked");
    }
    expect(new DispatchBuffer(home).pending()).toHaveLength(0);
  });

  it("running it again, or the same decision replayed, posts nothing more and reports already posted", async () => {
    const row = await park();
    await enable();
    const w = wire();
    expect((await run(w)).counts).toEqual({ posted: 1 });
    const again = await run(w);
    expect(again.counts).toEqual({ "already-posted": 1 });
    expect(resultFor(again, row)?.reshown).toBe(false);
    // A restart replaying the same decision converges on the one post.
    const [alert] = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listOpenAsks({ minimumLevel: "NOTICE" }));
    w.dispatcher.dispatch(OUTBOUND_OP, `${HUMAN}@external`, toPayload(alert!.item), { decisionId: rePresentDecisionId(keyOf(row)) });
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending()).toHaveLength(0));
    expect(posts).toHaveLength(1);
  });

  it("reports an ask asked at RECORD as below the floor and leaves an open ask ordinary delivery hasn't offered yet to it", async () => {
    registry = registryWith({ deliveryClass: "B", availability: "available" }, [{ destination: { connector: "slack" }, filter: { preset: "urgent-only" } }]);
    const quietAsk = await repo.create({ sourceSession: "dev-qa@r", destinationSession: `${HUMAN}@external`, summary: "Steering only", body: "a plain ask", evidenceRef: "/proof/steering.md", nudge: false });
    await enable();
    const fresh = await park(); // after enable: unseen, so the sweep owns it
    const w = wire();
    const result = await run(w, 0);
    expect(resultFor(result, quietAsk)).toMatchObject({ outcome: "below-floor", reshown: false, detail: expect.stringMatching(/RECORD/) });
    expect(resultFor(result, fresh)).toMatchObject({ outcome: "queued", reshown: false, detail: expect.stringMatching(/next sweep/) });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(posts, "the command offers neither").toHaveLength(0);
    expect(new DispatchBuffer(home).pending()).toHaveLength(0);
  });

  it("holds a routine ask in the person's quiet hours through the existing release, which posts it once quiet ends", async () => {
    const row = await park();
    await enable();
    const quiet = new HumanQuietStore(db);
    const now = new Date();
    quiet.setUntil(HUMAN, { until: new Date(now.getTime() + 3_600_000), timezone: "UTC", setBy: "test", now });
    const w = wire();
    const result = await run(w);
    expect(resultFor(result, row)).toMatchObject({ outcome: "held", detail: expect.stringMatching(/quiet hours/) });
    expect(posts).toHaveLength(0);
    const jobs = new WatchdogJobsRepository(db).listActive().filter((j) => j.policy === QUIET_RELEASE_POLICY);
    expect(jobs).toHaveLength(1);
    expect((await run(w)).counts, "a second run doesn't offer it again").toEqual({ held: 1 });

    quiet.end(HUMAN, { endedBy: "test", now: new Date() });
    await runQuietRelease({ queueRepo: repo, jobsRepo: new WatchdogJobsRepository(db), home, jobId: jobs[0]!.jobId,
      registry: { loadHumanRegistry: () => registry }, dispatch: (op, ref, payload, opts) => w.dispatcher.dispatch(op, ref, payload, opts as never) });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect((await run(w)).counts).toEqual({ "already-posted": 1 });
  });

  it("reports a transport failure per ask, keeps the row open with its receipt, and keeps the decision for another try", async () => {
    const row = await park();
    await enable();
    failPosts = true;
    const w = wire();
    const result = await run(w);
    expect(resultFor(result, row)).toMatchObject({ outcome: "transport-failed", reshown: true });
    expect(notes(row).some((n) => n.startsWith(`slack-owner-notification-transport-failed notification_key=${keyOf(row)} `))).toBe(true);
    expect(repo.getById(row.qitemId)?.state).toBe("blocked");
    expect(new DispatchBuffer(home).pending().map((d) => d.decisionId)).toEqual([rePresentDecisionId(keyOf(row))]);
    // Run again: still the same failure, from the kept decision; nothing new is minted.
    const again = await run(w, 0);
    expect(resultFor(again, row)).toMatchObject({ outcome: "transport-failed", reshown: false, detail: expect.stringMatching(/another try/) });
    expect(new DispatchBuffer(home).pending()).toHaveLength(1);
  });

  it("an ask Slack answered without a readable reply reads uncertain in every branch, never transport failed", async () => {
    const row = await park();
    await enable();
    unreadablePosts = true;
    const w = wire();
    const first = await run(w);
    expect(notes(row).some((n) => n.startsWith(`slack-owner-notification-transport-failed notification_key=${keyOf(row)} class=possibly-posted `))).toBe(true);
    expect(resultFor(first, row)).toMatchObject({ outcome: "uncertain", reshown: true, detail: "may already be in Slack (its reply couldn't be read)" });
    // Its decision is kept, so the gateway's next start checks Slack for the marker before any resend.
    const kept = await run(w, 0);
    expect(resultFor(kept, row)).toMatchObject({ outcome: "uncertain", reshown: false,
      detail: "may already be in Slack (its reply couldn't be read); the gateway checks Slack for its marker before any resend when it next starts" });
    // A buffer it can't read: the row's own record still says what's known.
    const bufferPath = dispatchBufferPath(home);
    const bufferBytes = readFileSync(bufferPath, "utf8");
    writeFileSync(bufferPath, "{ not json");
    const unreadableBuffer = await run(w, 0);
    expect(resultFor(unreadableBuffer, row)).toMatchObject({ outcome: "uncertain", reshown: false, detail: "may already be in Slack (its reply couldn't be read)" });
    writeFileSync(bufferPath, bufferBytes);
    // No decision left to resend: it says so.
    new DispatchBuffer(home).ack(rePresentDecisionId(keyOf(row)));
    const settled = await run(w, 0);
    expect(resultFor(settled, row)).toMatchObject({ outcome: "uncertain", reshown: false,
      detail: "may already be in Slack (its reply couldn't be read); no resend is pending" });
    for (const r of [first, kept, unreadableBuffer, settled]) expect(r.counts["transport-failed"]).toBeUndefined();
  });

  it("an ask whose quiet hours can't be read posts, saying so, and its row and the command say the quiet-hours setting was unconfirmed", async () => {
    const row = await park();
    await enable();
    const w = wire();
    // The delivery rules can't read the person's quiet hours. (A missing table reads as no quiet hours, so the read throws.)
    const unreadable = vi.spyOn(HumanQuietStore.prototype, "quietStateFor").mockImplementation(() => { throw new Error("database is locked"); });
    try {
      const result = await run(w);
      expect(resultFor(result, row)).toMatchObject({ outcome: "posted", reshown: true, detail: "posted; the person's quiet-hours setting was unconfirmed" });
      expect(posts).toHaveLength(1);
      expect(String(posts[0]!.text)).toContain("OpenRig couldn't read your quiet hours.");
      expect(new DispatchBuffer(home).pending(), "nothing is left queued").toHaveLength(0);
      expect(notes(row).some((n) => n.startsWith("slack-re-present-state-unavailable "))).toBe(false);
      expect(notes(row).some((n) => n.startsWith("slack-re-present-unconfirmed ")), "decided past the quiet read, not the broad catch").toBe(false);
      expect(notes(row).find((n) => n.startsWith(`slack-quiet-unreadable notification_key=${keyOf(row)} `))).toMatch(/database is locked/);
    } finally { unreadable.mockRestore(); }
    expect((await run(w)).counts, "a later run doesn't post it again").toEqual({ "already-posted": 1 });
  });

  it("an attempt log it can't read doesn't skip a readable quiet window: held, then released once with the repeat line", async () => {
    const row = await park();
    await enable();
    const [open] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listOpenAsks({ minimumLevel: "NOTICE" });
    const decisionId = rePresentDecisionId(keyOf(row));
    new DispatchBuffer(home).enqueue({ kind: "outbound_decision", decisionId, op: OUTBOUND_OP, entityBindingRef: `${HUMAN}@external`, payload: toPayload(open!.item) });
    mkdirSync(join(home, "state", "slack-attempted-decisions.jsonl"), { recursive: true }); // the attempt log exists, can't be read
    const now = new Date();
    new HumanQuietStore(db).setUntil(HUMAN, { until: new Date(now.getTime() + 3_600_000), timezone: "UTC", setBy: "test", now });
    const w = wire();
    w.startServices?.(); // replays the kept decision
    await vi.waitFor(() => expect(new WatchdogJobsRepository(db).listActive().filter((j) => j.policy === QUIET_RELEASE_POLICY)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(posts, "held for the person's quiet hours").toHaveLength(0);
    expect(notes(row).some((n) => n.startsWith("slack-re-present-state-unavailable ") || n.startsWith("slack-re-present-disposition "))).toBe(false);

    // Quiet ends with the attempt log still unreadable: the release posts it once, still saying it may repeat.
    new HumanQuietStore(db).end(HUMAN, { endedBy: "test", now: new Date() });
    const [job] = new WatchdogJobsRepository(db).listActive().filter((j) => j.policy === QUIET_RELEASE_POLICY);
    await runQuietRelease({ queueRepo: repo, jobsRepo: new WatchdogJobsRepository(db), home, jobId: job!.jobId,
      registry: { loadHumanRegistry: () => registry }, dispatch: (op, ref, payload, opts) => w.dispatcher.dispatch(op, ref, payload, opts as never) });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts[0])).toContain("Delivery may repeat after an earlier unconfirmed attempt.");
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending(), "the release isn't held by the unreadable log").toHaveLength(0));
    expect((await run(w, 0)).counts).toEqual({ "already-posted": 1 });
  });

  /** A re-shown ask kept in the buffer with its attempt log unreadable, replayed by a started wire. */
  async function replayWithUnreadableLog(row: QueueItem) {
    const [open] = (await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listOpenAsks({ minimumLevel: "NOTICE" }))
      .filter((e) => e.item.qitemId === row.qitemId);
    new DispatchBuffer(home).enqueue({ kind: "outbound_decision", decisionId: rePresentDecisionId(keyOf(row)), op: OUTBOUND_OP, entityBindingRef: `${HUMAN}@external`, payload: toPayload(open!.item) });
    mkdirSync(join(home, "state", "slack-attempted-decisions.jsonl"), { recursive: true });
    const w = wire();
    w.startServices?.();
    await vi.waitFor(() => expect(notes(row).some((n) => n.startsWith("slack-re-present-unconfirmed "))).toBe(true));
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending()).toHaveLength(0));
    return w;
  }

  it("an away person's deferred re-shown escalation keeps its repeat line when the fire posts it, and the unreadable log doesn't hold it", async () => {
    registry = registryWith({ deliveryClass: "B", availability: "away" });
    const row = await repo.create({ sourceSession: "dev-qa@r", destinationSession: "orch-lead@r", body: "urgent body", tags: ["escalation"], nudge: false });
    repo.update({ qitemId: row.qitemId, actorSession: "orch-lead@r", state: "blocked", blockedOn: `${HUMAN}@kernel`, summary: "Urgent", evidenceRef: "/proof/urgent.md", transitionNote: "parked" });
    await enable();
    const w = await replayWithUnreadableLog(row);
    expect(posts, "deferred for the away person, not posted yet").toHaveLength(0);
    // The fire, as startup dispatches it at its time.
    w.dispatcher.dispatch(OUTBOUND_OP, `${HUMAN}@external`, buildDeferralFirePayload(repo.getById(row.qitemId)!, keyOf(row)), { decisionId: `deferral:${keyOf(row)}` });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts[0])).toContain("Delivery may repeat after an earlier unconfirmed attempt.");
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending(), "the fire isn't held by the unreadable log").toHaveLength(0));
  });

  it("a re-shown ask the person gets in a digest keeps its repeat line when the flush posts it, and the unreadable log doesn't hold it", async () => {
    registry = registryWith({ deliveryClass: "C", availability: "available" });
    const row = await park();
    await enable();
    const w = await replayWithUnreadableLog(row);
    expect(posts, "contained in the digest, not posted yet").toHaveLength(0);
    expect(notes(row).some((n) => n.startsWith("delivery-decision: digest "))).toBe(true);
    const flushed = await runDeliveryDigestFlush({ queueRepo: repo, registry: { loadHumanRegistry: () => registry }, home, window: "4h",
      dispatch: (op, ref, payload, opts) => w.dispatcher.dispatch(op, ref, payload, opts as never) });
    expect(flushed.dispatched).toBe(1);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts[0])).toContain("Delivery may repeat after an earlier unconfirmed attempt.");
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending(), "the flush isn't held by the unreadable log").toHaveLength(0));
  });

  it("an ask whose state can't be checked, with no earlier attempt, posts once with that line and is reported posted, state unconfirmed", async () => {
    const row = await park();
    await enable();
    const readable = registry;
    const w = wire();
    w.startServices?.();
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry });
    const [open] = await ports.listOpenAsks({ minimumLevel: "NOTICE" });
    registry = { ok: false, error: "the human registry couldn't be read" } as never; // the ask's state can't be checked at post time
    w.dispatcher.dispatch(OUTBOUND_OP, `${HUMAN}@external`, toPayload(open!.item), { decisionId: rePresentDecisionId(keyOf(row)) });
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts[0])).toContain("OpenRig couldn't check that this ask is still open.");
    expect(JSON.stringify(posts[0]), "no earlier attempt, so no repeat line").not.toContain("Delivery may repeat");
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending()).toHaveLength(0));
    expect(notes(row).some((n) => n.startsWith("slack-re-present-state-unavailable "))).toBe(false);
    registry = readable;
    expect(resultFor(await run(w, 0), row)).toMatchObject({ outcome: "already-posted", detail: expect.stringMatching(/^posted; the ask's state/) });
  });

  it("an earlier decision still waiting for delivery is reported queued and isn't offered under a second id", async () => {
    const row = await park();
    await enable();
    const [alert] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listOpenAsks({ minimumLevel: "NOTICE" });
    new DispatchBuffer(home).enqueue({ kind: "outbound_decision", decisionId: "earlier-1", op: OUTBOUND_OP, entityBindingRef: `${HUMAN}@external`, payload: toPayload(alert!.item) });
    const w = wire(); // services not started: the earlier decision stays in the buffer
    const result = await run(w, 0);
    expect(resultFor(result, row)).toMatchObject({ outcome: "queued", reshown: false });
    expect(new DispatchBuffer(home).pending().map((d) => d.decisionId)).toEqual(["earlier-1"]);
  });

  it("X-F1: a dispatch buffer it can't read isn't taken as empty: nothing is offered and the buffer is left as it was", async () => {
    const row = await park();
    await enable();
    const bufferPath = dispatchBufferPath(home);
    mkdirSync(dirname(bufferPath), { recursive: true });
    writeFileSync(bufferPath, "{ not json");
    const w = wire();
    const result = await run(w, 0);
    expect(resultFor(result, row)).toMatchObject({ outcome: "state-unavailable", reshown: false, detail: expect.stringMatching(/^not offered: the gateway's dispatch buffer couldn't be read/) });
    expect(readFileSync(bufferPath, "utf8"), "the unreadable buffer isn't replaced").toBe("{ not json");
    expect(notes(row).some((n) => n.startsWith("slack-re-present-requested "))).toBe(false);
  });

  it("X-F1: a seen store it can't read doesn't promise the ordinary sweep, and nothing is offered", async () => {
    const row = await park();
    await enable(); // the ask is seeded, so the ordinary sweep won't offer it
    renameSync(seenPath(), `${seenPath()}.away`);
    mkdirSync(seenPath()); // exists, can't be read as a file
    const w = wire();
    const result = await run(w, 0);
    expect(resultFor(result, row)).toMatchObject({ outcome: "state-unavailable", reshown: false, detail: expect.stringMatching(/^not offered: the gateway's seen store couldn't be read/) });
    expect(resultFor(result, row)?.detail).not.toMatch(/sweep/);
    expect(new DispatchBuffer(home).pending()).toHaveLength(0);
  });

  it("X-F1: an earlier decision whose attempt record can't be read reads uncertain, not queued", async () => {
    const row = await park();
    await enable();
    const [open] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listOpenAsks({ minimumLevel: "NOTICE" });
    new DispatchBuffer(home).enqueue({ kind: "outbound_decision", decisionId: "earlier-2", op: OUTBOUND_OP, entityBindingRef: `${HUMAN}@external`, payload: toPayload(open!.item) });
    mkdirSync(join(home, "state", "slack-attempted-decisions.jsonl"), { recursive: true });
    const w = wire();
    const result = await run(w, 0);
    expect(resultFor(result, row)).toMatchObject({ outcome: "uncertain", reshown: false, detail: expect.stringMatching(/whether it reached Slack can't be read/) });
    expect(new DispatchBuffer(home).pending().map((d) => d.decisionId)).toEqual(["earlier-2"]);
  });

  it("X-F2: an attempted re-shown ask whose Slack outcome can't be confirmed, and whose state can't be read, posts once, marked as a possible repeat", async () => {
    const row = await park();
    await enable();
    const [open] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listOpenAsks({ minimumLevel: "NOTICE" });
    const decisionId = rePresentDecisionId(keyOf(row));
    // An earlier run offered it, the post was attempted, and its reply was lost: it's still in the buffer.
    new DispatchBuffer(home).enqueue({ kind: "outbound_decision", decisionId, op: OUTBOUND_OP, entityBindingRef: `${HUMAN}@external`, payload: toPayload(open!.item) });
    new SeenStore(join(home, "state", "slack-attempted-decisions.jsonl")).mark(decisionId, "attempted");
    const readable = registry;
    historyFails = true; // the replay's Slack scan is inconclusive
    registry = { ok: false, error: "the human registry couldn't be read" } as never; // and the current state can't be read
    const w = wire();
    w.startServices?.(); // replays the kept decision
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts[0]), "the post says it may repeat").toContain("Delivery may repeat after an earlier unconfirmed attempt.");
    expect(JSON.stringify(posts[0]), "and that the ask's state couldn't be checked").toContain("OpenRig couldn't check that this ask is still open.");
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending()).toHaveLength(0));
    expect(notes(row).some((n) => n.startsWith("slack-re-present-state-unavailable ") || n.startsWith("slack-re-present-disposition ")),
      "no not-posted record for an ask that may be in Slack").toBe(false);
    expect(notes(row).some((n) => n.startsWith("slack-re-present-unconfirmed "))).toBe(true);

    registry = readable;
    const result = await run(w, 0);
    expect(resultFor(result, row)).toMatchObject({ outcome: "already-posted", reshown: false,
      detail: expect.stringMatching(/^posted; an earlier attempt and the ask's state/) });
  });

  it("X-F3: on replay, an attempt log that can't be read posts the ask once, marked, and never records it as not posted", async () => {
    const row = await park();
    await enable();
    const [open] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listOpenAsks({ minimumLevel: "NOTICE" });
    const decisionId = rePresentDecisionId(keyOf(row));
    new DispatchBuffer(home).enqueue({ kind: "outbound_decision", decisionId, op: OUTBOUND_OP, entityBindingRef: `${HUMAN}@external`, payload: toPayload(open!.item) });
    mkdirSync(join(home, "state", "slack-attempted-decisions.jsonl"), { recursive: true }); // the attempt log exists, can't be read
    const readable = registry;
    registry = { ok: false, error: "the human registry couldn't be read" } as never; // and the current state can't be read
    const w = wire();
    w.startServices?.(); // replays the kept decision
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts[0]), "the post says it may repeat").toContain("Delivery may repeat after an earlier unconfirmed attempt.");
    expect(JSON.stringify(posts[0]), "and that the ask's state couldn't be checked").toContain("OpenRig couldn't check that this ask is still open.");
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending()).toHaveLength(0));
    expect(notes(row).some((n) => n.startsWith("slack-re-present-state-unavailable ") || n.startsWith("slack-re-present-disposition ")),
      "no not-posted record while whether it was attempted is unknown").toBe(false);
    expect(notes(row).find((n) => n.startsWith("slack-re-present-unconfirmed "))).toMatch(/attempt log couldn't be read/);

    registry = readable;
    const result = await run(w, 0);
    expect(resultFor(result, row)).toMatchObject({ outcome: "already-posted", reshown: false,
      detail: expect.stringMatching(/^posted; an earlier attempt and the ask's state/) });
  });

  it("with the attempt log unreadable, a re-shown ask makes one attempt per gateway run: a failed post waits for the next run", async () => {
    const row = await park();
    await enable();
    const [open] = await makeQueuePorts(repo, { loadHumanRegistry: () => registry }).listOpenAsks({ minimumLevel: "NOTICE" });
    const decisionId = rePresentDecisionId(keyOf(row));
    new DispatchBuffer(home).enqueue({ kind: "outbound_decision", decisionId, op: OUTBOUND_OP, entityBindingRef: `${HUMAN}@external`, payload: toPayload(open!.item) });
    mkdirSync(join(home, "state", "slack-attempted-decisions.jsonl"), { recursive: true });
    failPosts = true;
    const w = wire();
    w.startServices?.();
    await vi.waitFor(() => expect(postAttempts).toBe(1));
    // A second start of the same run, or the same decision offered again, doesn't post it again in this run.
    w.startServices?.();
    w.dispatcher.dispatch(OUTBOUND_OP, `${HUMAN}@external`, toPayload(open!.item), { decisionId });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(postAttempts).toBe(1);
    expect(new DispatchBuffer(home).pending().map((d) => d.decisionId)).toEqual([decisionId]);
    // The next run posts it once.
    failPosts = false;
    wire().startServices?.();
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(postAttempts).toBe(2);
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending()).toHaveLength(0));
  });

  it("at post time, a re-shown ask that's no longer current posts nothing and its row says why", async () => {
    const superseded = await park();
    const closed = await park();
    await enable();
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry });
    const items = new Map((await ports.listOpenAsks({ minimumLevel: "NOTICE" })).map((e) => [e.item.qitemId, e.item]));
    const w = wire();
    // Dispatched, then the world moved before it posted: a newer ask on one row, the other row closed.
    repo.update({ qitemId: superseded.qitemId, actorSession: "orch-lead@r", state: "in-progress", transitionNote: "picked up" });
    repo.update({ qitemId: superseded.qitemId, actorSession: "orch-lead@r", state: "blocked", blockedOn: `${HUMAN}@kernel`, transitionNote: "parked again" });
    repo.update({ qitemId: closed.qitemId, actorSession: "orch-lead@r", state: "done", closureReason: "no-follow-on", transitionNote: "done" });
    for (const row of [superseded, closed]) {
      const item = items.get(row.qitemId)!;
      w.dispatcher.dispatch(OUTBOUND_OP, `${HUMAN}@external`, toPayload(item), { decisionId: rePresentDecisionId(item.notificationKey!) });
    }
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending()).toHaveLength(0));
    expect(posts).toHaveLength(0);
    expect(notes(superseded)).toContain(`slack-re-present-disposition notification_key=${items.get(superseded.qitemId)!.notificationKey} reason=superseded`);
    expect(notes(closed)).toContain(`slack-re-present-disposition notification_key=${items.get(closed.qitemId)!.notificationKey} reason=row-not-active`);
  });

  // Nobody registered, one shared channel: a re-shown ask to it, and the operator removes the channel before it posts. The
  // alert list still reads (it lists every current shared channel's asks) and leaves the ask out, so it's no longer
  // anyone's current ask: it posts nowhere (never to the default channel instead), and its row says why.
  it("with nobody registered, a re-shown ask whose shared channel was removed before it posted posts nothing, and its row says why", async () => {
    registry = { ok: false, error: NO_HUMAN_CONFIGURED, noHumans: true } as never;
    expect(setSharedChannel("ops-room", { displayName: "Ops Room",
      channel: { connector: "slack", connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", channelId: "C-SHARED" } }, {}, home).ok).toBe(true);
    db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body,summary)
      VALUES ('q-room-1', '2026-01-01', '2026-01-01', 'dev-qa@r', 'ops-room@external', 'pending', 'an ask', 'Pick one')`).run();
    const key = `q-room-1:${db.prepare(`INSERT INTO queue_transitions(qitem_id,ts,state,actor_session,owner_notification_level,owner_notification_kind)
      VALUES ('q-room-1', '2026-01-01', 'pending', 'dev-qa@r', 'ALERT', 'human-required')`).run().lastInsertRowid}`;
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry, sharedChannels: () => sharedChannelAddresses(home) });
    const item = (await ports.listOpenAsks({ minimumLevel: "NOTICE" })).map((e) => e.item).find((i) => i.qitemId === "q-room-1");
    expect(item).toMatchObject({ notificationKey: key, destinationSession: "ops-room@external" });
    const w = wire();
    expect(removeParticipantEntry("ops-room", home, { kind: "shared-channel" }).ok).toBe(true);
    w.dispatcher.dispatch(OUTBOUND_OP, "ops-room@external", toPayload(item!), { decisionId: rePresentDecisionId(key) });
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending()).toHaveLength(0));
    expect(posts).toHaveLength(0);
    const rowNotes = repo.listTransitions("q-room-1").map((t) => t.transitionNote ?? "");
    expect(rowNotes.some((n) => n.startsWith(`slack-re-present-disposition notification_key=${key} `))).toBe(true);
    expect(rowNotes.some((n) => n.startsWith("slack-re-present-unconfirmed "))).toBe(false);
  });

  it("ignores Relay-primary asks even if seen state marks them seeded, while re-presenting Slack-primary and shared-channel asks", async () => {
    expect(
      addHumanFragment(
        {
          entityId: HUMAN,
          class: "human",
          displayName: "Alex",
          address: `${HUMAN}@external`,
          connectorBindings: [
            {
              kind: "slack",
              connectorRef: "primary",
              secretsRef: "env:SLACK_BOT_TOKEN",
              role: "primary",
              handle: "UALEX",
            },
          ],
          prefs: { deliveryClass: "B", availability: "available" },
        },
        home,
      ).ok,
    ).toBe(true);
    expect(
      addHumanFragment(
        {
          entityId: "human-sam",
          class: "human",
          displayName: "Sam",
          address: "human-sam@external",
          connectorBindings: [
            {
              kind: "relay",
              connectorRef: "wa-main",
              secretsRef: `file:${join(home, "relay.env")}`,
              role: "primary",
              handle: "sam_wa",
            },
          ],
          prefs: { deliveryClass: "B", availability: "available" },
        },
        home,
      ).ok,
    ).toBe(true);
    expect(
      setSharedChannel(
        "ops-room",
        {
          displayName: "Ops Room",
          channel: {
            connector: "slack",
            connectorRef: "primary",
            secretsRef: "env:SLACK_BOT_TOKEN",
            channelId: "C-SHARED",
          },
        },
        {},
        home,
      ).ok,
    ).toBe(true);

    registry = {
      ok: true as const,
      entities: [
        {
          entityId: HUMAN,
          class: "human" as const,
          displayName: "Alex",
          address: `${HUMAN}@external`,
          connectorBindings: [
            {
              kind: "slack" as const,
              connectorRef: "primary",
              secretsRef: "env:SLACK_BOT_TOKEN",
              role: "primary" as const,
              handle: "UALEX",
            },
          ],
          prefs: { deliveryClass: "B", availability: "available" },
        },
        {
          entityId: "human-sam",
          class: "human" as const,
          displayName: "Sam",
          address: "human-sam@external",
          connectorBindings: [
            {
              kind: "relay" as const,
              connectorRef: "wa-main",
              secretsRef: `file:${join(home, "relay.env")}`,
              role: "primary" as const,
              handle: "sam_wa",
            },
          ],
          prefs: { deliveryClass: "B", availability: "available" },
        },
      ],
    };

    const slackAsk = await park();
    const channelAsk = await repo.create({
      sourceSession: "dev-qa@r",
      destinationSession: "ops-room@external",
      summary: "Shared channel ask",
      body: "shared channel body",
      evidenceRef: "/proof/shared.md",
      nudge: false,
    });
    db.prepare(
      `INSERT INTO queue_transitions(qitem_id,ts,state,actor_session,owner_notification_level,owner_notification_kind)
       VALUES (?, '2026-01-01', 'pending', 'dev-qa@r', 'ALERT', 'human-required')`,
    ).run(channelAsk.qitemId);
    const relayAsk = await repo.create({
      sourceSession: "dev-qa@r",
      destinationSession: "orch-lead@r",
      body: "relay decision body",
      nudge: false,
    });
    repo.update({
      qitemId: relayAsk.qitemId,
      actorSession: "orch-lead@r",
      state: "blocked",
      blockedOn: "human-sam@kernel",
      summary: "Relay choice",
      evidenceRef: "/proof/relay.md",
      transitionNote: "parked on relay human",
    });

    // Even if all three episodes (including the Relay ask) are marked seeded-at-enable in seen store
    new SeenStore(seenPath()).seed([keyOf(slackAsk), keyOf(channelAsk), keyOf(relayAsk)], "seeded-at-enable");

    const w = wire();
    const result = await run(w);
    expect(result.asks.map((a) => a.qitemId).sort()).toEqual([channelAsk.qitemId, slackAsk.qitemId].sort());
    expect(resultFor(result, relayAsk)).toBeUndefined();
    expect(resultFor(result, slackAsk)).toMatchObject({ outcome: "posted", reshown: true, recipient: `${HUMAN}@external` });
    expect(resultFor(result, channelAsk)).toMatchObject({ outcome: "posted", reshown: true, recipient: "ops-room@external" });
    expect(posts).toHaveLength(2);
    expect(notes(relayAsk).some((n) => n.includes("slack-re-present-"))).toBe(false);
  });
});

describe("POST /slack/post-open-asks", () => {
  const homes: string[] = [];
  const databases: Database.Database[] = [];
  afterEach(() => {
    databases.splice(0).forEach((db) => db.close());
    homes.splice(0).forEach((home) => rmSync(home, { recursive: true, force: true }));
  });

  /** `person: false` is a channel-only setup: nobody registered, one shared Slack channel. */
  function fixture(enabled: boolean, opts: { person?: boolean } = {}) {
    const home = mkdtempSync(join(tmpdir(), "post-open-asks-route-"));
    homes.push(home);
    if (opts.person !== false) addHumanFragment({ entityId: "alex", class: "human", displayName: "Alex", address: "alex@external",
      connectorBindings: [{ kind: "slack", connectorRef: "main", secretsRef: "env:private-pointer", role: "primary" }],
      prefs: { deliveryClass: "B" } }, home);
    else expect(setSharedChannel("ops-room", { displayName: "Ops Room",
      channel: { connector: "slack", connectorRef: "main", secretsRef: "env:private-pointer", channelId: "COPSROOM" } }, {}, home).ok).toBe(true);
    saveConfig({ ...DEFAULT_CONFIG, enabled, secretsEnvFile: "private-pointer", channel: "C-private" }, home);
    const db = createDb();
    databases.push(db);
    migrate(db, ALL_MIGRATIONS);
    const queueRepo = new QueueRepository(db, new EventBus(db));
    /** An open ask to Alex (or another address), as the queue records one: the row and its ALERT notification. Returns its
     *  episode key. */
    const ask = (id: string, destination = "alex@external") => {
      db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body,summary)
        VALUES (?, '2026-01-01', '2026-01-01', 'author@rig', ?, 'pending', 'an ask', 'Pick one')`).run(id, destination);
      const result = db.prepare(`INSERT INTO queue_transitions(qitem_id,ts,state,actor_session,owner_notification_level,owner_notification_kind)
        VALUES (?, '2026-01-01', 'pending', 'author@rig', 'ALERT', 'human-required')`).run(id);
      return `${id}:${result.lastInsertRowid}`;
    };
    const dispatched: Array<{ decisionId?: string }> = [];
    let dispatchHook = () => {};
    const buffer = new DispatchBuffer(home);
    const subsystem = {
      restart: () => {},
      status: () => ({ state: enabled ? "active" : "stopped", connector: { outboundReady: enabled } }),
      // Accepted into the buffer, never delivered here: the route reports it queued, awaiting its receipt.
      dispatch: (op: string, ref: string, payload: unknown, opts?: { decisionId?: string }) => {
        dispatched.push({ decisionId: opts?.decisionId });
        dispatchHook();
        buffer.enqueue({ kind: "outbound_decision", decisionId: opts!.decisionId!, op, entityBindingRef: ref, payload });
        return { ok: true as const, decisionId: opts!.decisionId! };
      },
    };
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("queueRepo" as never, queueRepo as never);
      c.set("gatewaySubsystem" as never, subsystem as never);
      await next();
    });
    app.route("/", gatewayRoutes({ home }));
    const post = (body: object = {}) => app.request("/slack/post-open-asks", {
      method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "operator@rig" }, body: JSON.stringify(body),
    });
    return { home, ask, dispatched, post, onDispatch: (hook: () => void) => { dispatchHook = hook; } };
  }

  it("says nothing was shown when Slack isn't posting here, and changes nothing", async () => {
    const { post, dispatched } = fixture(false);
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "slack_not_posting", message: expect.stringMatching(/rig slack enable first/) });
    expect(dispatched).toHaveLength(0);
  });

  it("names a config file that isn't valid JSON instead of saying Slack isn't enabled", async () => {
    const { home, post, dispatched } = fixture(true);
    const file = join(home, "slack-connector.json");
    writeFileSync(file, "{ broken");
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "slack_not_posting", message: expect.stringContaining(`Slack config file at ${file} is malformed: `) });
    expect(dispatched).toHaveLength(0);
  });

  it("keeps the result when the config file breaks after the ask was offered", async () => {
    const { home, ask, dispatched, post, onDispatch } = fixture(true);
    const key = ask("q-open-1");
    new SeenStore(join(home, "state", "slack-outbound-seen.jsonl")).seed([key], "seeded-at-enable");
    onDispatch(() => writeFileSync(join(home, "slack-connector.json"), "{ broken"));

    const res = await post({ waitSeconds: 0 });
    expect(res.status).toBe(200);
    const body = await res.json() as { counts: Record<string, number>; receipt: Record<string, unknown> };
    expect(dispatched).toEqual([{ decisionId: `re-present:${key}` }]);
    expect(body.counts).toEqual({ queued: 1 });
    expect(body.receipt).toMatchObject({ effect: "applied", after: { active: true } });
  });

  it("offers a seeded ask under its fixed id, records the action with its actor and reason, and reports it queued", async () => {
    const { home, ask, dispatched, post } = fixture(true);
    const key = ask("q-open-1");
    new SeenStore(join(home, "state", "slack-outbound-seen.jsonl")).seed([key], "seeded-at-enable");

    const res = await post({ reason: "catching up after enable", waitSeconds: 0 });
    expect(res.status).toBe(200);
    const body = await res.json() as { asks: Array<Record<string, unknown>>; counts: Record<string, number>; receipt: Record<string, unknown> };
    expect(dispatched).toEqual([{ decisionId: `re-present:${key}` }]);
    expect(body.counts).toEqual({ queued: 1 });
    expect(body.asks[0]).toMatchObject({ qitemId: "q-open-1", outcome: "queued", reshown: true, recipient: "alex@external" });
    expect(body.receipt).toMatchObject({ action: "post-open-asks", actor: "operator@rig", reason: "catching up after enable", effect: "applied" });
  });

  // Enable goes ahead with nobody registered and seeds a shared channel's open asks, so this shows them there too.
  it("shows a shared channel's seeded ask when nobody is registered yet", async () => {
    const { home, ask, dispatched, post } = fixture(true, { person: false });
    const key = ask("q-channel-1", "ops-room@external");
    new SeenStore(join(home, "state", "slack-outbound-seen.jsonl")).seed([key], "seeded-at-enable");

    const res = await post({ waitSeconds: 0 });
    expect(res.status).toBe(200);
    const body = await res.json() as { asks: Array<Record<string, unknown>>; counts: Record<string, number> };
    expect(dispatched).toEqual([{ decisionId: `re-present:${key}` }]);
    expect(body.counts).toEqual({ queued: 1 });
    expect(body.asks[0]).toMatchObject({ qitemId: "q-channel-1", outcome: "queued", reshown: true, recipient: "ops-room@external" });
  });

  // A registry that can't be read isn't nobody registered: it still refuses, and says why, whether a folder above it can't
  // be searched or its fragments' folder can't be listed. Skipped for uid 0, which ignores file modes.
  it.skipIf(process.getuid?.() === 0).each([
    ["a folder above it can't be searched", ["gateway"], 0o600],
    ["its fragments' folder can't be listed", ["gateway", "humans"], 0o300],
  ] as const)("still refuses when the person registry can't be read, saying so: %s", async (_, target, mode) => {
    const { home, ask, dispatched, post } = fixture(true, { person: false });
    new SeenStore(join(home, "state", "slack-outbound-seen.jsonl")).seed([ask("q-channel-2", "ops-room@external")], "seeded-at-enable");
    mkdirSync(join(home, "gateway", "humans"), { recursive: true });
    chmodSync(join(home, ...target), mode);
    const res = await (async () => {
      try { return await post({ waitSeconds: 0 }); } finally { chmodSync(join(home, ...target), 0o755); }
    })();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "human_registry_unavailable",
      message: expect.stringContaining(`Can't tell whose asks are open: can't read the person registry at ${join(home, "gateway", "humans")} (EACCES)`) });
    expect(dispatched).toHaveLength(0);
  });
});
