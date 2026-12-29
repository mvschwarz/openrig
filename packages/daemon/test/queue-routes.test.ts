import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// A catalog that changes between two looks at it (the catalog-read race controls below). Armed for one path (and, if named, one
// call), the first such look runs as usual, then the change is made; unarmed, every call is the real one, unchanged.
const catalogRace = vi.hoisted(() => ({ path: "", on: "" as string, appear: () => {} }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watched = <K extends "existsSync" | "lstatSync" | "statSync" | "openSync">(name: K) => vi.fn((...args: unknown[]) => {
    const armed = catalogRace.path !== "" && args[0] === catalogRace.path && (!catalogRace.on || catalogRace.on === name);
    let result: unknown, failure: unknown, failed = false;
    try { result = (actual[name] as (...a: unknown[]) => unknown)(...args); } catch (error) { failure = error; failed = true; }
    if (armed) { catalogRace.path = ""; catalogRace.appear(); }
    if (failed) throw failure;
    return result;
  });
  return { ...actual, existsSync: watched("existsSync"), lstatSync: watched("lstatSync"), statSync: watched("statSync"), openSync: watched("openSync") };
});
import { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTransitionsArchiveSchema } from "../src/db/migrations/054_queue_transitions_archive.js";
import { archiveIdentityProvenanceSchema } from "../src/db/migrations/082_archive_identity_provenance.js";
import { identityPrincipalSchema } from "../src/db/migrations/140_identity_principal.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { queueTransferActivationSchema } from "../src/db/migrations/191_queue_transfer_activation.js";
import { queueTransitionsArchiveActorIndexSchema } from "../src/db/migrations/201_queue_transitions_archive_actor_index.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { i3IdentityProvenanceSchema } from "../src/db/migrations/067_i3_identity_provenance.js";
import { EventBus } from "../src/domain/event-bus.js";
import { listProjects } from "../src/domain/workspace/project-read.js";
import { ProjectReadError } from "../src/domain/workspace/project-catalog.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { DONE_CLOSURE_REASONS } from "@openrig/work-rules/hot-potato-enforcer";
import { queueRoutes } from "../src/routes/queue.js";
import { setSelfHostId, getSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { expectLimitParsing } from "./helpers/limit-query-cases.js";
import { noticeRosterReady } from "../src/domain/roster-ready-notice.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

function buildApp(opts: {
  eventBus: EventBus;
  queueRepo: QueueRepository;
  inboxHandler: InboxHandler;
  outboxHandler: OutboxHandler;
  settingsStore?: { resolveOne: (key: string) => { value: unknown } };
  /** The configured missions root, for routes that resolve work nodes. */
  slicesRoot?: string;
  /** The topology database, for routes that read a seat's recorded node. */
  db?: Database.Database;
}): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (opts.db) c.set("db" as never, opts.db as never);
    if (opts.slicesRoot) c.set("settingsStore" as never, { resolveOne: () => ({ value: opts.slicesRoot }) } as never);
    c.set("eventBus" as never, opts.eventBus);
    c.set("queueRepo" as never, opts.queueRepo);
    c.set("inboxHandler" as never, opts.inboxHandler);
    c.set("outboxHandler" as never, opts.outboxHandler);
    if (opts.settingsStore) c.set("settingsStore" as never, opts.settingsStore);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return app;
}

describe("queue routes", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let inbox: InboxHandler;
  let outbox: OutboxHandler;
  let app: Hono;
  let temporaryWorkspace: string | undefined;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      streamItemsSchema, // 067's stream_items ALTER needs its base table present
      queueItemsSchema,
      queueTransitionsSchema,
      queueTransitionsArchiveSchema, // retention's archive; the archived-row fallback tests need it
      watchdogJobsSchema,
      inboxEntriesSchema,
      outboxEntriesSchema,
      queueTargetRepoSchema, // OPR.0.3.2.20: required for attention=1&targetRepo=X composition tests
      queueItemSummarySchema,
      i3IdentityProvenanceSchema, // P21 §4 era-stamp column on the queue-spine stores (last: needs all 4 tables)
      archiveIdentityProvenanceSchema, // the archive carries the same column, which retention requires
      identityPrincipalSchema, // MCP attribution is preserved in both live and archived transitions
      missionControlActionsSchema,
      queueTransferActivationSchema,
      queueTransitionsArchiveActorIndexSchema,
    ]);
    createWakeContractTable(db);
    bus = new EventBus(db);
    queueRepo = new QueueRepository(db, bus);
    inbox = new InboxHandler(db, bus, queueRepo);
    outbox = new OutboxHandler(db);
    queueRepo.attachOutbox(outbox); // W1 MF2: handoff routes need a wake-intent store
    app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox });
  });

  afterEach(() => {
    db.close();
    if (temporaryWorkspace) fs.rmSync(temporaryWorkspace, { recursive: true, force: true });
    temporaryWorkspace = undefined;
  });

  it("finds candidate transition notes across live and archived review history before applying the limit", async () => {
    const commit = "a".repeat(40);
    const add = db.prepare(`INSERT INTO queue_items
      (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tags, body, target_repo)
      VALUES (?, '2020-01-01', '2020-01-01', ?, ?, 'done', 'routine', ?, ?, ?)`);
    const note = (verdict: string, candidate = commit) =>
      `{"schema":"aether.review/v1","commit":"${candidate}","verdict":"${verdict}"}`;
    const live = db.prepare(`INSERT INTO queue_transitions
      (qitem_id, ts, state, transition_note, actor_session, identity_provenance)
      VALUES (?, '2026-12-06', 'done', ?, ?, ?)`);
    const archived = db.prepare(`INSERT INTO queue_transitions_archive
      (transition_id, qitem_id, ts, state, transition_note, actor_session, identity_provenance, archived_at)
      VALUES (?, ?, '2020-01-01', 'done', ?, ?, 'transport:v1', '2026-12-07')`);
    const unrelated = note("PASS", "b".repeat(40));
    db.transaction(() => {
      for (let i = 0; i < 4_101; i++) {
        const id = `other-${i}`;
        add.run(id, "writer@team", "reviewer@team", '["review"]', "Old unrelated review", "app");
        live.run(id, unrelated, "reviewer@team", "transport:v1");
        archived.run(10_000 + i * 2, id, unrelated, "reviewer@team");
        archived.run(10_001 + i * 2, id, unrelated, "reviewer@team");
      }
      add.run("review-pass", "writer@team", "reviewer@team", '["review"]', commit, "app");
      live.run("review-pass", note("PASS"), "reviewer@team", "transport:v1");
      add.run("archived-fail", "writer@team", "former@team", '["review"]', "Reused prose row", "app");
      archived.run(9000, "archived-fail", note("FAIL", "\\u0061" + "a".repeat(39)), "former@team");
      db.exec(`INSERT INTO queue_transfer_ledger (
        record_id, side, kind, transfer_id, archive_digest, origin_host_id, origin_minted_at,
        destination_host_id, authorization_digest, mapping_digest, actor, recorded_at
      ) VALUES ('activation', 'destination', 'activated', 'transfer', 'archive', 'origin', '2026-12-01',
        'local', 'authorization', 'mapping', 'operator', '2026-12-06');
      INSERT INTO queue_transfer_transition_origins
        (transition_id, record_id, origin_transition_id, origin_host_id, origin_minted_at)
        VALUES (9000, 'activation', 42, 'origin', '2026-12-01');`);
      add.run("not-a-match", "writer@other", "reviewer@other", '["review"]', commit, "app");
      live.run("not-a-match", note("FAIL"), "reviewer@other", "transport:v1");
      add.run("outside-author", "writer@other", "reviewer@team", '["review"]', commit, "app");
      live.run("outside-author", note("FAIL"), "reviewer@team", "transport:v1");
      add.run("outside-reviewer", "writer@team", "reviewer@other", '["review"]', commit, "app");
      live.run("outside-reviewer", note("FAIL"), "reviewer@other", "transport:v1");
      add.run("other-rig-source", "writer@other@team", "reviewer@team", '["review"]', commit, "app");
      live.run("other-rig-source", note("FAIL"), "reviewer@team", "transport:v1");
      add.run("other-rig-destination", "writer@team", "reviewer@other@team", '["review"]', commit, "app");
      live.run("other-rig-destination", note("FAIL"), "reviewer@other@team", "transport:v1");
      add.run("host-qualified", "writer@team@remote", "reviewer@team@remote", '["review"]', commit, "app");
      live.run("host-qualified", note("PASS"), "reviewer@team@remote", "transport:v1");
      add.run("other-repo", "writer@team", "reviewer@team", '["review"]', commit, "other");
      live.run("other-repo", note("FAIL"), "reviewer@team", "transport:v1");
      add.run("wrong-tag", "writer@team", "reviewer@team", '["review-extra"]', commit, "app");
      live.run("wrong-tag", note("FAIL"), "reviewer@team", "transport:v1");
      add.run("names-only", "writer@team", "reviewer@team", '["review"]', commit, "app");
      live.run("names-only", note("FAIL"), "reviewer@team", null);
      live.run("names-only", note("FAIL"), "writer@team", "transport:v1");
    })();

    const query = `/api/queue/commit-transitions?rig=team&targetRepo=app&tag=review&commit=${commit}`;
    const full = await app.request(query);
    expect(full.status).toBe(200);
    const response = await full.json();
    expect(response).toMatchObject({ rig: "team", targetRepo: "app", tag: "review", commit, truncated: false });
    expect(response.matches.map((match: { qitemId: string }) => match.qitemId)).toEqual([
      "archived-fail", "host-qualified", "names-only", "review-pass",
    ]);
    expect(response.matches).toEqual(expect.arrayContaining([
      expect.objectContaining({ qitemId: "review-pass", namesCommit: true, transitionNote: note("PASS") }),
      expect.objectContaining({ qitemId: "archived-fail", namesCommit: false, transitionId: 9000,
        transitionNote: note("FAIL", "\\u0061" + "a".repeat(39)), identityProvenance: "transport:v1",
        importedFrom: { hostId: "origin", mintedAt: "2026-12-01", transitionId: 42 } }),
      expect.objectContaining({ qitemId: "host-qualified", actorSession: "reviewer@team@remote",
        transitionNote: note("PASS") }),
      expect.objectContaining({ qitemId: "names-only", namesCommit: true, transitionNote: null }),
    ]));
    expect(response.matches.at(-1)).not.toHaveProperty("importedFrom");
    const exact = await (await app.request(query + "&limit=4")).json();
    expect(exact.truncated).toBe(false);
    expect(exact.matches).toEqual(response.matches);
    const truncated = await (await app.request(query + "&limit=2")).json();
    expect(truncated.truncated).toBe(true);
    expect(truncated.matches).toHaveLength(2);
    expect((await app.request(query + "&limit=-1")).status).toBe(400);
    expect((await app.request("/api/queue/commit-transitions?rig=team")).status).toBe(400);
    for (const malformed of [commit.slice(1), commit.toUpperCase(), "z".repeat(40)]) {
      const invalid = await app.request(query.replace(commit, malformed));
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: "invalid_commit_transition_scope" });
    }
  });

  it.each(["queue_transitions", "queue_transitions_archive"] as const)(
    "returns a later MCP verdict from %s with its principal after an older transport PASS", async (table) => {
      const commit = "c".repeat(40);
      const principal = JSON.stringify({ source: "file", id: "reviewer-grant" });
      const note = (verdict: string) => JSON.stringify({ schema: "review/v1", commit, verdict });
      db.prepare(`INSERT INTO queue_items
        (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tags, body, target_repo)
        VALUES ('mcp-review', '2020-01-01', '2020-01-01', 'writer@team', 'reviewer@team',
          'done', 'routine', '["review"]', 'An older prose request', 'app')`).run();
      db.prepare(`INSERT INTO queue_transitions
        (transition_id, qitem_id, ts, state, transition_note, actor_session, identity_provenance)
        VALUES (1, 'mcp-review', '2026-12-06', 'done', ?, 'reviewer@team', 'transport:v1')`).run(note("PASS"));
      const archived = table === "queue_transitions_archive";
      const insert = db.prepare(`INSERT INTO ${table}
        (transition_id, qitem_id, ts, state, transition_note, actor_session, identity_provenance, identity_principal
          ${archived ? ", archived_at" : ""})
        VALUES (?, 'mcp-review', '2026-12-07', 'done', ?, ?, ?, ? ${archived ? ", '2026-12-08'" : ""})`);
      insert.run(2, note("FAIL"), "reviewer@team", "principal:v1", principal);
      insert.run(3, note("FAIL"), "writer@team", "principal:v1", principal);
      insert.run(4, note("FAIL"), "reviewer@team", null, principal);
      insert.run(5, note("FAIL"), "reviewer@team", "claimed:v1", principal);

      const response = await app.request(`/api/queue/commit-transitions?rig=team&targetRepo=app&tag=review&commit=${commit}&limit=2`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        truncated: false,
        matches: [
          { qitemId: "mcp-review", namesCommit: false, transitionId: 1, transitionNote: note("PASS"),
            identityProvenance: "transport:v1", identityPrincipal: null },
          { qitemId: "mcp-review", namesCommit: false, transitionId: 2, transitionNote: note("FAIL"),
            actorSession: "reviewer@team", identityProvenance: "principal:v1", identityPrincipal: principal },
        ],
      });
      const bounded = await app.request(`/api/queue/commit-transitions?rig=team&targetRepo=app&tag=review&commit=${commit}&limit=1`);
      expect(await bounded.json()).toMatchObject({ truncated: true, matches: [{ transitionId: 1 }] });
    },
  );

  it("creates a blocked queue row and timer through one create request without an immediate nudge", async () => {
    const response = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify({
        destinationSession: "worker@rig",
        body: "Wait for the remote task",
        blockedOn: "external:remote-task",
        wakeAfterSeconds: 90,
      }),
    });

    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result).toMatchObject({ state: "blocked", blockedOn: "external:remote-task", parkWarning: null });
    expect(result).not.toHaveProperty("parkReceipt");
    expect(queueRepo.getParkWakeStatus(result.qitemId)).toMatchObject({ kind: "timer", live: true });
    expect(db.prepare("SELECT COUNT(*) AS count FROM outbox_entries").get()).toMatchObject({ count: 0 });
  });

  it("creates a timed park without a blocker and reports a typed gate with no wake", async () => {
    const create = (body: Record<string, unknown>) => app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" }, body: JSON.stringify(body),
    });
    const timed = await create({ destinationSession: "worker@rig", body: "Remind me", wakeAfterSeconds: 45, nudge: false });
    expect(timed.status).toBe(201);
    const timedRow = await timed.json() as Record<string, any>;
    expect(timedRow).toMatchObject({ state: "blocked", blockedOn: null, parkWarning: null });
    expect(timedRow).not.toHaveProperty("parkReceipt");

    const gate = await create({ destinationSession: "worker@rig", body: "Wait for outside event", blockedOn: "external:release", nudge: false });
    expect(gate.status).toBe(201);
    expect(await gate.json()).toMatchObject({ state: "blocked", blockedOn: "external:release", parkWarning: null,
      advisories: [expect.objectContaining({ code: "park_without_wake" })] });
  });

  it("does not confirm a repeating timer that replaced the one-shot timer before the create response", async () => {
    // A re-park after the create commits swaps the requested one-shot timer for a repeating one on the same blocker and interval.
    let replacedWithRepeating = false;
    bus.subscribe((event) => {
      if (event.type !== "queue.created" || event.qitemId !== "qitem-create-repeating-timer" || replacedWithRepeating) return;
      queueRepo.update({ qitemId: event.qitemId, actorSession: "worker@rig", state: "blocked",
        blockedOn: "external:condition", wakeAfterSeconds: 90, wakeMaxSeconds: 360 });
      replacedWithRepeating = queueRepo.getParkSnapshot(event.qitemId).wake?.recoveryOwner === "queue-stuck-sweep";
    });

    const response = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify({
        qitemId: "qitem-create-repeating-timer",
        destinationSession: "worker@rig",
        body: "Wait for the timer",
        blockedOn: "external:condition",
        wakeAfterSeconds: 90,
        nudge: false,
      }),
    });

    expect(replacedWithRepeating).toBe(true);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ state: "blocked", blockedOn: "external:condition", parkWarning: { code: "qitem_park_not_confirmed" } });
  });

  it("does not confirm a stopped timer in the create response", async () => {
    const getParkSnapshot = queueRepo.getParkSnapshot.bind(queueRepo);
    let suppliedLiveTimer = false;
    vi.spyOn(queueRepo, "getParkSnapshot").mockImplementationOnce((qitemId) => {
      const snapshot = getParkSnapshot(qitemId);
      suppliedLiveTimer = snapshot.wake?.kind === "timer" && snapshot.wake.intervalSeconds === 90 && snapshot.wake.live;
      return { ...snapshot, wake: snapshot.wake ? { ...snapshot.wake, live: false } : null };
    });

    const response = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify({
        qitemId: "qitem-create-stopped-timer",
        destinationSession: "worker@rig",
        body: "Wait for the timer",
        blockedOn: "external:condition",
        wakeAfterSeconds: 90,
        nudge: false,
      }),
    });

    expect(suppliedLiveTimer).toBe(true);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      qitemId: "qitem-create-stopped-timer",
      state: "blocked",
      blockedOn: "external:condition",
      parkWarning: { code: "qitem_park_not_confirmed" },
    });
  });

  it("does not combine an earlier blocker with a same-interval re-park timer", async () => {
    const getParkSnapshot = queueRepo.getParkSnapshot.bind(queueRepo);
    vi.spyOn(queueRepo, "getParkSnapshot").mockImplementationOnce((qitemId) => {
      const snapshot = getParkSnapshot(qitemId);
      expect(snapshot.wake).toMatchObject({ kind: "timer", intervalSeconds: 90, live: true });
      return {
        ...snapshot,
        item: snapshot.item ? { ...snapshot.item, blockedOn: "external:earlier" } : null,
      };
    });

    const response = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify({
        qitemId: "qitem-create-repark-same-interval",
        destinationSession: "worker@rig",
        body: "Wait for the current blocker",
        blockedOn: "external:current",
        wakeAfterSeconds: 90,
        nudge: false,
      }),
    });

    expect(response.status).toBe(201);
    const reparkBody = await response.json() as { parkWarning?: { code?: string; message?: string } };
    expect(reparkBody).toMatchObject({
      qitemId: "qitem-create-repark-same-interval",
      state: "blocked",
      blockedOn: "external:earlier",
      parkWarning: {
        code: "qitem_park_not_confirmed",
        message: "The row is blocked, but the requested blocker or timer is not confirmed.",
      },
    });
    expect(reparkBody.parkWarning?.message).not.toContain("The row is live and may start early.");
  });

  it("same-ID park retries return the saved row and warning without adding a timer", async () => {
    const create = (body: Record<string, unknown>) => app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" }, body: JSON.stringify(body),
    });
    const base = { qitemId: "qitem-park-retry", destinationSession: "worker@rig", body: "Wait", blockedOn: "external:first", wakeAfterSeconds: 60, nudge: false };
    const first = await create(base);
    expect(first.status).toBe(201);
    const firstRow = await first.json() as Record<string, any>;
    expect(firstRow).toMatchObject({ parkWarning: null, state: "blocked", blockedOn: "external:first" });
    expect(firstRow).not.toHaveProperty("parkReceipt");

    const exact = await create(base);
    expect(exact.status).toBe(201);
    expect(await exact.json()).toMatchObject({
      qitemId: base.qitemId,
      state: "blocked",
      blockedOn: "external:first",
      parkWarning: {
        code: "qitem_park_not_confirmed",
        message: expect.stringContaining("this retry cannot confirm that its original blocker or timer matches the supplied park options"),
      },
    });

    const changed = await create({ ...base, blockedOn: "external:second", wakeAfterSeconds: 120 });
    expect(changed.status).toBe(201);
    expect(await changed.json()).toMatchObject({ state: "blocked", blockedOn: "external:first", parkWarning: { code: "qitem_park_not_confirmed" } });
    expect(db.prepare("SELECT COUNT(*) AS count FROM queue_items WHERE qitem_id = ?").get(base.qitemId)).toMatchObject({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM watchdog_jobs WHERE policy = 'periodic-reminder'").get()).toMatchObject({ count: 1 });
  });

  it("a changed body on a same-ID park retry returns the stored row without another timer", async () => {
    const create = (body: string) => app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify({
        qitemId: "qitem-park-retry-body",
        destinationSession: "worker@rig",
        body,
        blockedOn: "external:release",
        wakeAfterSeconds: 60,
        nudge: false,
      }),
    });
    const first = await create("saved body");
    expect(first.status).toBe(201);
    const retry = await create("new body");
    expect(retry.status).toBe(201);
    const result = await retry.json() as Record<string, any>;
    expect(result).toMatchObject({
      qitemId: "qitem-park-retry-body",
      body: "saved body",
      createWarning: { code: "qitem_body_not_saved", message: expect.stringContaining("The supplied body was not saved") },
      parkWarning: { code: "qitem_park_not_confirmed" },
    });
    expect(result).not.toHaveProperty("parkReceipt");
    expect(db.prepare("SELECT COUNT(*) AS count FROM queue_items WHERE qitem_id = ?").get("qitem-park-retry-body")).toMatchObject({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM watchdog_jobs WHERE policy = 'periodic-reminder'").get()).toMatchObject({ count: 1 });
  });

  it("keeps a parked create successful when its post-commit snapshot read fails, without adding a timer on retry", async () => {
    const qitemId = "qitem-park-snapshot-read-fails";
    const body = {
      qitemId,
      destinationSession: "worker@rig",
      body: "Wait for the release",
      blockedOn: "external:release",
      wakeAfterSeconds: 90,
      nudge: false,
    };
    vi.spyOn(queueRepo, "getParkSnapshot").mockImplementationOnce(() => {
      throw new Error("injected post-commit snapshot read failure");
    });
    const create = () => app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify(body),
    });

    const first = await create();
    expect(first.status).toBe(201);
    expect(await first.json()).toMatchObject({
      qitemId,
      state: "blocked",
      blockedOn: "external:release",
      parkWarning: { code: "qitem_park_not_confirmed" },
    });
    expect(await create().then((response) => response.json())).toMatchObject({ parkWarning: { code: "qitem_park_not_confirmed" } });
    expect(queueRepo.getById(qitemId)).toMatchObject({ state: "blocked", blockedOn: "external:release" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM queue_items WHERE qitem_id = ?").get(qitemId)).toMatchObject({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM watchdog_jobs WHERE policy = 'periodic-reminder'").get()).toMatchObject({ count: 1 });

  });

  it("returns the saved row with a warning when the first post-commit row read fails", async () => {
    const qitemId = "qitem-first-post-commit-read-fails";
    const original = queueRepo.getById.bind(queueRepo);
    let injected = false;
    vi.spyOn(queueRepo, "getById").mockImplementation((id, opts) => {
      if (id === qitemId && !db.inTransaction && !injected) {
        injected = true;
        throw new Error("injected first post-commit row read failure");
      }
      return original(id, opts);
    });
    const response = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify({
        qitemId, destinationSession: "worker@rig", body: "Wait for release",
        blockedOn: "external:release", wakeAfterSeconds: 90, nudge: false,
      }),
    });
    expect(response.status).toBe(201);
    expect(injected).toBe(true);
    const result = await response.json() as Record<string, any>;
    expect(result).toMatchObject({
      qitemId,
      state: "blocked",
      blockedOn: "external:release",
      parkWarning: { code: "qitem_park_not_confirmed", message: expect.stringContaining("could not confirm its current park status") },
    });
    expect(result).not.toHaveProperty("parkReceipt");
    expect(queueRepo.getParkWakeStatus(qitemId)).toMatchObject({ kind: "timer", live: true, intervalSeconds: 90 });
  });

  it("keeps ordinary same-ID create output free of a park advisory for an existing parked row", async () => {
    const qitemId = "qitem-ordinary-retry-after-park";
    const first = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify({
        qitemId, destinationSession: "worker@rig", body: "Wait",
        blockedOn: "external:release", nudge: false,
      }),
    });
    expect(first.status).toBe(201);
    const firstRow = await first.json() as Record<string, any>;
    expect(firstRow.advisories).toEqual(expect.arrayContaining([expect.objectContaining({ code: "park_without_wake" })]));
    expect(firstRow).toMatchObject({ parkWarning: null });
    const ordinaryRetry = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify({ qitemId, destinationSession: "worker@rig", body: "Wait" }),
    });
    expect(ordinaryRetry.status).toBe(201);
    const result = await ordinaryRetry.json() as Record<string, any>;
    expect(result.qitemId).toBe(qitemId);
    expect(result).not.toHaveProperty("parkWarning");
    expect(result.advisories ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ code: "park_without_wake" })]));
  });

  it("rejects a non-string blockedOn with a field error before creating a row", async () => {
    const response = await app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
      body: JSON.stringify({ destinationSession: "worker@rig", body: "Invalid blocker", blockedOn: 42 }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_blocked_on", field: "blockedOn" });
    expect(queueRepo.list()).toHaveLength(0);
  });

  it("rejects empty or whitespace blockedOn at the raw create boundary", async () => {
    for (const blockedOn of ["", " \t\n"]) {
      const response = await app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig" },
        body: JSON.stringify({ destinationSession: "worker@rig", body: "Invalid blocker", blockedOn }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_blocked_on", field: "blockedOn" });
      expect(queueRepo.list()).toHaveLength(0);
    }
  });

  describe("#4541: a park on a blank blocker", () => {
    const post = async (qitemId: string, body: Record<string, unknown>) => {
      const response = await app.request(`/api/queue/${qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "worker@rig" }, body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const blankAdvisory = (body: Record<string, any>) => (body.advisories ?? []).find((advisory: { code?: string }) => advisory.code === "blank_blocker");
    const armedTimer = (qitemId: string) => {
      const wake = db.prepare("SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND phase = 'armed' ORDER BY transition_id DESC")
        .get(qitemId) as { wake_ref: string } | undefined;
      return wake ? { ref: wake.wake_ref, job: db.prepare("SELECT interval_seconds, state FROM watchdog_jobs WHERE job_id = ?").get(wake.wake_ref) } : undefined;
    };
    async function claimed() {
      const row = await queueRepo.create({ sourceSession: "orch@rig", destinationSession: "worker@rig", body: "Gated", nudge: false });
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "worker@rig" });
      return row.qitemId;
    }

    it.each([
      ["", undefined], ["   ", undefined], ["", 600], ["   ", 600],
    ] as const)("blockedOn %j with wakeAfterSeconds %j parks as sent, registers the timer when asked, and warns", async (blank, wakeAfterSeconds) => {
      const id = await claimed();
      const { status, body } = await post(id, { state: "blocked", blockedOn: blank, transitionNote: "parked", ...(wakeAfterSeconds ? { wakeAfterSeconds } : {}) });
      expect(status).toBe(200);
      expect(body).toMatchObject({ state: "blocked", blockedOn: blank });
      expect(queueRepo.getById(id)).toMatchObject({ state: "blocked", blockedOn: blank });
      const advisory = blankAdvisory(body);
      expect(advisory).toMatchObject({ qitemId: id, blockedOn: blank, message: expect.stringContaining("parked on a blank blocker") });
      if (wakeAfterSeconds) {
        const timer = armedTimer(id);
        expect(timer?.job).toMatchObject({ interval_seconds: 600, state: "active" });
        expect(advisory.message).toContain(`Its timed wake (watchdog:${timer!.ref}) is due ${body.waiting.nextBackstop.dueAt}`);
      } else {
        expect(armedTimer(id)).toBeUndefined();
        expect(advisory.message).toContain("No timed wake is set");
      }
    });

    it("warns on a blank blocker restored from the park before a claim, and an explicit blocker still replaces it", async () => {
      const id = await claimed();
      expect((await post(id, { state: "blocked", blockedOn: "   ", transitionNote: "parked" })).status).toBe(200);
      queueRepo.claim({ qitemId: id, destinationSession: "worker@rig" });
      expect(queueRepo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });

      const restored = await post(id, { state: "blocked", transitionNote: "parked again" });
      expect(restored.status).toBe(200);
      expect(restored.body).toMatchObject({ state: "blocked", blockedOn: "   " });
      expect(blankAdvisory(restored.body)).toMatchObject({ blockedOn: "   " });

      const replaced = await post(id, { state: "blocked", blockedOn: "external:vendor-fix", transitionNote: "waiting on the vendor" });
      expect(replaced.status).toBe(200);
      expect(replaced.body).toMatchObject({ state: "blocked", blockedOn: "external:vendor-fix" });
      expect(blankAdvisory(replaced.body)).toBeUndefined();
    });
  });

  describe("#4868: a park on an untyped blocker is looked up by its full id", () => {
    const post = async (qitemId: string, body: Record<string, unknown>) => {
      const response = await app.request(`/api/queue/${qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "worker@rig" }, body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const noLocalItem = (body: Record<string, any>) => (body.advisories ?? []).find((advisory: { code?: string }) => advisory.code === "blocker_no_local_item");
    async function claimed() {
      const row = await queueRepo.create({ sourceSession: "orch@rig", destinationSession: "worker@rig", body: "Gated", nudge: false });
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "worker@rig" });
      return row.qitemId;
    }

    it("refuses a park on a local custom-id row that is closed (blocker_not_live), as it does for a qitem- id", async () => {
      const dead = await queueRepo.create({ qitemId: "fc-4868-closed", sourceSession: "orch@rig", destinationSession: "worker@rig", body: "done work", nudge: false });
      queueRepo.claim({ qitemId: dead.qitemId, destinationSession: "worker@rig" });
      queueRepo.update({ qitemId: dead.qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on" });
      const id = await claimed();
      const { status, body } = await post(id, { state: "blocked", blockedOn: "fc-4868-closed", wakeAfterSeconds: 1800, transitionNote: "parked" });
      expect(status).toBeGreaterThanOrEqual(400);
      expect(body).toMatchObject({ error: "blocker_not_live", rejectedBlocker: "fc-4868-closed", blockerState: "done" });
      expect(queueRepo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    });

    it("accepts a park on a live local custom-id row with no warning, and it lifts when that row closes", async () => {
      const live = await queueRepo.create({ qitemId: "fc-4868-live", sourceSession: "orch@rig", destinationSession: "worker@rig", body: "upstream", nudge: false });
      const id = await claimed();
      const { status, body } = await post(id, { state: "blocked", blockedOn: "fc-4868-live", transitionNote: "parked" });
      expect(status).toBe(200);
      expect(body).toMatchObject({ state: "blocked", blockedOn: "fc-4868-live" });
      expect(noLocalItem(body)).toBeUndefined();
      queueRepo.claim({ qitemId: live.qitemId, destinationSession: "worker@rig" });
      queueRepo.update({ qitemId: live.qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on" });
      expect(queueRepo.getById(id)!.state).not.toBe("blocked");
    });

    it.each([undefined, 1800])("accepts a park on an untyped name with no local row (wakeAfterSeconds %j) and warns that nothing here resumes it", async (wakeAfterSeconds) => {
      const id = await claimed();
      const { status, body } = await post(id, { state: "blocked", blockedOn: "fc-4868-on-another-host", transitionNote: "parked",
        ...(wakeAfterSeconds ? { wakeAfterSeconds } : {}) });
      expect(status).toBe(200);
      expect(body).toMatchObject({ state: "blocked", blockedOn: "fc-4868-on-another-host" });
      expect(queueRepo.getById(id)).toMatchObject({ state: "blocked", blockedOn: "fc-4868-on-another-host" });
      const advisory = noLocalItem(body);
      expect(advisory).toMatchObject({ qitemId: id, blockedOn: "fc-4868-on-another-host" });
      expect(advisory.message).toContain("fc-4868-on-another-host");
      expect(advisory.message).toContain("external:<host>/<id>");
      expect(advisory.message).toContain("--wake-after");
      expect(advisory.message).toContain("--wake-watchdog");
      expect(advisory.message).toMatch(/reminder to check the remote task, not an automatic watch/);
    });

    it("keeps blocker_not_found for a missing qitem- id, unchanged", async () => {
      const id = await claimed();
      const { status, body } = await post(id, { state: "blocked", blockedOn: "qitem-19990101000000-deadbeef", transitionNote: "parked" });
      expect(status).toBeGreaterThanOrEqual(400);
      expect(body).toMatchObject({ error: "blocker_not_found", rejectedBlocker: "qitem-19990101000000-deadbeef" });
      expect(body.message).toContain("external:<host>/<id> with --wake-watchdog or --wake-after");
      expect(queueRepo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    });

    it.each(["getById", "isPersonAddress"] as const)("keeps the successful park response, without the warning, when the advice read (%s) fails after the update", async (method) => {
      const id = await claimed();
      let committed = false;
      const realUpdate = queueRepo.update.bind(queueRepo);
      vi.spyOn(queueRepo, "update").mockImplementation((input) => { const item = realUpdate(input); committed = true; return item; });
      const realRead = queueRepo[method].bind(queueRepo) as (value: string) => unknown;
      vi.spyOn(queueRepo, method).mockImplementation(((value: string) => {
        if (committed && value === "fc-4868-on-another-host") throw new Error("advice read failed");
        return realRead(value);
      }) as never);
      const { status, body } = await post(id, { state: "blocked", blockedOn: "fc-4868-on-another-host", wakeAfterSeconds: 1800, transitionNote: "parked" });
      expect(status).toBe(200);
      expect(body).toMatchObject({ qitemId: id, state: "blocked", blockedOn: "fc-4868-on-another-host", parkTimerRecorded: true });
      expect(noLocalItem(body)).toBeUndefined();
      vi.restoreAllMocks();
      expect(queueRepo.getById(id)).toMatchObject({ state: "blocked", blockedOn: "fc-4868-on-another-host" });
      expect(queueRepo.getParkWakeStatus(id)).toMatchObject({ kind: "timer", live: true, intervalSeconds: 1800 });
    });

    it("leaves typed gates, blank blockers and person addresses without the new warning", async () => {
      const gate = await post(await claimed(), { state: "blocked", blockedOn: "external:other-host/fc-4868", transitionNote: "parked" });
      expect(gate.status).toBe(200);
      expect(gate.body.advisories).toEqual([expect.objectContaining({ code: "park_without_wake" })]);

      const malformed = await post(await claimed(), { state: "blocked", blockedOn: "external:", transitionNote: "parked" });
      expect(malformed.body).toMatchObject({ error: "blocker_malformed" });

      const blank = await post(await claimed(), { state: "blocked", blockedOn: "   ", transitionNote: "parked" });
      expect(blank.status).toBe(200);
      expect(blank.body.advisories).toEqual([expect.objectContaining({ code: "blank_blocker" })]);

      const person = await post(await claimed(), { state: "blocked", blockedOn: "human-founder@kernel", summary: "Approve?",
        evidenceRef: "proof/4868.md", transitionNote: "parked" });
      expect(person.status).toBe(200);
      expect(person.body).toMatchObject({ state: "blocked", blockedOn: "human-founder@kernel" });
      expect(noLocalItem(person.body)).toBeUndefined();
    });
  });

  it("`POST /:qitemId/fallback` keeps today's behaviour: it passes no guard, moves the row as before, and stages no fallback wake.", async () => {
    const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
    const spy = vi.spyOn(queueRepo, "routeToFallback");
    // Guard and wake fields in the body are not read by the route: the row is pending, not in-progress, and moves.
    const res = await app.request(`/api/queue/${row.qitemId}/fallback`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fallbackDestination: "c@r", reason: "b@r unreachable", expectState: "in-progress", expectDestination: "z@r", wake: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ qitemId: row.qitemId, state: "pending", destinationSession: "c@r", chainOfRecord: ["fallback-from:b@r"] });
    expect(spy.mock.calls).toEqual([[row.qitemId, "c@r", "b@r unreachable"]]);
    const wakes = db.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE 'wake-intent-fallback-%'").all(row.qitemId);
    expect(wakes).toEqual([]);
  });

  it.each(["create", "handoff", "handoff-and-complete"])("keeps committed %s successful when the destination advisory throws", async (verb) => {
    queueRepo = new QueueRepository(db, bus, {
      destinationAdvisory: () => { throw Object.assign(new Error("membership unavailable"), { code: "SQLITE_BUSY" }); },
    });
    queueRepo.attachOutbox(outbox);
    app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox });
    const source = verb === "create" ? null : await queueRepo.create({
      sourceSession: "a@r", destinationSession: "a@r", body: "source", nudge: false,
    });
    const response = await app.request(source ? `/api/queue/${source.qitemId}/${verb}` : "/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
      body: JSON.stringify(source ? { toSession: "typo@r", nudge: false } : { destinationSession: "typo@r", body: "committed", nudge: false }),
    });
    expect(response.status).toBe(201);
    const result = await response.json();
    expect(result.advisories).toBeUndefined();
    const created = result.created ?? result;
    expect(queueRepo.getById(created.qitemId)?.destinationSession).toBe("typo@r");
    expect(queueRepo.list()).toHaveLength(source ? 2 : 1);
    if (source) expect(queueRepo.getById(source.qitemId)?.state).toBe(verb === "handoff" ? "handed-off" : "done");
  });

  function createWakeContractTable(database: Database.Database): void {
    database.exec(`
      CREATE TABLE queue_transition_wakes (
        transition_id INTEGER PRIMARY KEY,
        qitem_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        wake_kind TEXT NOT NULL,
        wake_ref TEXT NOT NULL,
        delivery_status TEXT
      );
      CREATE INDEX idx_queue_transition_wakes_qitem ON queue_transition_wakes(qitem_id, transition_id);
      CREATE INDEX idx_queue_transition_wakes_ref ON queue_transition_wakes(wake_ref, phase);
    `);
  }

  it.each((["done", "handed-off"] as const).flatMap(state =>
    (["missing", "unrelated", "wrong-owner", "remote-qualified"] as const).map(mode => ({ state, mode }))))(
    "records generic handoff with unverified custody advice ($state / $mode) without creating work", async ({ state, mode }) => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "continue", nudge: false });
      queueRepo.claim({ qitemId: source.qitemId, destinationSession: "b@r" });
      const successor = mode === "missing" ? null : await queueRepo.create({
        sourceSession: "b@r", destinationSession: mode === "wrong-owner" ? "other@r" : "next@r",
        body: "follow-on", nudge: false,
        chainOfRecord: mode === "unrelated" ? [] : [source.qitemId],
      });
      const transitions = queueRepo.listTransitions(source.qitemId);
      const events = bus.replayAll(0);
      const closureTarget = mode === "remote-qualified" ? `${successor!.qitemId}@remote` : "next@r";
      const res = await app.request(`/api/queue/${source.qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ state, closureReason: "handed_off_to", closureTarget,
          transitionNote: "handoff" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ state, closureTarget, handedOffTo: null,
        handoffAdvisory: { status: "unverified", target: closureTarget } });
      expect(queueRepo.getById(source.qitemId)).toMatchObject({ state,
        handoffAdvisory: { status: "unverified" } });
      expect(queueRepo.list({ limit: 100 })).toHaveLength(successor ? 2 : 1);
      expect(queueRepo.listTransitions(source.qitemId)).toHaveLength(transitions.length + 1);
      expect(bus.replayAll(0).length).toBeGreaterThan(events.length);
    },
  );

  it.each((["done", "handed-off"] as const).flatMap(state =>
    (["seat", "qitem"] as const).map(targetKind => ({ state, targetKind }))))(
    "accepts a linked successor targeted by $targetKind ($state)", async ({ state, targetKind }) => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "continue", nudge: false });
      const successor = await queueRepo.create({ sourceSession: "b@r", destinationSession: "next@r", body: "follow-on",
        chainOfRecord: [source.qitemId], nudge: false });
      const res = await app.request(`/api/queue/${source.qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ state, closureReason: "handed_off_to",
          closureTarget: targetKind === "seat" ? "next@r" : successor.qitemId }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).handoffAdvisory).toBeUndefined();
      expect(queueRepo.getById(source.qitemId)).toMatchObject({ state, closureTarget: targetKind === "seat" ? "next@r" : successor.qitemId });
      expect(queueRepo.getById(successor.qitemId)).toMatchObject({ state: "pending", chainOfRecord: [source.qitemId] });
    },
  );

  it("does not infer lost custody when a linked successor has handed on to a third owner", async () => {
    const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "continue", nudge: false });
    const successor = await queueRepo.create({ sourceSession: "b@r", destinationSession: "next@r", body: "follow-on",
      chainOfRecord: [source.qitemId], nudge: false });
    queueRepo.update({ qitemId: source.qitemId, actorSession: "b@r", state: "done",
      closureReason: "handed_off_to", closureTarget: successor.qitemId });
    const nextHop = await queueRepo.handoff({ qitemId: successor.qitemId, fromSession: "next@r", toSession: "third@r", nudge: false });
    expect(nextHop.created.state).toBe("pending");
    expect(queueRepo.getById(source.qitemId)?.handoffAdvisory).toBeUndefined();
    expect(queueRepo.list({ limit: 100 })).toHaveLength(3);
  });

  it.each((["done", "handed-off"] as const).flatMap(closureState =>
    ([{ states: ["failed"] }, { states: ["denied"] }, { states: ["canceled"] }, { states: ["done"] }, { states: ["done", "failed"] }] as const).map(test => ({ ...test, closureState }))))(
    "does not infer custody from linked successor states $states ($closureState)", async ({ states, closureState }) => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "continue", nudge: false });
      for (const state of states) {
        const successor = await queueRepo.create({ sourceSession: "b@r", destinationSession: "next@r", body: "follow-on",
          chainOfRecord: [source.qitemId], nudge: false });
        queueRepo.update({ qitemId: successor.qitemId, actorSession: "next@r", state,
          ...(state === "done" ? { closureReason: "no-follow-on" } : {}) });
      }
      const count = queueRepo.list({ limit: 100 }).length;
      const res = await app.request(`/api/queue/${source.qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ state: closureState, closureReason: "handed_off_to", closureTarget: "next@r" }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).handoffAdvisory).toBeUndefined();
      expect(queueRepo.getById(source.qitemId)?.handoffAdvisory).toBeUndefined();
      expect(queueRepo.list({ limit: 100 })).toHaveLength(count);
    },
  );

  it.each(["done", "handed-off"] as const)("keeps a saved %s close successful when custody lookup is unavailable", async (state) => {
    const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "continue", nudge: false });
    const nativePrepare = db.prepare.bind(db);
    const prepare = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM queue_items s") && sql.includes("json_each")) {
        throw Object.assign(new Error("optional custody lookup unavailable"), { code: "SQLITE_BUSY" });
      }
      return nativePrepare(sql);
    });
    try {
      const res = await app.request(`/api/queue/${source.qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ state, closureReason: "handed_off_to", closureTarget: "next@r" }),
      });
      expect(res.status).toBe(200);
      const row = await res.json();
      expect(row.state).toBe(state);
      expect(row.handoffAdvisory).toBeUndefined();
      expect(nativePrepare("SELECT state, closure_reason, closure_target FROM queue_items WHERE qitem_id = ?").get(source.qitemId))
        .toEqual({ state, closure_reason: "handed_off_to", closure_target: "next@r" });
      expect(nativePrepare("SELECT COUNT(*) AS n FROM queue_items").get()).toEqual({ n: 1 });
    } finally { prepare.mockRestore(); }
    expect(queueRepo.getById(source.qitemId)?.handoffAdvisory?.status).toBe("unverified");
  });

  it("skips successor-history lookups for transactionally handed-off rows on show, list and note updates", async () => {
    const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "continue", nudge: false });
    const handoff = await queueRepo.handoff({ qitemId: source.qitemId, fromSession: "b@r", toSession: "next@r", nudge: false });
    const prepare = vi.spyOn(db, "prepare"); // Forward actual SQL; only observe the lookup boundary.
    try {
      expect(queueRepo.getById(source.qitemId)?.state).toBe("handed-off");
      queueRepo.list({ limit: 100 });
      const res = await app.request(`/api/queue/${source.qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ transitionNote: "receipt appended" }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).handoffAdvisory).toBeUndefined();
      expect(prepare.mock.calls.filter(([sql]) => sql.includes("FROM queue_items s") && sql.includes("json_each"))).toEqual([]);
      expect(queueRepo.getById(handoff.created.qitemId)?.state).toBe("pending");
      expect(queueRepo.list({ limit: 100 })).toHaveLength(2);
    } finally { prepare.mockRestore(); }
  });

  it("keeps dependent row resolution unchanged when recording an unverified close", async () => {
    const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "continue", nudge: false });
    const dependent = await queueRepo.create({ sourceSession: "a@r", destinationSession: "held@r", body: "wait", nudge: false });
    queueRepo.update({ qitemId: dependent.qitemId, actorSession: "held@r", state: "blocked", blockedOn: source.qitemId });
    const res = await app.request(`/api/queue/${source.qitemId}/update`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ state: "done", closureReason: "handed_off_to", closureTarget: "next@r" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ handoffAdvisory: { status: "unverified" } });
    expect(queueRepo.getById(dependent.qitemId)?.state).toBe("pending");
    expect(queueRepo.list({ limit: 100 })).toHaveLength(2);
  });

  it("handoffAdvisory guides callers to rig queue handoff commands", async () => {
    const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "task", nudge: false });
    const res = await app.request(`/api/queue/${source.qitemId}/update`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ state: "done", closureReason: "handed_off_to", closureTarget: "next@r" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.handoffAdvisory?.status).toBe("unverified");
    expect(body.handoffAdvisory?.message).toContain("rig queue handoff");
    expect(body.handoffAdvisory?.message).toContain("handoff-and-complete");
    expect(body.handoffAdvisory?.message).toContain("a local handoff is atomic");
    expect(body.handoffAdvisory?.message).toContain("across hosts the successor is created first and the source closed after");
    expect(body.handoffAdvisory?.message).toContain("re-running the same handoff is idempotent");
  });

  it("handoffAdvisory is not hidden by candidate with malformed chain_of_record", async () => {
    const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "task", nudge: false });
    const candidate = await queueRepo.create({ sourceSession: "b@r", destinationSession: "next@r", body: "corrupted candidate", nudge: false });
    db.prepare("UPDATE queue_items SET chain_of_record = 'not-valid-json' WHERE qitem_id = ?").run(candidate.qitemId);

    const res = await app.request(`/api/queue/${source.qitemId}/update`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ state: "done", closureReason: "handed_off_to", closureTarget: "next@r" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.handoffAdvisory?.status).toBe("unverified");
    expect(body.handoffAdvisory?.message).toContain("rig queue handoff");
  });

  it("keeps legacy custody note appends and explicit reopen/repair available", async () => {
    const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "legacy", nudge: false });
    queueRepo.update({ qitemId: source.qitemId, actorSession: "b@r",
      state: "done", closureReason: "handed_off_to", closureTarget: "qitem-old@remote" });
    const post = (body: Record<string, unknown>) => app.request(`/api/queue/${source.qitemId}/update`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" }, body: JSON.stringify(body),
    });
    expect((await post({ transitionNote: "custody verification remains an append-only fact" })).status).toBe(200);
    expect(queueRepo.getById(source.qitemId)).toMatchObject({ state: "done", closureTarget: "qitem-old@remote" });
    expect((await post({ state: "in-progress", reopen: true, transitionNote: "deliberately repair missing custody" })).status).toBe(200);
    const successor = await queueRepo.create({ sourceSession: "b@r", destinationSession: "next@r", body: "repaired follow-on",
      chainOfRecord: [source.qitemId], nudge: false });
    expect((await post({ state: "done", closureReason: "handed_off_to", closureTarget: successor.qitemId })).status).toBe(200);
    expect(queueRepo.getById(source.qitemId)).toMatchObject({ state: "done", closureTarget: successor.qitemId });
  });

  it("S03: update route passes wakeAfterSeconds through and atomically records the timer", async () => {
    const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
    const res = await app.request(`/api/queue/${row.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({
        state: "blocked",
        blockedOn: "external:cooldown",
        transitionNote: "continuation: retry after cooldown",
        wakeAfterSeconds: 45,
      }),
    });
    expect(res.status).toBe(200);
    const wake = db.prepare("SELECT wake_kind, wake_ref FROM queue_transition_wakes WHERE qitem_id = ?")
      .get(row.qitemId) as { wake_kind: string; wake_ref: string } | undefined;
    expect(wake?.wake_kind).toBe("timer");
    const transitions = await app.request(`/api/queue/${row.qitemId}/transitions`);
    expect(transitions.status).toBe(200);
    expect((await transitions.json() as Array<{ wake?: { kind: string; ref: string } }>).at(-1)?.wake)
      .toMatchObject({ kind: "timer", ref: wake?.wake_ref });
    const job = wake
      ? db.prepare("SELECT target_session, interval_seconds, state FROM watchdog_jobs WHERE job_id = ?").get(wake.wake_ref)
      : undefined;
    expect(job).toMatchObject({ target_session: "b@r", interval_seconds: 45, state: "active" });
  });

  describe("#2739: a park on an outside condition", () => {
    const post = (qitemId: string, body: Record<string, unknown>) => app.request(`/api/queue/${qitemId}/update`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" }, body: JSON.stringify(body),
    });
    const show = async (qitemId: string) => (await app.request(`/api/queue/${qitemId}`)).json() as Promise<Record<string, any>>;
    async function claimed() {
      const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "park-without-wake repro", nudge: false });
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      return row.qitemId;
    }

    it("a later wake on the same blocker arms a timer, and the row shows it", async () => {
      // The reporter's two calls: parked on an external gate with no wake, then the same blocker with --wake-after 10m.
      const id = await claimed();
      expect((await post(id, { state: "blocked", blockedOn: "external:some-gate", transitionNote: "parked without a wake" })).status).toBe(200);
      expect((await show(id)).waiting.nextBackstop).toMatchObject({ mechanism: "UNVERIFIED: no timed backstop", dueAt: null });
      expect((await post(id, { state: "blocked", blockedOn: "external:some-gate", wakeAfterSeconds: 600, transitionNote: "adding a wake later" })).status).toBe(200);
      const wake = db.prepare("SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND phase = 'armed' ORDER BY transition_id DESC")
        .get(id) as { wake_ref: string } | undefined;
      expect(db.prepare("SELECT interval_seconds, state FROM watchdog_jobs WHERE job_id = ?").get(wake?.wake_ref)).toMatchObject({ interval_seconds: 600, state: "active" });
      expect((await show(id)).waiting.nextBackstop).toMatchObject({ mechanism: `watchdog:${wake?.wake_ref}`, intervalSeconds: 600 });
    });

    it("with no wake, the park lands and its reply says no wake is set; with any wake, it says nothing", async () => {
      const id = await claimed();
      const parked = await post(id, { state: "blocked", blockedOn: "external:some-gate", transitionNote: "parked without a wake" });
      expect(parked.status).toBe(200);
      const parkedBody = await parked.json() as Record<string, any>;
      expect(parkedBody).toMatchObject({ state: "blocked", blockedOn: "external:some-gate" });
      expect(parkedBody.advisories).toEqual([expect.objectContaining({ code: "park_without_wake", blockedOn: "external:some-gate",
        message: expect.stringContaining("No wake is set for this park") })]);

      // A wake added later, a re-park that keeps that live timer, and a park on a live qitem get no advisory.
      const advisoriesOf = async (qitemId: string, body: Record<string, unknown>) => (await (await post(qitemId, body)).json() as Record<string, any>).advisories;
      expect(await advisoriesOf(id, { state: "blocked", blockedOn: "external:some-gate", wakeAfterSeconds: 600, transitionNote: "adding a wake later" })).toBeUndefined();
      expect(await advisoriesOf(id, { state: "blocked", blockedOn: "external:some-gate", transitionNote: "still waiting" })).toBeUndefined();
      const upstream = await queueRepo.create({ sourceSession: "a@r", destinationSession: "c@r", body: "upstream", nudge: false });
      expect(await advisoriesOf(await claimed(), { state: "blocked", blockedOn: upstream.qitemId, transitionNote: "waits on upstream" })).toBeUndefined();
    });
  });

  describe("update resolution", () => {
    type Start = "pending" | "in-progress" | "blocked" | "done" | "canceled" | "handed-off" | "failed" | "denied";
    const post = (qitemId: string, body: Record<string, unknown>, session = "b@r") => app.request(`/api/queue/${qitemId}/update`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": session },
      body: JSON.stringify(body),
    });
    const show = async (qitemId: string) => (await app.request(`/api/queue/${qitemId}`)).json() as Promise<Record<string, any>>;
    const closeWith = (state: Start): Record<string, unknown> =>
      state === "done" ? { state, closureReason: "no-follow-on" }
        : state === "handed-off" ? { state, closureReason: "handed_off_to", closureTarget: "next@r" }
          : { state };
    async function rowIn(start: Start) {
      const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      if (start === "pending") return row.qitemId;
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      if (start === "blocked") queueRepo.update({ qitemId: row.qitemId, actorSession: "b@r", state: "blocked", blockedOn: "external:x", wakeAfterSeconds: 60, transitionNote: "continuation: wait" });
      else if (start !== "in-progress") queueRepo.update({ qitemId: row.qitemId, actorSession: "b@r", ...closeWith(start) } as never);
      return row.qitemId;
    }
    /** What a request did: its status and error, the row afterwards, and what it wrote to the log and event stream. */
    async function observe(start: Start, body: Record<string, unknown>) {
      const qitemId = await rowIn(start);
      const transitionsBefore = queueRepo.listTransitions(qitemId).length;
      const eventsBefore = bus.replayAll(0).length;
      const res = await post(qitemId, body);
      const payload = await res.json() as Record<string, any>;
      const item = await show(qitemId);
      return {
        status: res.status, error: payload.error ?? null,
        state: item.state, closureReason: item.closureReason, closureTarget: item.closureTarget,
        resolution: item.resolution as string | null,
        transitionsWritten: queueRepo.listTransitions(qitemId).length - transitionsBefore,
        eventsWritten: bus.replayAll(0).length - eventsBefore,
      };
    }
    /** The same request with and without `resolution`: the daemon answers both alike (main ignores the field). */
    async function expectSameAsWithoutResolution(start: Start, body: Record<string, unknown>, resolution: unknown) {
      const without = await observe(start, body);
      const withField = await observe(start, { ...body, resolution });
      expect(withField).toEqual(without);
      return withField;
    }

    // Every row here is a request main answers 200, writing one transition and one event.
    it.each([
      ["in-progress", { state: "pending" }],
      ["in-progress", { state: "in-progress", transitionNote: "still going" }],
      ["in-progress", { state: "blocked", blockedOn: "external:x", wakeAfterSeconds: 60, transitionNote: "continuation: wait" }],
      ["done", { state: "in-progress", reopen: true, transitionNote: "more to do" }],
      ["canceled", { state: "pending", reopen: true, transitionNote: "more to do" }],
      ["handed-off", { state: "in-progress", reopen: true, transitionNote: "more to do" }],
      ["in-progress", { transitionNote: "just a note" }],
      ["done", { transitionNote: "just a note" }],
      ["canceled", { transitionNote: "just a note" }],
      ["handed-off", { transitionNote: "just a note" }],
      ["done", { state: "done", transitionNote: "again" }],
      ["canceled", { state: "canceled", transitionNote: "again" }],
      ["handed-off", { state: "handed-off", transitionNote: "again" }],
      ["failed", { state: "failed" }],
      ["denied", { state: "denied" }],
      ["failed", { state: "done", closureReason: "no-follow-on" }],
    ] as Array<[Start, Record<string, unknown>]>)("%s row, %j: text in resolution changes nothing about the answer or the writes", async (start, body) => {
      const result = await expectSameAsWithoutResolution(start, body, "an outcome");
      expect(result).toMatchObject({ status: 200, error: null, transitionsWritten: 1, eventsWritten: 1 });
      expect(result.resolution).toBeNull();
    });

    // Main refuses these too (a repeat close that carries closure fields is not a note append), so the
    // field makes no difference to the refusal; they are not part of the 200 table above.
    it.each([
      ["done", { state: "done", closureReason: "no-follow-on", transitionNote: "again" }],
      ["handed-off", { state: "handed-off", closureReason: "handed_off_to", closureTarget: "next@r", transitionNote: "again" }],
    ] as Array<[Start, Record<string, unknown>]>)("%s row repeat close with closure fields is refused as on main, with or without resolution", async (start, body) => {
      const result = await expectSameAsWithoutResolution(start, body, "an outcome");
      expect(result).toMatchObject({ status: 400, error: "note_append_fields_not_admitted", transitionsWritten: 0, eventsWritten: 0 });
      expect(result.resolution).toBeNull();
    });

    it.each([[""], ["   "], ["\n\t "]])("blank text %j on an ordinary close is ignored: the row closes with no resolution", async (text) => {
      const result = await expectSameAsWithoutResolution("in-progress", closeWith("done"), text);
      expect(result).toMatchObject({ status: 200, state: "done", resolution: null, transitionsWritten: 1, eventsWritten: 1 });
    });

    it.each([[0], [42], [false], [true], [{}], [[]], [["text"]], [null]])("a non-string %j on an ordinary close is ignored: the row closes and resolution is unchanged", async (value) => {
      const result = await expectSameAsWithoutResolution("in-progress", closeWith("done"), value);
      expect(result).toMatchObject({ status: 200, state: "done", resolution: null, transitionsWritten: 1, eventsWritten: 1 });
    });

    it.each(["done", "canceled", "denied", "failed", "handed-off"] as const)("a %s close stores the text exactly as sent and show returns it", async (state) => {
      const text = "Fixed in #42\n  second line, indented ✓ é中文 🚀  ";
      const qitemId = await rowIn("in-progress");
      const res = await post(qitemId, { ...closeWith(state), resolution: text, transitionNote: "closing" });
      expect(res.status).toBe(200);
      expect((await res.json()).resolution).toBe(text);
      expect(await show(qitemId)).toMatchObject({ state, resolution: text });
    });

    it("a close without the field leaves the column as it was", async () => {
      const qitemId = await rowIn("in-progress");
      await post(qitemId, closeWith("done"));
      expect((await show(qitemId)).resolution).toBeNull();
    });

    it("a closed row keeps its outcome when a later request sends another", async () => {
      const qitemId = await rowIn("in-progress");
      await post(qitemId, { ...closeWith("failed"), resolution: "first" });
      expect((await post(qitemId, { ...closeWith("failed"), resolution: "second" })).status).toBe(200);
      expect((await post(qitemId, { ...closeWith("done"), resolution: "third" })).status).toBe(200);
      expect((await show(qitemId)).resolution).toBe("first");
    });

    it("an acknowledged reopen keeps the first outcome and the second close appends its own", async () => {
      const qitemId = await rowIn("in-progress");
      await post(qitemId, { ...closeWith("done"), resolution: "first outcome" });
      expect((await post(qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do", resolution: "ignored on reopen" })).status).toBe(200);
      expect((await show(qitemId)).resolution).toBe("first outcome");
      await post(qitemId, { ...closeWith("done"), resolution: "second outcome" });
      expect((await show(qitemId)).resolution).toBe("first outcome\nsecond outcome");
    });

    it("a close appends its outcome after the fallback line", async () => {
      const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      queueRepo.routeToFallback(row.qitemId, "c@r", "b@r unreachable");
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
      expect((await post(row.qitemId, { ...closeWith("done"), resolution: "Handled by c" }, "c@r")).status).toBe(200);
      expect((await show(row.qitemId)).resolution).toBe("fallback: b@r unreachable\nHandled by c");
    });

    describe("a fallback after a stored outcome", () => {
      it("keeps the outcome and adds the fallback line after it", async () => {
        const qitemId = await rowIn("in-progress");
        await post(qitemId, { ...closeWith("done"), resolution: "Fixed in #42" });
        await post(qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" });
        queueRepo.routeToFallback(qitemId, "c@r", "b@r unreachable");
        expect((await show(qitemId)).resolution).toBe("Fixed in #42\nfallback: b@r unreachable");
      });

      it("keeps an outcome that sits after an earlier fallback line", async () => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        queueRepo.routeToFallback(row.qitemId, "c@r", "first reason");
        queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
        await post(row.qitemId, { ...closeWith("done"), resolution: "Handled by c" }, "c@r");
        await post(row.qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" }, "c@r");
        queueRepo.routeToFallback(row.qitemId, "d@r", "second reason");
        expect((await show(row.qitemId)).resolution).toBe("fallback: first reason\nHandled by c\nfallback: second reason");
      });

      it("keeps an outcome that is itself one 'fallback: ' line", async () => {
        const qitemId = await rowIn("in-progress");
        await post(qitemId, { ...closeWith("done"), resolution: "fallback: yes" });
        await post(qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" });
        queueRepo.routeToFallback(qitemId, "c@r", "b@r unreachable");
        expect((await show(qitemId)).resolution).toBe("fallback: yes\nfallback: b@r unreachable");
      });

      it("replaces a fallback line whose reason has a newline, as main does", async () => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        queueRepo.routeToFallback(row.qitemId, "c@r", "line one\nline two");
        expect((await show(row.qitemId)).resolution).toBe("fallback: line one\nline two");
        queueRepo.routeToFallback(row.qitemId, "d@r", "second");
        expect((await show(row.qitemId)).resolution).toBe("fallback: second");
      });

      it("keeps an outcome that follows a fallback line whose reason has a newline", async () => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        queueRepo.routeToFallback(row.qitemId, "c@r", "line one\nline two");
        queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
        await post(row.qitemId, { ...closeWith("done"), resolution: "Handled by c" }, "c@r");
        await post(row.qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" }, "c@r");
        queueRepo.routeToFallback(row.qitemId, "d@r", "second");
        expect((await show(row.qitemId)).resolution).toBe("fallback: line one\nline two\nHandled by c\nfallback: second");
      });

      it("a fallback line added after an outcome is replaced by the next fallback, not piled up", async () => {
        const qitemId = await rowIn("in-progress");
        await post(qitemId, { ...closeWith("done"), resolution: "Fixed in #42" });
        await post(qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" });
        queueRepo.routeToFallback(qitemId, "c@r", "first");
        queueRepo.routeToFallback(qitemId, "d@r", "second");
        expect((await show(qitemId)).resolution).toBe("Fixed in #42\nfallback: second");
      });

      it("keeps an outcome whose last line matches an earlier fallback line", async () => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        queueRepo.routeToFallback(row.qitemId, "c@r", "first reason");
        queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
        await post(row.qitemId, { ...closeWith("done"), resolution: "kept prefix\nfallback: first reason" }, "c@r");
        await post(row.qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" }, "c@r");
        queueRepo.routeToFallback(row.qitemId, "d@r", "second reason");
        expect((await show(row.qitemId)).resolution).toBe(
          "fallback: first reason\nkept prefix\nfallback: first reason\nfallback: second reason");
      });

      it("keeps an outcome that is exactly an earlier fallback line", async () => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        queueRepo.routeToFallback(row.qitemId, "c@r", "first reason");
        queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
        await post(row.qitemId, { ...closeWith("done"), resolution: "fallback: first reason" }, "c@r");
        await post(row.qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" }, "c@r");
        queueRepo.routeToFallback(row.qitemId, "d@r", "second reason");
        expect((await show(row.qitemId)).resolution).toBe(
          "fallback: first reason\nfallback: first reason\nfallback: second reason");
      });

      it("replaces a fallback line that a close without an outcome came after, as main does", async () => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        queueRepo.routeToFallback(row.qitemId, "c@r", "first reason");
        queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
        await post(row.qitemId, closeWith("done"), "c@r");
        await post(row.qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" }, "c@r");
        queueRepo.routeToFallback(row.qitemId, "d@r", "second reason");
        expect((await show(row.qitemId)).resolution).toBe("fallback: second reason");
      });

      // The fallback route takes any JSON value as the reason; main writes it into the line as JavaScript prints it.
      it.each([
        ["true", true], ["false", false], ["an object", { text: "reason" }], ["an array", ["reason"]],
        ["a number", 7], ["a plain string", "plain"], ["a string with a newline", "line one\nline two"],
      ])("a later fallback replaces a fallback line written for %s, as main does", async (_label, firstReason) => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        const fallback = (to: string, reason: unknown) => app.request(`/api/queue/${row.qitemId}/fallback`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fallbackDestination: to, reason }),
        });
        expect((await fallback("c@r", firstReason)).status).toBe(200);
        expect((await fallback("d@r", "next")).status).toBe(200);
        expect((await show(row.qitemId)).resolution).toBe("fallback: next");
      });

      // The route takes any destination and any reason, and the reroute transition's note has both in it.
      it.each([
        ["a destination with ' ('", "c@r (x", "first"],
        ["a destination with ' (' and ')'", "c@r (x) y", "first"],
        ["a destination with ' \u2192 ('", "c@r \u2192 (x", "first"],
        ["a reason with ' (' and ')'", "c@r", "a (b) c (d)"],
        ["a destination and a reason with ' (' and ')'", "c@r (x)", "a (b) c)"],
        ["an empty reason", "c@r (x", ""],
      ])("a later fallback replaces the line written with %s", async (_label, firstDestination, firstReason) => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        const fallback = (to: string, reason: unknown) => app.request(`/api/queue/${row.qitemId}/fallback`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fallbackDestination: to, reason }),
        });
        expect((await fallback(firstDestination, firstReason)).status).toBe(200);
        expect((await fallback("d@r (y) \u2192 (z", "next")).status).toBe(200);
        expect((await show(row.qitemId)).resolution).toBe("fallback: next");
        expect((await fallback("e@r", "last")).status).toBe(200);
        expect((await show(row.qitemId)).resolution).toBe("fallback: last");
      });

      // What the route stores can print differently from what it received (a number destination is stored as text
      // with a ".0"), and create takes any chainOfRecord. The earlier line is found without either.
      describe("whatever the route received for the destination, the chain and the reason", () => {
        const createRow = (extra: Record<string, unknown> = {}) => app.request("/api/queue/create", {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
          body: JSON.stringify({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false, ...extra }),
        }).then(async (res) => { expect(res.status).toBe(201); return (await res.json() as { qitemId: string }).qitemId; });
        const fallbackTo = (qitemId: string, to: unknown, reason: unknown) => app.request(`/api/queue/${qitemId}/fallback`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fallbackDestination: to, reason }),
        });

        it.each([[1], [null], [{}], [["fallback-from:x"]], ["fallback-from:", 7]] as unknown[][])(
          "a row created with chainOfRecord %j takes an outcome, then a fallback, as main does", async (...chain) => {
            const qitemId = await createRow({ chainOfRecord: chain });
            queueRepo.claim({ qitemId, destinationSession: "b@r" });
            await post(qitemId, { ...closeWith("done"), resolution: "outcome" });
            await post(qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" });
            expect((await fallbackTo(qitemId, "c@r", "next")).status).toBe(200);
            expect((await show(qitemId)).resolution).toBe("outcome\nfallback: next");
          });

        it.each([5, 1.5, 1e21, 123456789012345680000, "5", " lead@r ", "c@r\nd@r"])(
          "a later fallback replaces the line written for the destination %j", async (destination) => {
            const qitemId = await createRow();
            expect((await fallbackTo(qitemId, destination, "first")).status).toBe(200);
            expect((await fallbackTo(qitemId, "d@r", "next")).status).toBe(200);
            expect((await show(qitemId)).resolution).toBe("fallback: next");
          });

        // Every pairing of an awkward first destination and first reason, reroute twice, as main does.
        const destinations: unknown[] = ["c@r", "c@r (x", "c@r (x) \u2192 (y", " \u2192 ", ")", "(", 5, 2.5, "a\nb"];
        const reasons: unknown[] = ["first", "", " (", ") (", "a (b) c", "x\nfallback: y", "fallback: ", true, { a: 1 }, ["r", 2], 7, 0.5];
        it("a later fallback replaces the earlier line for every pairing of awkward destination and reason", async () => {
          const wrong: string[] = [];
          for (const destination of destinations) {
            for (const reason of reasons) {
              const qitemId = await createRow();
              await fallbackTo(qitemId, destination, reason);
              await fallbackTo(qitemId, "d@r (y)", "next");
              const got = (await show(qitemId)).resolution;
              if (got !== "fallback: next") wrong.push(`${JSON.stringify(destination)} / ${JSON.stringify(reason)} -> ${JSON.stringify(got)}`);
            }
          }
          expect(wrong).toEqual([]);
        });

        it("keeps an outcome that looks like the line, whatever the destination and reason held", async () => {
          const wrong: string[] = [];
          for (const destination of destinations) {
            for (const reason of reasons) {
              const qitemId = await createRow();
              await fallbackTo(qitemId, destination, reason);
              const owner = () => queueRepo.getById(qitemId)!.destinationSession;
              queueRepo.claim({ qitemId, destinationSession: owner() });
              const first = (await show(qitemId)).resolution as string;
              queueRepo.update({ qitemId, actorSession: owner(), state: "done", closureReason: "no-follow-on", resolution: first });
              queueRepo.update({ qitemId, actorSession: owner(), state: "in-progress", reopen: true, transitionNote: "more to do" } as never);
              await fallbackTo(qitemId, "d@r", "next");
              const got = (await show(qitemId)).resolution;
              if (got !== `${first}\n${first}\nfallback: next`) wrong.push(`${JSON.stringify(destination)} / ${JSON.stringify(reason)} -> ${JSON.stringify(got)}`);
            }
          }
          expect(wrong).toEqual([]);
        });
      });

      // The update route takes the actor and the note from the request, so a note-only update can carry both of a
      // reroute's marks; only the reroute's own transition (written in-process, with no identity provenance) counts.
      describe("a note-only update that carries a reroute's actor and note", () => {
        const FORGED = { transitionNote: "fallback-routed: worker@rig \u2192 next@rig (user text)" };

        it.each([
          ["with the fallback actor", "system:queue-fallback"],
          ["with an ordinary actor", "b@r"],
        ])("is accepted as before and does not decide which line a fallback replaces, %s", async (_label, actor) => {
          const qitemId = await rowIn("in-progress");
          await post(qitemId, { ...closeWith("done"), resolution: "kept prefix\nfallback: user text" });
          await post(qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" });
          const forged = await post(qitemId, FORGED, actor);
          expect(forged.status).toBe(200);
          expect((await show(qitemId)).resolution).toBe("kept prefix\nfallback: user text");
          queueRepo.routeToFallback(qitemId, "c@r", "next");
          expect((await show(qitemId)).resolution).toBe("kept prefix\nfallback: user text\nfallback: next");
        });

        it("a real reroute before it is still the one found", async () => {
          const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
          queueRepo.routeToFallback(row.qitemId, "c@r", "user text");
          queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
          expect((await post(row.qitemId, { transitionNote: "fallback-routed: x@r \u2192 y@r (something else)" }, "system:queue-fallback")).status).toBe(200);
          queueRepo.routeToFallback(row.qitemId, "d@r", "next");
          expect((await show(row.qitemId)).resolution).toBe("fallback: next");
        });
      });

      describe("when the retention archiver has moved the row's transitions", () => {
        /** Move every transition of the closed row into the archive, as the retention sweep does for an aged terminal row. */
        async function archive(qitemId: string): Promise<void> {
          // The sweep skips rows an active workflow still points at; this suite has no workflows.
          db.exec("CREATE TABLE IF NOT EXISTS workflow_instances (instance_id TEXT PRIMARY KEY, status TEXT NOT NULL, current_frontier_json TEXT NOT NULL)");
          const { archiveAgedTerminalTransitions } = await import("../src/domain/queue-retention.js");
          const result = archiveAgedTerminalTransitions(db, { nowIso: new Date(Date.now() + 400 * 86_400_000).toISOString() });
          expect(result.archivedQitems).toBeGreaterThan(0);
          expect(db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ?").get(qitemId)).toEqual({ n: 0 });
        }

        it("a fallback on the archived row replaces its earlier fallback line, as main does", async () => {
          const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
          queueRepo.routeToFallback(row.qitemId, "c@r", "first");
          queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
          await post(row.qitemId, closeWith("done"), "c@r");
          await archive(row.qitemId);
          queueRepo.routeToFallback(row.qitemId, "d@r", "next");
          expect((await show(row.qitemId)).resolution).toBe("fallback: next");
        });

        it("a reopened archived row is replaced the same way", async () => {
          const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
          queueRepo.routeToFallback(row.qitemId, "c@r", "first");
          queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
          await post(row.qitemId, closeWith("done"), "c@r");
          await archive(row.qitemId);
          expect((await post(row.qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" }, "c@r")).status).toBe(200);
          queueRepo.routeToFallback(row.qitemId, "d@r", "next");
          expect((await show(row.qitemId)).resolution).toBe("fallback: next");
        });

        it("keeps an archived outcome that reads like the earlier fallback line", async () => {
          const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
          queueRepo.routeToFallback(row.qitemId, "c@r", "first");
          queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
          await post(row.qitemId, { ...closeWith("done"), resolution: "kept\nfallback: first" }, "c@r");
          await archive(row.qitemId);
          queueRepo.routeToFallback(row.qitemId, "d@r", "next");
          expect((await show(row.qitemId)).resolution).toBe("fallback: first\nkept\nfallback: first\nfallback: next");
        });

        it("finds the archived reroute by the row, without scanning the archive", async () => {
          const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
          queueRepo.routeToFallback(row.qitemId, "c@r", "first");
          queueRepo.claim({ qitemId: row.qitemId, destinationSession: "c@r" });
          await post(row.qitemId, closeWith("done"), "c@r");
          await archive(row.qitemId);
          const lookup = queueRepo as unknown as { fallbackLineStart(qitemId: string, resolution: string): number | null };
          const seen: string[] = [];
          const prepare = db.prepare.bind(db);
          db.prepare = ((sql: string) => { seen.push(sql); return prepare(sql); }) as typeof db.prepare;
          let found: number | null = null;
          try { found = lookup.fallbackLineStart(row.qitemId, "fallback: first"); } finally { db.prepare = prepare as typeof db.prepare; }
          expect(found).toBe(0);
          expect(seen.some((read) => /queue_transitions_archive/.test(read))).toBe(true);
          const scans = seen.filter((read) => !/sqlite_master/.test(read)).flatMap((read) =>
            (db.prepare(`EXPLAIN QUERY PLAN ${read}`).all(...(read.match(/\?/g) ?? []).map(() => "x")) as Array<{ detail: string }>)
              .map((p) => p.detail).filter((d) => /^SCAN\b/.test(d)));
          expect(scans).toEqual([]);
        });
      });

      describe("on a database with a long history", () => {
        /** The SQL the repository prepares while `run` executes. */
        function preparedDuring(run: () => void): string[] {
          const seen: string[] = [];
          const prepare = db.prepare.bind(db);
          db.prepare = ((sql: string) => { seen.push(sql); return prepare(sql); }) as typeof db.prepare;
          try { run(); } finally { db.prepare = prepare as typeof db.prepare; }
          return seen;
        }

        it("still replaces the row's own earlier fallback line among many unrelated events and rows", async () => {
          const insertEvent = db.prepare("INSERT INTO events (type, payload) VALUES (?, ?)");
          db.transaction(() => {
            for (let i = 0; i < 3000; i++) insertEvent.run("qitem.fallback_routed", JSON.stringify({ qitemId: `qitem-other-${i}`, reason: "first reason" }));
          })();
          for (let i = 0; i < 20; i++) {
            const other = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
            queueRepo.routeToFallback(other.qitemId, "c@r", "first reason");
          }
          const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
          queueRepo.routeToFallback(row.qitemId, "c@r", "first reason");
          queueRepo.routeToFallback(row.qitemId, "d@r", "second reason");
          expect((await show(row.qitemId)).resolution).toBe("fallback: second reason");
        });

        it("finds the row's earlier fallback line without scanning a table", async () => {
          const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
          queueRepo.routeToFallback(row.qitemId, "c@r", "first reason");
          const lookup = queueRepo as unknown as { fallbackLineStart(qitemId: string, resolution: string): number | null };
          let found: number | null = null;
          const sql = preparedDuring(() => { found = lookup.fallbackLineStart(row.qitemId, "fallback: first reason"); });
          expect(found).toBe(0);
          expect(sql.length).toBeGreaterThan(0);
          const scans: string[] = [];
          for (const read of sql.filter((r) => !/sqlite_master/.test(r))) {
            expect(read).not.toMatch(/\bFROM\s+events\b/i);
            const plan = db.prepare(`EXPLAIN QUERY PLAN ${read}`).all(...(read.match(/\?/g) ?? []).map(() => "x")) as Array<{ detail: string }>;
            scans.push(...plan.map((p) => p.detail).filter((d) => /^SCAN\b/.test(d)));
          }
          expect(scans).toEqual([]);
        });
      });

      it("still replaces a plain fallback line, as before", async () => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        queueRepo.routeToFallback(row.qitemId, "c@r", "first reason");
        queueRepo.routeToFallback(row.qitemId, "d@r", "second reason");
        expect((await show(row.qitemId)).resolution).toBe("fallback: second reason");
      });

      it("a row with no resolution gets the fallback line, as before", async () => {
        const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
        queueRepo.routeToFallback(row.qitemId, "c@r", "b@r unreachable");
        expect((await show(row.qitemId)).resolution).toBe("fallback: b@r unreachable");
      });
    });
  });

  describe("GET /:qitemId names a handed-off row's successor (#2794)", () => {
    const show = async (qitemId: string) => (await app.request(`/api/queue/${qitemId}`)).json() as Promise<Record<string, any>>;
    const stored = (qitemId: string) => db.prepare("SELECT state, closure_reason, closure_target, handed_off_to FROM queue_items WHERE qitem_id = ?").get(qitemId);

    it("a handoff names the row it made, and the closed row is stored as before", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      const { created } = await queueRepo.handoff({ qitemId: source.qitemId, fromSession: "b@r", toSession: "next@r", nudge: false });
      const item = await show(source.qitemId);
      expect(item.closureTarget).toBe("next@r");
      expect(item.successors).toEqual([{ qitemId: created.qitemId, destinationSession: "next@r", state: "pending", via: "handedOffFrom" }]);
      expect(item).not.toHaveProperty("successorNote");
      expect(item).not.toHaveProperty("successorsTruncated");
      // The read changes nothing stored: the closure target still names the new owner, as the docs say.
      expect(stored(source.qitemId)).toEqual({ state: "handed-off", closure_reason: "handed_off_to", closure_target: "next@r", handed_off_to: "next@r" });
    });

    it("handoff-and-complete (a done row) names the row it made, and its state as it is now", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      queueRepo.claim({ qitemId: source.qitemId, destinationSession: "b@r" });
      const { closed, created } = await queueRepo.handoffAndComplete({ qitemId: source.qitemId, fromSession: "b@r", toSession: "next@r", nudge: false });
      expect(closed.state).toBe("done");
      queueRepo.claim({ qitemId: created.qitemId, destinationSession: "next@r" });
      expect((await show(source.qitemId)).successors).toEqual([{ qitemId: created.qitemId, destinationSession: "next@r", state: "in-progress", via: "handedOffFrom" }]);
    });

    it("past 20 successors, the newest 20 are named and successorsTruncated says the list is cut", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      db.prepare("UPDATE queue_items SET state = 'handed-off', closure_reason = 'handed_off_to', closure_target = 'next@r', handed_off_to = 'next@r' WHERE qitem_id = ?").run(source.qitemId);
      const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, handed_off_from)
        VALUES (?, ?, ?, 'b@r', 'next@r', 'pending', 'routine', 'x', ?)`);
      const id = (n: number) => `qitem-succ-${String(n).padStart(2, "0")}`;
      const add = (n: number) => { const ts = `2026-11-10T00:00:${String(n).padStart(2, "0")}.000Z`; insert.run(id(n), ts, ts, source.qitemId); };
      for (let n = 1; n <= 20; n++) add(n);
      const full = await show(source.qitemId);
      expect(full.successors).toHaveLength(20);
      expect(full).not.toHaveProperty("successorsTruncated");
      add(21);
      const cut = await show(source.qitemId);
      expect(cut.successors.map((s: { qitemId: string }) => s.qitemId)).toEqual(Array.from({ length: 20 }, (_, i) => id(i + 2)));
      expect(cut.successorsTruncated).toBe(true);
      expect(cut).not.toHaveProperty("successorNote");
    });

    it("a close whose target is a local row id names that row", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      const reply = await queueRepo.create({ sourceSession: "b@r", destinationSession: "a@r", body: "the return", nudge: false });
      queueRepo.claim({ qitemId: source.qitemId, destinationSession: "b@r" });
      const res = await app.request(`/api/queue/${source.qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ state: "done", closureReason: "handed_off_to", closureTarget: reply.qitemId }),
      });
      expect(res.status).toBe(200);
      expect((await show(source.qitemId)).successors).toEqual([{ qitemId: reply.qitemId, destinationSession: "a@r", state: "pending", via: "closureTarget" }]);
    });

    it("a cross-host handoff names its successor as recorded, without looking it up remotely", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      db.prepare("UPDATE queue_items SET state = 'handed-off', closure_reason = 'handed_off_to', closure_target = ?, handed_off_to = ? WHERE qitem_id = ?")
        .run("qitem-xh-0123456789abcdef@far-host", "next@r", source.qitemId);
      const item = await show(source.qitemId);
      expect(item.successors).toEqual([]);
      expect(item.successorNote).toBe("It was handed to another host; its successor there is qitem-xh-0123456789abcdef@far-host. This daemon has no copy.");
    });

    it("a handoff with no successor on this daemon says so", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      queueRepo.claim({ qitemId: source.qitemId, destinationSession: "b@r" });
      await app.request(`/api/queue/${source.qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ state: "done", closureReason: "handed_off_to", closureTarget: "next@r" }),
      });
      const item = await show(source.qitemId);
      expect(item.successors).toEqual([]);
      expect(item.successorNote).toBe("No row on this daemon was made by this handoff.");
    });

    it("a lookup that fails still answers the read, and says the successor couldn't be looked up", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      await queueRepo.handoff({ qitemId: source.qitemId, fromSession: "b@r", toSession: "next@r", nudge: false });
      const list = vi.spyOn(queueRepo, "handoffSuccessorReads").mockImplementation(() => { throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }); });
      try {
        const res = await app.request(`/api/queue/${source.qitemId}`);
        expect(res.status).toBe(200);
        const item = await res.json();
        expect(item.state).toBe("handed-off");
        expect(item.successors).toEqual([]);
        expect(item.successorNote).toBe("Its successor couldn't be looked up; the closure target is as recorded.");
      } finally { list.mockRestore(); }
    });

    it("an open row, or a row closed another way, carries no successor fields", async () => {
      const open = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      expect(await show(open.qitemId)).not.toHaveProperty("successors");
      queueRepo.claim({ qitemId: open.qitemId, destinationSession: "b@r" });
      await app.request(`/api/queue/${open.qitemId}/update`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ state: "done", closureReason: "no-follow-on", transitionNote: "finished" }),
      });
      const done = await show(open.qitemId);
      expect(done).not.toHaveProperty("successors");
      expect(done).not.toHaveProperty("successorNote");
    });
  });

  describe("GET /list names handoff successors (#3300)", () => {
    it.each([false, true])("reports the successor's current state without changing the origin (compact=%s)", async (compact) => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "request", summary: "Review request", nudge: false });
      const { created } = await queueRepo.handoff({ qitemId: source.qitemId, fromSession: "b@r", toSession: "next@r", nudge: false });
      queueRepo.claim({ qitemId: created.qitemId, destinationSession: "next@r" });
      queueRepo.update({ qitemId: created.qitemId, actorSession: "next@r", state: "done", closureReason: "denied", resolution: "Not accepted" });

      const res = await app.request(`/api/queue/list?destinationSession=b@r&compact=${compact ? "1" : "0"}&limit=1`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([expect.objectContaining({
        qitemId: source.qitemId, state: "handed-off", summary: "Review request", closureTarget: "next@r",
        successors: [{ qitemId: created.qitemId, destinationSession: "next@r", state: "done", via: "handedOffFrom" }],
      })]);
      expect(queueRepo.getById(source.qitemId)).toMatchObject({ state: "handed-off", summary: "Review request", closureTarget: "next@r" });
    });

    it("includes done handoff-and-complete origins, but not ordinary closed or active rows", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "request", nudge: false });
      queueRepo.claim({ qitemId: source.qitemId, destinationSession: "b@r" });
      const { created } = await queueRepo.handoffAndComplete({ qitemId: source.qitemId, fromSession: "b@r", toSession: "next@r", nudge: false });

      const res = await app.request("/api/queue/list?destinationSession=b@r&compact=1");

      expect(await res.json()).toEqual([expect.objectContaining({ state: "done", closureReason: "handed_off_to",
        successors: [{ qitemId: created.qitemId, destinationSession: "next@r", state: "pending", via: "handedOffFrom" }],
      })]);
      const active = await (await app.request("/api/queue/list?activeOnly=1&compact=1")).json();
      expect(active).toHaveLength(1);
      expect(active[0]).not.toHaveProperty("successors");
      queueRepo.claim({ qitemId: created.qitemId, destinationSession: "next@r" });
      queueRepo.update({ qitemId: created.qitemId, actorSession: "next@r", state: "done", closureReason: "no-follow-on" });
      const closed = await (await app.request("/api/queue/list?destinationSession=next@r&compact=1")).json();
      expect(closed[0]).not.toHaveProperty("successors");
    });

    it("reads a page's successors in the same number of statements, however many handed-off rows it holds (#3645)", async () => {
      const handedOff = async (destination: string, rows: number) => {
        for (let i = 0; i < rows; i++) {
          const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: destination, body: "x", nudge: false });
          await queueRepo.handoff({ qitemId: source.qitemId, fromSession: destination, toSession: "next@r", nudge: false });
        }
      };
      // Statements prepared, and statement runs (a reused statement run once per row would grow too).
      const statements = async (destination: string) => {
        const statement = Object.getPrototypeOf(db.prepare("SELECT 1")) as Record<"all" | "get" | "run" | "iterate", (...args: unknown[]) => unknown>;
        const runs = (["all", "get", "run", "iterate"] as const).map((method) => vi.spyOn(statement, method));
        const prepare = vi.spyOn(db, "prepare");
        try {
          const res = await app.request(`/api/queue/list?destinationSession=${destination}&compact=1`);
          expect(res.status).toBe(200);
          const rows = await res.json() as Array<{ successors?: unknown[] }>;
          expect(rows.map((row) => row.successors?.length)).toEqual(rows.map(() => 1));
          return { prepared: prepare.mock.calls.length, run: runs.reduce((n, spy) => n + spy.mock.calls.length, 0) };
        } finally {
          prepare.mockRestore();
          for (const spy of runs) spy.mockRestore();
        }
      };
      await handedOff("two@r", 2);
      await handedOff("six@r", 6);
      await statements("two@r"); // a first read may prepare what later reads reuse
      expect(await statements("six@r")).toEqual(await statements("two@r"));
    });

    it("names the same successors on list and show for a page of mixed rows: the cut, the 21st closure-target entry, no duplicate (#3645)", async () => {
      const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, handed_off_from)
        VALUES (?, ?, ?, 'b@r', 'next@r', 'pending', 'routine', 'x', ?)`);
      const close = db.prepare("UPDATE queue_items SET state = 'handed-off', closure_reason = 'handed_off_to', closure_target = ?, handed_off_to = 'next@r' WHERE qitem_id = ?");
      const id = (source: string, n: number) => `qitem-${source}-${String(n).padStart(2, "0")}`;
      const sources: Record<string, string> = {};
      for (const name of ["cut", "named", "remote", "none"]) {
        sources[name] = (await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: name, nudge: false })).qitemId;
      }
      for (let n = 1; n <= 21; n++) {
        const ts = `2026-11-10T00:00:${String(n).padStart(2, "0")}.000Z`;
        insert.run(id("cut", n), ts, ts, sources.cut);
        if (n <= 3) insert.run(id("named", n), ts, ts, sources.named);
      }
      close.run(id("cut", 1), sources.cut); // the oldest successor, cut from the newest 20: named once more, by its closure target
      close.run(id("named", 2), sources.named); // a successor already named: not repeated
      close.run("qitem-elsewhere@far-host", sources.remote);
      close.run("next@r", sources.none);
      const face = (row: Record<string, unknown>) => ({ successors: row.successors, successorsTruncated: row.successorsTruncated, successorNote: row.successorNote });
      const expected = {
        [sources.cut]: { successors: [
          ...Array.from({ length: 20 }, (_, i) => ({ qitemId: id("cut", i + 2), destinationSession: "next@r", state: "pending", via: "handedOffFrom" })),
          { qitemId: id("cut", 1), destinationSession: "next@r", state: "pending", via: "closureTarget" },
        ], successorsTruncated: true, successorNote: undefined },
        [sources.named]: { successors: [1, 2, 3].map((n) => ({ qitemId: id("named", n), destinationSession: "next@r", state: "pending", via: "handedOffFrom" })),
          successorsTruncated: undefined, successorNote: undefined },
        [sources.remote]: { successors: [], successorsTruncated: undefined,
          successorNote: "It was handed to another host; its successor there is qitem-elsewhere@far-host. This daemon has no copy." },
        [sources.none]: { successors: [], successorsTruncated: undefined, successorNote: "No row on this daemon was made by this handoff." },
      };
      for (const compact of ["0", "1"]) {
        const listed = await (await app.request(`/api/queue/list?destinationSession=b@r&compact=${compact}`)).json() as Array<Record<string, unknown>>;
        expect(Object.fromEntries(listed.map((row) => [row.qitemId, face(row)]))).toEqual(expected);
      }
      for (const [qitemId, want] of Object.entries(expected)) {
        expect(face(await (await app.request(`/api/queue/${qitemId}`)).json())).toEqual(want);
      }
    });

    it("keeps show's remote-successor note on a compact list face", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "request", nudge: false });
      db.prepare("UPDATE queue_items SET state = 'handed-off', closure_reason = 'handed_off_to', closure_target = ? WHERE qitem_id = ?")
        .run("qitem-example@far-host", source.qitemId);

      const res = await app.request("/api/queue/list?destinationSession=b@r&compact=1");

      expect(await res.json()).toEqual([expect.objectContaining({ successors: [],
        successorNote: "It was handed to another host; its successor there is qitem-example@far-host. This daemon has no copy.",
      })]);
    });
  });

  describe("superseded qitem successors on show and list (#2794)", () => {
    const read = async (id: string) => {
      const show = await app.request(`/api/queue/${id}`);
      const listed = await Promise.all(["", "&compact=1"].map(async (compact) => {
        const res = await app.request(`/api/queue/list?destinationSession=b@r&state=canceled${compact}`);
        expect(res.status).toBe(200);
        return (await res.json()).find((row: { qitemId: string }) => row.qitemId === id);
      }));
      expect(show.status).toBe(200);
      return [await show.json(), ...listed];
    };
    const supersede = (id: string, target: string) => app.request(`/api/queue/${id}/update`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ state: "canceled", closureReason: "superseded", closureTarget: target }),
    });

    it("names a local replacement's current state without changing the closed source", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "old", nudge: false });
      const replacement = await queueRepo.create({ sourceSession: "b@r", destinationSession: "next@r", body: "new", nudge: false });
      expect((await supersede(source.qitemId, replacement.qitemId)).status).toBe(200);
      queueRepo.claim({ qitemId: replacement.qitemId, destinationSession: "next@r" });
      const stored = () => db.prepare("SELECT state, closure_reason, closure_target FROM queue_items WHERE qitem_id = ?").get(source.qitemId);
      const before = stored();
      for (const row of await read(source.qitemId)) {
        expect(row.successors).toEqual([{ qitemId: replacement.qitemId, destinationSession: "next@r", state: "in-progress", via: "closureTarget" }]);
        expect(row).not.toHaveProperty("successorNote");
        expect(row).not.toHaveProperty("handoffAdvisory");
      }
      expect(stored()).toEqual(before);
    });

    it.each([
      ["qitem-missing", "No successor row was found on this daemon for this supersession."],
      ["qitem-replacement@far-host", "Its recorded successor on another host is qitem-replacement@far-host. This daemon has no copy."],
    ])("distinguishes a missing local successor from a remote reference: %s", async (target, note) => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "old", nudge: false });
      const remote = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected remote probe"));
      try {
        expect((await supersede(source.qitemId, target)).status).toBe(200);
        for (const row of await read(source.qitemId)) {
          expect(row).toMatchObject({ state: "canceled", successors: [], successorNote: note,
            handoffAdvisory: { status: "unverified", target } });
        }
        expect(remote).not.toHaveBeenCalled();
      } finally { remote.mockRestore(); }
    });

    it("keeps a successful close when the optional successor lookup is unavailable", async () => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "old", nudge: false });
      const reads = queueRepo.handoffSuccessorReads.bind(queueRepo);
      const lookup = vi.spyOn(queueRepo, "handoffSuccessorReads").mockImplementation((sources, targets, perSource) => {
        if (sources.includes(source.qitemId)) throw new Error("lookup unavailable");
        return reads(sources, targets, perSource);
      });
      try {
        expect((await supersede(source.qitemId, "qitem-replacement@far-host")).status).toBe(200);
        for (const row of await read(source.qitemId)) {
          expect(row).toMatchObject({ state: "canceled", successors: [],
            successorNote: "Its successor couldn't be looked up; the closure target is as recorded." });
        }
      } finally { lookup.mockRestore(); }
    });

    it.each(["next@r", null])("leaves a non-qitem or missing supersession target unchanged: %s", async (target) => {
      const source = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "old", nudge: false });
      db.prepare("UPDATE queue_items SET state = 'canceled', closure_reason = 'superseded', closure_target = ? WHERE qitem_id = ?").run(target, source.qitemId);
      for (const row of await read(source.qitemId)) {
        expect(row).not.toHaveProperty("successors");
        expect(row).not.toHaveProperty("successorNote");
        expect(row).not.toHaveProperty("handoffAdvisory");
      }
    });
  });

  describe("GET /:qitemId notes since claim", () => {
    const create = () => queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "work", nudge: false });
    const update = (id: string, actor: string, body: Record<string, unknown>) => app.request(`/api/queue/${id}/update`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": actor },
      body: JSON.stringify(body),
    });
    const show = async (id: string) => {
      const res = await app.request(`/api/queue/${id}`);
      expect(res.status).toBe(200);
      return res.json();
    };

    it.each(["none", "before claim", "holder only"])("omits the field with %s", async (scenario) => {
      const row = await create();
      if (scenario === "before claim") {
        expect((await update(row.qitemId, "a@r", { transitionNote: "earlier context" })).status).toBe(200);
        expect(await show(row.qitemId)).not.toHaveProperty("notesSinceClaim");
      }
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      if (scenario === "holder only") {
        expect((await update(row.qitemId, "b@r", { transitionNote: "holder progress" })).status).toBe(200);
      }
      expect(await show(row.qitemId)).not.toHaveProperty("notesSinceClaim");
    });

    it.each(["claim", "update"])("shows the latest outside note and a full log command after %s", async (pickup) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-19T12:59:00Z"));
      try {
        const row = await create();
        expect((await update(row.qitemId, "a@r", { transitionNote: "before pickup" })).status).toBe(200);
        if (pickup === "claim") {
          queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
        } else {
          expect((await update(row.qitemId, "b@r", { state: "in-progress" })).status).toBe(200);
        }
        expect((await update(row.qitemId, "a@r", { transitionNote: "first note" })).status).toBe(200);
        const latest = ` latest\n${"😀".repeat(120)} `;
        expect((await update(row.qitemId, "c@r", { transitionNote: latest })).status).toBe(200);
        expect((await update(row.qitemId, "b@r", { transitionNote: "holder progress" })).status).toBe(200);
        queueRepo.transitionLog.append({
          qitemId: row.qitemId, state: "in-progress", actorSession: "system:queue-audit", transitionNote: "internal audit receipt",
        });
        const before = queueRepo.listTransitions(row.qitemId);
        expect(await show(row.qitemId)).toMatchObject({
          state: "in-progress",
          notesSinceClaim: {
            count: 2,
            latest: { actorSession: "c@r", ts: "2026-11-19T12:59:00.000Z", excerpt: `latest ${"😀".repeat(112)}…` },
            transitionsCommand: `rig queue transitions '${row.qitemId}' --full`,
          },
        });
        expect(queueRepo.listTransitions(row.qitemId)).toEqual(before);
        expect(before.find(t => t.actorSession === "c@r")?.transitionNote).toBe(latest);
      } finally {
        vi.useRealTimers();
      }
    });

    it("starts a new note window when the holder reopens directly to in-progress", async () => {
      const row = await create();
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      expect((await update(row.qitemId, "a@r", { transitionNote: "old note" })).status).toBe(200);
      expect((await update(row.qitemId, "b@r", { state: "done", closureReason: "no-follow-on" })).status).toBe(200);
      expect((await update(row.qitemId, "b@r", { state: "in-progress", reopen: true, transitionNote: "reopen work" })).status).toBe(200);
      expect(await show(row.qitemId)).not.toHaveProperty("notesSinceClaim");
      expect((await update(row.qitemId, "a@r", { transitionNote: "new note" })).status).toBe(200);
      expect((await show(row.qitemId)).notesSinceClaim).toMatchObject({ count: 1, latest: { excerpt: "new note" } });
    });

    it("marks receipt-shaped entries as ambiguous without replacing the latest known note", async () => {
      const row = await create();
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      const note = `tags added: ["review"]`;
      const tags = await app.request(`/api/queue/${row.qitemId}/tags`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({ add: ["review"] }),
      });
      expect(tags.status).toBe(200);
      const onlyReceipt = (await show(row.qitemId)).notesSinceClaim;
      expect(onlyReceipt).toMatchObject({
        count: 0, ambiguous: { kind: "note-or-receipt", count: 1, latest: { actorSession: "a@r", excerpt: note } },
      });
      expect(onlyReceipt).not.toHaveProperty("latest");

      const authored = "Direct answer recorded in the shared notes.";
      expect((await update(row.qitemId, "a@r", { transitionNote: authored })).status).toBe(200);
      expect((await update(row.qitemId, "a@r", { summary: "new subject" })).status).toBe(200);
      expect((await update(row.qitemId, "a@r", { transitionNote: note })).status).toBe(200);
      expect((await show(row.qitemId)).notesSinceClaim).toMatchObject({
        count: 1, latest: { actorSession: "a@r", excerpt: authored },
        ambiguous: { kind: "note-or-receipt", count: 3, latest: { actorSession: "a@r", excerpt: note } },
      });
    });

    it.each([
      ["relay accepted", "relay-owner-notification-accepted "],
      ["relay failed", "relay-owner-notification-transport-failed "],
      ["Slack posted", "slack-owner-notification-posted "],
      ["Slack failed", "slack-owner-notification-transport-failed "],
    ])("omits a system %s receipt and keeps matching notes ambiguous", async (scenario, prefix) => {
      const row = await create();
      const id = row.qitemId;
      queueRepo.claim({ qitemId: id, destinationSession: "b@r" });
      expect((await update(id, "b@r", { state: "blocked", blockedOn: "external:approval" })).status).toBe(200);
      expect((await update(id, "a@r", { transitionNote: "check the revised plan" })).status).toBe(200);

      if (scenario === "relay accepted") {
        queueRepo.recordRelayOwnerNotificationAccepted({ qitemId: id, notificationKey: "episode", deliveryId: "delivered" });
      } else if (scenario === "relay failed") {
        queueRepo.recordRelayOwnerNotificationTransportFailed({
          qitemId: id, notificationKey: "episode", failureClass: "transport", detail: "closed",
        });
      } else {
        const detail = scenario === "Slack posted"
          ? "level=NOTICE kind=human-required message_ts=1.0 thread_ts=1.0"
          : "class=transport error=closed";
        queueRepo.update({ qitemId: id, actorSession: "daemon@kernel", transitionNote: `${prefix}notification_key=episode ${detail}` });
      }

      const receipt = queueRepo.listTransitions(id).at(-1)?.transitionNote;
      expect(receipt).toMatch(new RegExp(`^${prefix}`));
      expect((await show(id)).notesSinceClaim).not.toHaveProperty("ambiguous");
      // A real note with the same text still appears, even under a different actor.
      expect((await update(id, "a@r", { transitionNote: receipt })).status).toBe(200);
      expect((await show(id)).notesSinceClaim).toMatchObject({
        count: 1, latest: { actorSession: "a@r", excerpt: "check the revised plan" },
        ambiguous: {
          kind: "note-or-receipt", count: 1,
          latest: { actorSession: "a@r", excerpt: expect.stringContaining(prefix) },
        },
      });
    });

    it("keeps the latest outside note when the parked item's blocker is handed off", async () => {
      const row = await create();
      const blocker = await queueRepo.create({ sourceSession: "a@r", destinationSession: "c@r", body: "blocker", nudge: false });
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      expect((await update(row.qitemId, "b@r", { state: "blocked", blockedOn: blocker.qitemId })).status).toBe(200);
      expect((await update(row.qitemId, "a@r", { transitionNote: "outside note" })).status).toBe(200);
      const handoff = await app.request(`/api/queue/${blocker.qitemId}/handoff`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "c@r" },
        body: JSON.stringify({ toSession: "d@r", transitionNote: "carry on" }),
      });
      expect(handoff.status).toBe(201);
      const { created: { qitemId: next } } = await handoff.json();
      expect(await show(row.qitemId)).toMatchObject({
        blockedOn: next,
        notesSinceClaim: {
          count: 1, latest: { excerpt: "outside note" },
          ambiguous: {
            kind: "note-or-receipt", count: 1,
            latest: { actorSession: "c@r", excerpt: `blocker custody moved from ${blocker.qitemId} to ${next}` },
          },
        },
      });
    });

    it.each([
      ['human-answer-recorded: {"questionId":"choice","optionId":"yes"}'],
      ["RELAYED answer set returned to the asking seat"],
      ["Direct correction to a RELAYED answer"],
      ["Direct reply returned without placing it"],
      ["RELAYED answer recorded"],
      ["Direct answer recorded"],
      ["runner-permission-call-resolved: a tool batch resolved this denied call; no tool completion is claimed."],
      ["relinquished: ownership moved to host2 for transfer abc (archive 1234567890ab); fenced: awaiting reconciliation"],
    ])("keeps a possible user note visible when it matches an audit form", async (receipt) => {
      const row = await create();
      const id = row.qitemId;
      queueRepo.claim({ qitemId: id, destinationSession: "b@r" });
      expect((await update(id, "a@r", { transitionNote: "outside note" })).status).toBe(200);
      // Seed the legacy text in the claim window, then check a matching user note too.
      queueRepo.transitionLog.append({ qitemId: id, state: "in-progress", actorSession: "owner@external", transitionNote: receipt });
      expect((await update(id, "a@r", { transitionNote: receipt })).status).toBe(200);
      expect((await show(id)).notesSinceClaim).toMatchObject({
        count: 1, latest: { excerpt: "outside note" },
        ambiguous: { kind: "note-or-receipt", count: 2, latest: { actorSession: "a@r", excerpt: receipt } },
      });
    });

    it.each(["claim", "update"])("keeps the note window when the holder resumes a blocked item by %s", async (resume) => {
      const row = await create();
      const id = row.qitemId;
      queueRepo.claim({ qitemId: id, destinationSession: "b@r" });
      expect((await update(id, "a@r", { transitionNote: "first note" })).status).toBe(200);
      expect((await update(id, "b@r", { state: "blocked", blockedOn: "external:approval" })).status).toBe(200);
      expect((await update(id, "c@r", { transitionNote: "second note" })).status).toBe(200);
      expect((await show(id)).notesSinceClaim).toMatchObject({ count: 2 });
      const res = resume === "claim"
        ? await app.request(`/api/queue/${id}/claim`, {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
          body: JSON.stringify({ destinationSession: "b@r" }),
        })
        : await update(id, "b@r", { state: "in-progress" });
      expect(res.status).toBe(200);
      expect(await show(id)).toMatchObject({ state: "in-progress", notesSinceClaim: { count: 2, latest: { excerpt: "second note" } } });
    });

    it("uses the new claim after unclaim and omits the summary on close", async () => {
      const row = await create();
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      expect((await update(row.qitemId, "a@r", { transitionNote: "old note" })).status).toBe(200);
      queueRepo.unclaim(row.qitemId, "b@r", "return");
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      expect(await show(row.qitemId)).not.toHaveProperty("notesSinceClaim");
      expect((await update(row.qitemId, "a@r", { transitionNote: "new note" })).status).toBe(200);
      expect(await show(row.qitemId)).toMatchObject({ notesSinceClaim: { count: 1, latest: { excerpt: "new note" } } });
      expect((await update(row.qitemId, "b@r", { state: "done", closureReason: "no-follow-on" })).status).toBe(200);
      expect(await show(row.qitemId)).not.toHaveProperty("notesSinceClaim");
    });
  });

  describe("GET /:qitemId closing transition", () => {
    const update = (qitemId: string, body: Record<string, unknown>) => app.request(`/api/queue/${qitemId}/update`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify(body),
    });
    const show = async (qitemId: string) => (await app.request(`/api/queue/${qitemId}`)).json() as Promise<Record<string, any>>;

    it("a closed row carries the transition that closed it: state, reason, actor, time and note", async () => {
      const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      expect((await update(row.qitemId, { state: "done", closureReason: "no-follow-on", transitionNote: "shipped it" })).status).toBe(200);
      const closing = (await show(row.qitemId)).closingTransition;
      expect(closing).toMatchObject({ state: "done", closureReason: "no-follow-on", closureTarget: null, actorSession: "b@r", transitionNote: "shipped it" });
      expect(Number.isNaN(Date.parse(closing.ts))).toBe(false);
    });

    it("a later note on the closed row does not replace the closing note", async () => {
      const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      await update(row.qitemId, { state: "done", closureReason: "no-follow-on", transitionNote: "the report" });
      expect((await update(row.qitemId, { transitionNote: "afterthought" })).status).toBe(200);
      expect((await show(row.qitemId)).closingTransition).toMatchObject({ closureReason: "no-follow-on", transitionNote: "the report" });
    });

    it("a canceled row carries its note even with no closure reason", async () => {
      const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      expect((await update(row.qitemId, { state: "canceled", transitionNote: "no longer needed" })).status).toBe(200);
      expect((await show(row.qitemId)).closingTransition).toMatchObject({ state: "canceled", closureReason: null, transitionNote: "no longer needed" });
    });

    it.each(["pending", "in-progress", "blocked"])("a %s row has no closing block", async (state) => {
      const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      if (state !== "pending") queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      if (state === "blocked") await update(row.qitemId, { state: "blocked", blockedOn: "external:x", transitionNote: "continuation: wait", wakeAfterSeconds: 60 });
      const item = await show(row.qitemId);
      expect(item.state).toBe(state);
      expect(item).not.toHaveProperty("closingTransition");
    });

    it("a reopened row has no closing block until it closes again", async () => {
      const row = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      queueRepo.claim({ qitemId: row.qitemId, destinationSession: "b@r" });
      await update(row.qitemId, { state: "done", closureReason: "no-follow-on", transitionNote: "first close" });
      expect((await update(row.qitemId, { state: "in-progress", reopen: true, transitionNote: "more to do" })).status).toBe(200);
      expect(await show(row.qitemId)).not.toHaveProperty("closingTransition");
      await update(row.qitemId, { state: "done", closureReason: "no-follow-on", transitionNote: "second close" });
      expect((await show(row.qitemId)).closingTransition).toMatchObject({ transitionNote: "second close" });
    });
  });

  // 0.5.1-54 DR-1 — the create-path failed-nudge surface (the NAMED, human/agent-visible read path).
  it("DR-1: GET /undelivered surfaces the failed-nudge pending strand, V1-only", async () => {
    const failed = await queueRepo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "x" });
    queueRepo.recordNudgeAttempt(failed.qitemId, "failed:Session 'b@rig' not found");
    const delivered = await queueRepo.create({ sourceSession: "a@rig", destinationSession: "b@rig", body: "y" });
    queueRepo.recordNudgeAttempt(delivered.qitemId, "verified");
    const res = await app.request("/api/queue/undelivered");
    expect(res.status).toBe(200);
    const items = (await res.json()) as Array<{ qitemId: string; deliveryFailureClass: string | null }>;
    const ids = items.map((i) => i.qitemId);
    expect(ids, "the failed-nudge strand is surfaced").toContain(failed.qitemId);
    expect(ids, "V1-only: a delivered row is not surfaced").not.toContain(delivered.qitemId);
    // classifier fold: the not-found strand is labeled permanent-topology (unresolvable on this daemon).
    const strand = items.find((i) => i.qitemId === failed.qitemId)!;
    expect(strand.deliveryFailureClass, "the not-found strand is labeled permanent-topology").toBe("permanent-topology");
  });

  // ── P18 sender-provenance: /inbox/drop derives the sender from the authenticated transport
  // header (X-OpenRig-Session), never a request-body claim; refuses-unattributable LOUD when absent. ──
  describe("P18 sender-provenance", () => {
    it("records the TRANSPORT-DERIVED sender (header), IGNORING a forged body senderSession/authenticatedSender", async () => {
      const res = await app.request("/api/queue/inbox/drop", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@rig" },
        body: JSON.stringify({
          destinationSession: "bob@rig", body: "hi",
          senderSession: "mallory@rig", authenticatedSender: "mallory@rig", // forged body claims — must be ignored
        }),
      });
      expect(res.status).toBe(201);
      const entry = await res.json() as { senderSession: string };
      expect(entry.senderSession).toBe("alice@rig"); // the header wins; the forged body claim never lands
    });

    it("header absent (no body sender read) → 400 actor_required (P18 sweep: parameter completeness, not the retired 401 refusal)", async () => {
      const res = await app.request("/api/queue/inbox/drop", {
        method: "POST",
        headers: { "Content-Type": "application/json" }, // NO X-OpenRig-Session
        body: JSON.stringify({ destinationSession: "bob@rig", body: "hi", senderSession: "mallory@rig" }),
      });
      // inbox/drop never reads a body sender (forgeable), so with no header there is no actor to LABEL →
      // 400 actor_required (the queue.ts:215 class), NOT the retired 401 refusal-of-an-uncertifiable-sender.
      expect(res.status).toBe(400);
      const err = await res.json() as { error: string; message: string };
      expect(err.error).toBe("actor_required");
      expect(err.message).toMatch(/X-OpenRig-Session/);
      // The header is set by the CLI from the seat's environment; it isn't called authenticated.
      expect(err.message).toContain("no transport identity (no X-OpenRig-Session header, which the CLI sets from the seat's OPENRIG_SESSION_NAME)");
      expect(err.message).not.toMatch(/authenticated/i);
    });
  });

  it("inbox drop — era-stamps inbox_entries transport:v1 (P21 §4 derived-era boundary)", async () => {
    const res = await app.request("/api/queue/inbox/drop", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "sender@rig" },
      body: JSON.stringify({ destinationSession: "dest@rig", body: "hi" }),
    });
    expect(res.status).toBe(201);
    const { inboxId } = (await res.json()) as { inboxId: string };
    // The dropped entry's sender is transport-derived → the channel-of-record row is stamped transport:v1.
    const row = db
      .prepare("SELECT identity_provenance FROM inbox_entries WHERE inbox_id = ?")
      .get(inboxId) as { identity_provenance: string | null } | undefined;
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  // P21 I3 — inbox absorb/deny (receiverSession) + outbox record (senderSession) were the LIVE
  // allow-all body-supplied identity sites (specimen-5 family). I3 derives them from the header.
  async function dropEntry(dest: string, sender: string): Promise<string> {
    const res = await app.request("/api/queue/inbox/drop", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": sender },
      body: JSON.stringify({ destinationSession: dest, body: "hi" }),
    });
    return ((await res.json()) as { inboxId: string }).inboxId;
  }

  it("outbox record — still accepts a normal (non-reserved) outboxId", async () => {
    const res = await app.request("/api/queue/outbox/record", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "sender@rig" },
      body: JSON.stringify({ destinationSession: "dest@rig", body: "ordinary audit" }),
    });
    expect(res.status).toBe(201);
  });

  it("inbox absorb — header absent + body receiverSession → delivers under the claimed actor, transition claimed:v1 (deliver-and-label)", async () => {
    const inboxId = await dropEntry("dest@rig", "sender@rig");
    const res = await app.request(`/api/queue/inbox/${inboxId}/absorb`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ receiverSession: "dest@rig" }),
    });
    expect(res.status).toBe(200);
    const { qitemId } = (await res.json()) as { qitemId: string };
    const row = db
      .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid ASC LIMIT 1")
      .get(qitemId) as { identity_provenance: string | null } | undefined;
    expect(row?.identity_provenance).toBe("claimed:v1");
  });

  it("inbox absorb — header present + differing body receiverSession → wire supersedes (delivers under dest@rig, transport:v1); 409 retired", async () => {
    const inboxId = await dropEntry("dest@rig", "sender@rig");
    const res = await app.request(`/api/queue/inbox/${inboxId}/absorb`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dest@rig" },
      body: JSON.stringify({ receiverSession: "mallory@rig" }), // superseded by the wire identity
    });
    expect(res.status).toBe(200);
    const { qitemId } = (await res.json()) as { qitemId: string };
    const row = db
      .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid ASC LIMIT 1")
      .get(qitemId) as { identity_provenance: string | null } | undefined;
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("inbox absorb — derives receiver from the header + era-stamps the absorbed qitem transport:v1", async () => {
    const inboxId = await dropEntry("dest@rig", "sender@rig");
    const res = await app.request(`/api/queue/inbox/${inboxId}/absorb`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dest@rig" },
      body: JSON.stringify({ receiverSession: "dest@rig" }),
    });
    expect(res.status).toBe(200);
    const { qitemId } = (await res.json()) as { qitemId: string };
    // The absorb is a transport-derived receiver action → the created qitem's transition is transport:v1.
    const row = db
      .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid ASC LIMIT 1")
      .get(qitemId) as { identity_provenance: string | null } | undefined;
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("inbox deny — header absent + body receiverSession → delivers under the claimed actor (200); 401 retired", async () => {
    const inboxId = await dropEntry("dest@rig", "sender@rig");
    const res = await app.request(`/api/queue/inbox/${inboxId}/deny`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ receiverSession: "dest@rig", reason: "nope" }),
    });
    expect(res.status).toBe(200);
  });

  it("inbox deny — header present + differing body receiverSession → wire supersedes, delivers (200); 409 retired", async () => {
    const inboxId = await dropEntry("dest@rig", "sender@rig");
    const res = await app.request(`/api/queue/inbox/${inboxId}/deny`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dest@rig" },
      body: JSON.stringify({ receiverSession: "mallory@rig", reason: "nope" }), // superseded by the wire identity
    });
    expect(res.status).toBe(200);
  });

  it("inbox deny — derives receiver from the header (200)", async () => {
    const inboxId = await dropEntry("dest@rig", "sender@rig");
    const res = await app.request(`/api/queue/inbox/${inboxId}/deny`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dest@rig" },
      body: JSON.stringify({ receiverSession: "dest@rig", reason: "not mine" }),
    });
    expect(res.status).toBe(200);
  });

  it("outbox record — header absent + body senderSession → delivers under the claimed actor, outbox_entries claimed:v1", async () => {
    const res = await app.request("/api/queue/outbox/record", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ senderSession: "me@rig", destinationSession: "you@rig", body: "hi" }),
    });
    expect(res.status).toBe(201);
    const { outboxId } = (await res.json()) as { outboxId: string };
    const row = db
      .prepare("SELECT identity_provenance FROM outbox_entries WHERE outbox_id = ?")
      .get(outboxId) as { identity_provenance: string | null } | undefined;
    expect(row?.identity_provenance).toBe("claimed:v1");
  });

  it("outbox record — header present + differing body senderSession → wire supersedes (transport:v1); 409 retired", async () => {
    const res = await app.request("/api/queue/outbox/record", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "me@rig" },
      body: JSON.stringify({ senderSession: "evil@rig", destinationSession: "you@rig", body: "hi" }), // superseded
    });
    expect(res.status).toBe(201);
    const { outboxId } = (await res.json()) as { outboxId: string };
    const row = db
      .prepare("SELECT identity_provenance FROM outbox_entries WHERE outbox_id = ?")
      .get(outboxId) as { identity_provenance: string | null } | undefined;
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("outbox record — derives sender from the header + era-stamps outbox_entries transport:v1", async () => {
    const res = await app.request("/api/queue/outbox/record", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "me@rig" },
      body: JSON.stringify({ senderSession: "me@rig", destinationSession: "you@rig", body: "hi" }),
    });
    expect(res.status).toBe(201);
    const { outboxId } = (await res.json()) as { outboxId: string };
    const row = db
      .prepare("SELECT identity_provenance FROM outbox_entries WHERE outbox_id = ?")
      .get(outboxId) as { identity_provenance: string | null } | undefined;
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("POST /api/queue/create creates a qitem", async () => {
    const res = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@rig" },
      body: JSON.stringify({
        sourceSession: "alice@rig",
        destinationSession: "bob@rig",
        body: "do thing",
        priority: "urgent",
      }),
    });
    expect(res.status).toBe(201);
    const data = (await res.json()) as { qitemId: string; state: string; priority: string };
    expect(data.state).toBe("pending");
    expect(data.priority).toBe("urgent");
  });

  // P21 I3 — create's sender is the transport header (X-OpenRig-Session), NEVER a body claim.
  // Adopt-drop window: a body sourceSession is tolerated ONLY when it EQUALS the transport identity.
  it("create — header absent + body sourceSession → delivers under the claimed actor, transition claimed:v1", async () => {
    const res = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceSession: "bob@rig", destinationSession: "dst@rig", body: "hi" }),
    });
    expect(res.status).toBe(201);
    const { qitemId } = (await res.json()) as { qitemId: string };
    const t = db
      .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid ASC LIMIT 1")
      .get(qitemId) as { identity_provenance: string | null } | undefined;
    expect(t?.identity_provenance).toBe("claimed:v1");
  });

  it("create — header present + differing body sourceSession → wire supersedes (source alice@rig, transport:v1); 409 retired", async () => {
    const res = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@rig" },
      body: JSON.stringify({ sourceSession: "bob@rig", destinationSession: "dst@rig", body: "hi" }), // superseded
    });
    expect(res.status).toBe(201);
    const { qitemId } = (await res.json()) as { qitemId: string };
    const row = db
      .prepare("SELECT source_session FROM queue_items WHERE qitem_id = ?")
      .get(qitemId) as { source_session: string } | undefined;
    expect(row?.source_session).toBe("alice@rig");
    const t = db
      .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid ASC LIMIT 1")
      .get(qitemId) as { identity_provenance: string | null } | undefined;
    expect(t?.identity_provenance).toBe("transport:v1");
  });

  it("create — derives source_session from the transport header, never the body (equal claim tolerated)", async () => {
    const res = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@rig" },
      body: JSON.stringify({ sourceSession: "alice@rig", destinationSession: "dst@rig", body: "hi" }),
    });
    expect(res.status).toBe(201);
    const { qitemId } = (await res.json()) as { qitemId: string };
    const row = db
      .prepare("SELECT source_session FROM queue_items WHERE qitem_id = ?")
      .get(qitemId) as { source_session: string } | undefined;
    expect(row?.source_session).toBe("alice@rig");
  });

  it("create — era-stamps the created transition transport:v1 (P21 §4 derived-era boundary)", async () => {
    const res = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@rig" },
      body: JSON.stringify({ sourceSession: "alice@rig", destinationSession: "dst@rig", body: "hi" }),
    });
    expect(res.status).toBe(201);
    const { qitemId } = (await res.json()) as { qitemId: string };
    // The 'created' transition's actor is transport-derived → stamped transport:v1 (absence = claimed-era).
    const row = db
      .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid ASC LIMIT 1")
      .get(qitemId) as { identity_provenance: string | null } | undefined;
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  // P21 I3 — update's actor is the transport header (X-OpenRig-Session), NEVER a body claim.
  async function createForUpdate(session: string): Promise<string> {
    const create = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": session },
      body: JSON.stringify({ sourceSession: session, destinationSession: "worker@r", body: "x" }),
    });
    return ((await create.json()) as { qitemId: string }).qitemId;
  }

  it("update — header absent + body actorSession → delivers under the claimed actor, transition claimed:v1", async () => {
    const qitemId = await createForUpdate("a@r");
    const res = await app.request(`/api/queue/${qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actorSession: "worker@r", state: "in-progress" }),
    });
    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT actor_session, identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; identity_provenance: string | null } | undefined;
    expect(row?.actor_session).toBe("worker@r");
    expect(row?.identity_provenance).toBe("claimed:v1");
  });

  it("update — header present + differing body actorSession → wire supersedes (actor worker@r, transport:v1); 409 retired", async () => {
    const qitemId = await createForUpdate("a@r");
    const res = await app.request(`/api/queue/${qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "worker@r" },
      body: JSON.stringify({ actorSession: "mallory@r", state: "in-progress" }), // superseded by the wire identity
    });
    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT actor_session, identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; identity_provenance: string | null } | undefined;
    expect(row?.actor_session).toBe("worker@r");
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("update — derives the transition actor from the transport header, never the body", async () => {
    const qitemId = await createForUpdate("a@r");
    const res = await app.request(`/api/queue/${qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "worker@r" },
      body: JSON.stringify({ actorSession: "worker@r", state: "in-progress" }),
    });
    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT actor_session, identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; identity_provenance: string | null } | undefined;
    expect(row?.actor_session).toBe("worker@r");
    // P21 §4 era-stamp: a transport-derived actor is stamped transport:v1 (absence = claimed-era).
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  // P21 I3 — handoff / handoff-and-complete derive fromSession from the transport header, never body.
  async function createForHandoff(dest: string): Promise<string> {
    const create = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@r" },
      body: JSON.stringify({ sourceSession: "orch@r", destinationSession: dest, body: "x" }),
    });
    return ((await create.json()) as { qitemId: string }).qitemId;
  }

  for (const verb of ["handoff", "handoff-and-complete"] as const) {
    it(`${verb} — header absent + body fromSession → delivers under the claimed actor, close transition claimed:v1`, async () => {
      const qitemId = await createForHandoff("b@r");
      const res = await app.request(`/api/queue/${qitemId}/${verb}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fromSession: "b@r", toSession: "c@r" }),
      });
      expect(res.status).toBe(201);
      const closed = db
        .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(qitemId) as { identity_provenance: string | null } | undefined;
      expect(closed?.identity_provenance).toBe("claimed:v1");
    });

    it(`${verb} — header present + differing body fromSession → wire supersedes (delivers, transport:v1); 409 retired`, async () => {
      const qitemId = await createForHandoff("b@r");
      const res = await app.request(`/api/queue/${qitemId}/${verb}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ fromSession: "mallory@r", toSession: "c@r" }), // superseded by the wire identity
      });
      expect(res.status).toBe(201);
      const closed = db
        .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(qitemId) as { identity_provenance: string | null } | undefined;
      expect(closed?.identity_provenance).toBe("transport:v1");
    });

    it(`${verb} — derives fromSession from the header + era-stamps the close transition transport:v1`, async () => {
      const qitemId = await createForHandoff("b@r");
      const res = await app.request(`/api/queue/${qitemId}/${verb}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({ fromSession: "b@r", toSession: "c@r" }),
      });
      expect(res.status).toBe(201);
      // The source-close transition (handed-off/done) actor is transport-derived → transport:v1.
      const closed = db
        .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(qitemId) as { identity_provenance: string | null } | undefined;
      expect(closed?.identity_provenance).toBe("transport:v1");
    });
  }

  // #131 — under load the CLI's locality probe can time out and stamp THIS daemon's own self-host id
  // onto the sender (member@rig@<selfHostId>). The daemon must canonicalize that back to the bare local
  // seat before every actor compare/record; a FOREIGN host qualifier stays verbatim.
  describe("self-host-suffixed transport identity (#131)", () => {
    const SELF = "host-self-131";
    let priorSelfId: string | null;
    beforeEach(() => { priorSelfId = getSelfHostId(); setSelfHostId(SELF); });
    afterEach(() => setSelfHostId(priorSelfId));
    const post = (url: string, session: string, body: unknown) => app.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": session },
      body: JSON.stringify(body),
    });
    const lastActor = (qitemId: string) => (db
      .prepare("SELECT actor_session FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string }).actor_session;

    it("claim — a self-host-suffixed claimant resolves to the local seat (was claim_destination_mismatch)", async () => {
      const qitemId = await createForHandoff("b@r");
      const res = await post(`/api/queue/${qitemId}/claim`, `b@r@${SELF}`, {});
      expect(res.status).toBe(200);
      expect(((await res.json()) as { state: string }).state).toBe("in-progress");
      expect(lastActor(qitemId)).toBe("b@r");
    });

    it("claim — a FOREIGN-host-suffixed claimant is preserved and still refused", async () => {
      const qitemId = await createForHandoff("b@r");
      const res = await post(`/api/queue/${qitemId}/claim`, "b@r@host-elsewhere", {});
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(await res.json())).toContain("claim_destination_mismatch");
    });

    it("unclaim, update and handoff record the canonical local actor", async () => {
      const qitemId = await createAndClaim("b@r");
      expect((await post(`/api/queue/${qitemId}/unclaim`, `b@r@${SELF}`, {})).status).toBe(200);
      expect(lastActor(qitemId)).toBe("b@r");
      expect((await post(`/api/queue/${qitemId}/claim`, `b@r@${SELF}`, {})).status).toBe(200);
      expect((await post(`/api/queue/${qitemId}/update`, `b@r@${SELF}`, { transitionNote: "progress" })).status).toBe(200);
      expect(lastActor(qitemId)).toBe("b@r");
      const handoff = await post(`/api/queue/${qitemId}/handoff`, `b@r@${SELF}`, { toSession: "c@r", body: "next" });
      expect(handoff.status).toBeLessThan(300);
      const source = db.prepare("SELECT source_session FROM queue_items WHERE destination_session = 'c@r'").get() as { source_session: string };
      expect(source.source_session).toBe("b@r");
    });

    it("create — a self-host-suffixed sender is stored as the bare local source", async () => {
      const res = await post("/api/queue/create", `orch@r@${SELF}`, { destinationSession: "b@r", body: "x" });
      expect(res.status).toBeLessThan(300);
      const qitemId = ((await res.json()) as { qitemId: string }).qitemId;
      const row = db.prepare("SELECT source_session FROM queue_items WHERE qitem_id = ?").get(qitemId) as { source_session: string };
      expect(row.source_session).toBe("orch@r");
    });
  });

  // P21 I3 — claim/unclaim derive the claimant (destinationSession) from the transport header.
  // The repo still enforces you can only (un)claim an item assigned to your identity.
  async function createAndClaim(dest: string): Promise<string> {
    const qitemId = await createForHandoff(dest);
    await app.request(`/api/queue/${qitemId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": dest },
      body: JSON.stringify({ destinationSession: dest }),
    });
    return qitemId;
  }

  it("claim — header absent + body destinationSession → delivers under the claimed actor, transition claimed:v1", async () => {
    const qitemId = await createForHandoff("b@r");
    const res = await app.request(`/api/queue/${qitemId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationSession: "b@r" }),
    });
    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT actor_session, identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; identity_provenance: string | null } | undefined;
    expect(row?.actor_session).toBe("b@r");
    expect(row?.identity_provenance).toBe("claimed:v1");
  });

  it("claim — header present + differing body destinationSession → wire supersedes (claimant b@r, transport:v1); 409 retired", async () => {
    const qitemId = await createForHandoff("b@r");
    const res = await app.request(`/api/queue/${qitemId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ destinationSession: "mallory@r" }), // superseded by the wire identity
    });
    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT actor_session, identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; identity_provenance: string | null } | undefined;
    expect(row?.actor_session).toBe("b@r");
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("claim — derives the claimant from the header + era-stamps the transition transport:v1", async () => {
    const qitemId = await createForHandoff("b@r");
    const res = await app.request(`/api/queue/${qitemId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ destinationSession: "b@r" }),
    });
    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT actor_session, identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; identity_provenance: string | null } | undefined;
    expect(row?.actor_session).toBe("b@r");
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("unclaim — header absent + body destinationSession → delivers under the claimed actor, transition claimed:v1", async () => {
    const qitemId = await createAndClaim("b@r");
    const res = await app.request(`/api/queue/${qitemId}/unclaim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationSession: "b@r" }),
    });
    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT actor_session, identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; identity_provenance: string | null } | undefined;
    expect(row?.actor_session).toBe("b@r");
    expect(row?.identity_provenance).toBe("claimed:v1");
  });

  it("unclaim — header present + differing body destinationSession → wire supersedes (b@r, transport:v1); 409 retired", async () => {
    const qitemId = await createAndClaim("b@r");
    const res = await app.request(`/api/queue/${qitemId}/unclaim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ destinationSession: "mallory@r" }), // superseded by the wire identity
    });
    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT actor_session, identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; identity_provenance: string | null } | undefined;
    expect(row?.actor_session).toBe("b@r");
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("unclaim — derives the claimant from the header + era-stamps the transition transport:v1", async () => {
    const qitemId = await createAndClaim("b@r");
    const res = await app.request(`/api/queue/${qitemId}/unclaim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ destinationSession: "b@r" }),
    });
    expect(res.status).toBe(200);
    const row = db
      .prepare("SELECT actor_session, identity_provenance FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(qitemId) as { actor_session: string; identity_provenance: string | null } | undefined;
    expect(row?.actor_session).toBe("b@r");
    expect(row?.identity_provenance).toBe("transport:v1");
  });

  it("POST /api/queue/:id/update with state=done WITHOUT closure_reason returns 400 with validReasons", async () => {
    const create = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
      body: JSON.stringify({ sourceSession: "a@r", destinationSession: "b@r", body: "x" }),
    });
    const item = (await create.json()) as { qitemId: string };

    const update = await app.request(`/api/queue/${item.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ actorSession: "b@r", state: "done" }),
    });
    expect(update.status).toBe(400);
    const data = (await update.json()) as { error: string; validReasons: string[] };
    expect(data.error).toBe("missing_closure_reason");
    expect(data.validReasons).toEqual(DONE_CLOSURE_REASONS);
  });

  it("POST /api/queue/:id/update accepts each valid closure reason", async () => {
    for (const reason of DONE_CLOSURE_REASONS) {
      const create = await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({ sourceSession: "a@r", destinationSession: "b@r", body: `for-${reason}` }),
      });
      const item = (await create.json()) as { qitemId: string };

      const requiresTarget = reason === "handed_off_to" || reason === "escalation";
      const closureTarget = reason === "handed_off_to" ? "c@r" : "downstream-target";
      if (reason === "handed_off_to") await queueRepo.create({
        sourceSession: "b@r", destinationSession: closureTarget,
        body: "continue the work", chainOfRecord: [item.qitemId], nudge: false,
      });
      const update = await app.request(`/api/queue/${item.qitemId}/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({
          actorSession: "b@r",
          state: "done",
          closureReason: reason,
          ...(requiresTarget ? { closureTarget } : {}),
        }),
      });
      expect(update.status).toBe(200);
      const data = (await update.json()) as { state: string; closureReason: string };
      expect(data.state).toBe("done");
      expect(data.closureReason).toBe(reason);
    }
  });

  it("POST /api/queue/:id/update rejects done + blocked_on as a client error", async () => {
    const item = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "wait for work", nudge: false });
    const update = await app.request(`/api/queue/${item.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
      body: JSON.stringify({ state: "done", closureReason: "blocked_on", closureTarget: "qitem-child" }),
    });
    expect(update.status).toBe(400);
    const data = (await update.json()) as { error: string; message: string; validReasons: string[] };
    expect(data.error).toBe("invalid_closure_reason");
    expect(data.message).toContain("state=done is terminal");
    expect(data.message).toContain("rig queue block <id> --on <child>");
    expect(data.validReasons).not.toContain("blocked_on");
    expect(queueRepo.getByIdOrThrow(item.qitemId).state).toBe("pending");
  });

  it("POST /api/queue/:id/handoff returns closed + created in one transaction", async () => {
    const create = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
      body: JSON.stringify({ sourceSession: "a@r", destinationSession: "b@r", body: "x" }),
    });
    const item = (await create.json()) as { qitemId: string };

    const handoff = await app.request(`/api/queue/${item.qitemId}/handoff`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" }, // P21 I3: handoff actor from the transport header
      body: JSON.stringify({ fromSession: "b@r", toSession: "c@r", transitionNote: "specialty" }),
    });
    expect(handoff.status).toBe(201);
    const data = (await handoff.json()) as {
      closed: { state: string; closureReason: string; handedOffTo: string };
      created: { state: string; destinationSession: string; handedOffFrom: string };
    };
    expect(data.closed.state).toBe("handed-off");
    expect(data.closed.closureReason).toBe("handed_off_to");
    expect(data.closed.handedOffTo).toBe("c@r");
    expect(data.created.state).toBe("pending");
    expect(data.created.destinationSession).toBe("c@r");
    expect(data.created.handedOffFrom).toBe(item.qitemId);
  });

  it("GET /api/queue/:id returns the qitem; transitions endpoint returns the log", async () => {
    const create = await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
      body: JSON.stringify({ sourceSession: "a@r", destinationSession: "b@r", body: "x" }),
    });
    const item = (await create.json()) as { qitemId: string };

    const get = await app.request(`/api/queue/${item.qitemId}`);
    expect(get.status).toBe(200);

    const transitions = await app.request(`/api/queue/${item.qitemId}/transitions`);
    expect(transitions.status).toBe(200);
    const tlist = (await transitions.json()) as Array<{ state: string }>;
    expect(tlist).toHaveLength(1);
    expect(tlist[0]!.state).toBe("pending");
  });

  it("reads stored transition history without inspecting the owner's live activity", async () => {
    const item = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "review" });
    const expected = queueRepo.listTransitions(item.qitemId);
    const activity = vi.fn(() => null);
    queueRepo.attachActivityReader(activity);

    const response = await app.request(`/api/queue/${item.qitemId}/transitions`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
    expect(activity).not.toHaveBeenCalled();
  });

  it("returns a missing history's 404 without inspecting live activity", async () => {
    const activity = vi.fn(() => null);
    queueRepo.attachActivityReader(activity);

    const response = await app.request("/api/queue/missing-row/transitions");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "qitem_not_found" });
    expect(activity).not.toHaveBeenCalled();
  });

  it("inbox drop / absorb / deny round-trip", async () => {
    const drop = await app.request("/api/queue/inbox/drop", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" }, // P18: transport-derived sender
      body: JSON.stringify({
        destinationSession: "b@r",
        body: "async",
      }),
    });
    expect(drop.status).toBe(201);
    const entry = (await drop.json()) as { inboxId: string };

    const absorb = await app.request(`/api/queue/inbox/${entry.inboxId}/absorb`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" }, // P21 I3: receiver from the transport header
      body: JSON.stringify({ receiverSession: "b@r" }),
    });
    expect(absorb.status).toBe(200);
    const absorbed = (await absorb.json()) as { qitemId: string };
    expect(absorbed.qitemId).toMatch(/^qitem-/);

    // Second drop + deny path
    const drop2 = await app.request("/api/queue/inbox/drop", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" }, // P18: transport-derived sender
      body: JSON.stringify({ destinationSession: "b@r", body: "skip" }),
    });
    const entry2 = (await drop2.json()) as { inboxId: string };
    const deny = await app.request(`/api/queue/inbox/${entry2.inboxId}/deny`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" }, // P21 I3: receiver from the transport header
      body: JSON.stringify({ receiverSession: "b@r", reason: "off-topic" }),
    });
    expect(deny.status).toBe(200);
  });

  it("outbox record + list round-trip", async () => {
    const record = await app.request("/api/queue/outbox/record", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" }, // P21 I3: outbox sender from the transport header
      body: JSON.stringify({ senderSession: "a@r", destinationSession: "b@r", body: "fyi" }),
    });
    expect(record.status).toBe(201);

    const list = await app.request("/api/queue/outbox/list?senderSession=a@r");
    expect(list.status).toBe(200);
    const data = (await list.json()) as Array<{ body: string }>;
    expect(data).toHaveLength(1);
    expect(data[0]!.body).toBe("fyi");
  });

  it("outbox list for a rig returns what its seats sent and what was sent to them, in one read", async () => {
    for (const [from, to, body] of [["a@r", "b@r", "inside"], ["c@other", "b@r", "into r"], ["c@other", "d@other", "elsewhere"]]) {
      const record = await app.request("/api/queue/outbox/record", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": from! },
        body: JSON.stringify({ senderSession: from, destinationSession: to, body }),
      });
      expect(record.status).toBe(201);
    }
    const list = await app.request("/api/queue/outbox/list?rig=r");
    expect(list.status).toBe(200);
    expect(((await list.json()) as Array<{ body: string }>).map((e) => e.body).sort()).toEqual(["inside", "into r"]);
    // Control: the per-seat read is unchanged, one sender's messages wherever they went.
    const seat = await app.request("/api/queue/outbox/list?senderSession=c@other");
    expect(((await seat.json()) as Array<{ body: string }>).map((e) => e.body).sort()).toEqual(["elsewhere", "into r"]);
    expect((await app.request("/api/queue/outbox/list")).status).toBe(400);
  });

  it("queue, inbox and outbox list refuse only a non-numeric or unbindable limit (#586)", async () => {
    for (const body of ["one", "two", "three"]) {
      const res = await app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({ destinationSession: "b@r", body, nudge: false }),
      });
      expect(res.status).toBe(201);
    }
    await expectLimitParsing(app, "/api/queue/list?destinationSession=b@r");
    await expectLimitParsing(app, "/api/queue/inbox/list?destinationSession=b@r");
    await expectLimitParsing(app, "/api/queue/outbox/list?senderSession=a@r");
  });

  it("GET /api/queue/overdue refuses only a positive limit SQLite cannot bind; every limit main serves is still served", async () => {
    for (const body of ["one", "two", "three"]) {
      const res = await app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({ destinationSession: "b@r", body, nudge: false }),
      });
      expect(res.status).toBe(201);
    }
    const overdue = db.prepare("UPDATE queue_items SET state = 'in-progress', closure_required_at = ? WHERE body = ?");
    overdue.run("2026-01-01T00:00:01.000Z", "one");
    overdue.run("2026-01-01T00:00:02.000Z", "two");
    overdue.run("2026-01-01T00:00:03.000Z", "three");
    const bodies = async (query: string) => {
      const res = await app.request(`/api/queue/overdue${query}`);
      return { status: res.status, bodies: res.status === 200 ? ((await res.json()) as Array<{ body: string }>).map((q) => q.body) : await res.json() };
    };
    const all = { status: 200, bodies: ["one", "two", "three"] };
    expect(await bodies("")).toEqual(all);
    expect(await bodies("?limit=2")).toEqual({ status: 200, bodies: ["one", "two"] });

    // A positive limit SQLite cannot bind was a 500; it is now a 400.
    for (const limit of ["9223372036854775296", "99999999999999999999"]) {
      expect({ limit, ...(await bodies(`?limit=${limit}`)) })
        .toEqual({ limit, status: 400, bodies: { error: "limit must be an integer" } });
    }
    // Every limit main serves keeps its answer: the largest bindable value, and the values the
    // route's normalization drops (non-numeric, non-positive, and magnitudes that parse to Infinity).
    const nines = "9".repeat(400);
    for (const limit of ["9223372036854775295", "abc", "-1", "0", "-99999999999999999999", nines, `-${nines}`]) {
      expect({ limit, ...(await bodies(`?limit=${limit}`)) }).toEqual({ limit, ...all });
    }
  });

  it("GET /api/queue/list filters by destination + state", async () => {
    await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
      body: JSON.stringify({ sourceSession: "a@r", destinationSession: "b@r", body: "1" }),
    });
    await app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
      body: JSON.stringify({ sourceSession: "a@r", destinationSession: "c@r", body: "2" }),
    });
    const res = await app.request("/api/queue/list?destinationSession=b@r");
    const data = (await res.json()) as unknown[];
    expect(data).toHaveLength(1);
  });

  it("skips the compaction read for terminal queue listings without changing their response (#3645)", async () => {
    const states = ["done", "failed", "denied", "canceled", "handed-off"];
    const claimedAt = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    const insert = db.prepare(`INSERT INTO queue_items
      (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, claimed_at)
      VALUES (?, ?, ?, 'lead@r', 'worker@r', ?, 'work', ?)`);
    for (const state of states) {
      for (let i = 0; i < 10; i++) insert.run(`${state}-${i}`, claimedAt, claimedAt, state, claimedAt);
    }
    insert.run("open", claimedAt, claimedAt, "in-progress", claimedAt);

    const readCompaction = vi.fn(() => ({ stage: "restore-pending" as const, since: Date.now() }));
    const listing = `/api/queue/list?state=${states.join(",")}&limit=100`;
    const urls = [listing, `${listing}&compact=1`];
    const read = async (url: string) => {
      const response = await app.request(url);
      expect(response.status).toBe(200);
      return response.json();
    };
    const expected = await Promise.all(urls.map(read));
    expect(expected[0]).toHaveLength(50);
    expect(expected[1]).toHaveLength(50);

    queueRepo.attachCompactionReader(readCompaction);
    expect(await Promise.all(urls.map(read))).toEqual(expected);
    expect(readCompaction).not.toHaveBeenCalled();

    const active = await read("/api/queue/list?state=in-progress");
    expect(active).toMatchObject([{ qitemId: "open", pickup: { state: "working", grace: "restore-pending" } }]);
    expect(readCompaction).toHaveBeenCalledExactlyOnceWith("worker@r");
  });

  it("issue2728 applies repeated exact tags before the limit and composes existing filters", async () => {
    const seed = async (item: {
      body: string;
      tags: string[];
      createdAt: string;
      targetRepo?: string;
      sourceSession?: string;
      destinationSession?: string;
      state?: string;
    }) => {
      const created = await queueRepo.create({
        sourceSession: item.sourceSession ?? "lead@rig-a",
        destinationSession: item.destinationSession ?? "worker@rig-a",
        body: item.body,
        tags: item.tags,
        targetRepo: item.targetRepo ?? "repo-a",
        nudge: false,
      });
      db.prepare("UPDATE queue_items SET ts_created = ?, state = ? WHERE qitem_id = ?")
        .run(item.createdAt, item.state ?? "pending", created.qitemId);
      return created.qitemId;
    };

    const olderMatch = await seed({
      body: "older exact match",
      tags: ["review", "publish"],
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const newerOneTag = await seed({
      body: "newer review-only row",
      tags: ["review"],
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    await seed({ body: "wrong repo", tags: ["review", "publish"], targetRepo: "repo-b", createdAt: "2026-01-03T00:00:00.000Z" });
    await seed({ body: "wrong destination", tags: ["review", "publish"], destinationSession: "other@rig-a", createdAt: "2026-01-04T00:00:00.000Z" });
    await seed({ body: "wrong state", tags: ["review", "publish"], state: "done", createdAt: "2026-01-05T00:00:00.000Z" });
    await seed({ body: "wrong rig", tags: ["review", "publish"], sourceSession: "lead@other-rig", destinationSession: "worker@other-rig", createdAt: "2026-01-06T00:00:00.000Z" });
    await seed({ body: "case variant is not exact", tags: ["Review", "publish"], createdAt: "2026-01-07T00:00:00.000Z" });
    await seed({ body: "substring is not exact", tags: ["reviewer", "publish"], createdAt: "2026-01-08T00:00:00.000Z" });
    await seed({ body: "comma-joined tag stays literal", tags: ["review,publish"], createdAt: "2026-01-09T00:00:00.000Z" });

    const query = "targetRepo=repo-a&destinationSession=worker%40rig-a&state=pending&rig=rig-a";
    const bounded = await app.request(`/api/queue/list?tag=review&tag=publish&${query}&limit=1`);
    expect(bounded.status).toBe(200);
    expect(((await bounded.json()) as Array<{ qitemId: string }>).map((item) => item.qitemId)).toEqual([olderMatch]);

    const exactOnly = await app.request(`/api/queue/list?tag=review&tag=publish&${query}&limit=10`);
    expect(exactOnly.status).toBe(200);
    expect(((await exactOnly.json()) as Array<{ qitemId: string }>).map((item) => item.qitemId)).toEqual([olderMatch]);

    const single = await app.request(`/api/queue/list?tag=review&${query}&limit=5`);
    expect(((await single.json()) as Array<{ qitemId: string }>).map((item) => item.qitemId)).toEqual([newerOneTag, olderMatch]);

    const active = await app.request("/api/queue/list?tag=review&tag=publish&targetRepo=repo-a&destinationSession=worker%40rig-a&rig=rig-a&activeOnly=1&limit=5");
    expect(((await active.json()) as Array<{ qitemId: string }>).map((item) => item.qitemId)).toEqual([olderMatch]);

    const blank = await app.request("/api/queue/list?tag=%20");
    expect(blank.status).toBe(400);
    expect(await blank.json()).toMatchObject({ error: "tag_invalid" });
  });

  it("GET /api/queue/list says in headers when it cut the page, and keeps the bare array, the order and the default limit (#3572)", async () => {
    const ids: string[] = [];
    for (const [i, day] of ["01", "02", "03"].entries()) {
      const { qitemId } = await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: `row ${i}`, nudge: false });
      db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(`2026-01-${day}T00:00:00.000Z`, qitemId);
      ids.unshift(qitemId);
    }
    const read = async (query: string) => {
      const res = await app.request(`/api/queue/list?destinationSession=b@r&activeOnly=1&compact=1${query}`);
      const body = (await res.json()) as unknown;
      return {
        status: res.status,
        ids: Array.isArray(body) ? body.map((row) => (row as { qitemId: string }).qitemId) : body,
        limit: res.headers.get("X-OpenRig-Limit"),
        truncated: res.headers.get("X-OpenRig-Truncated"),
      };
    };

    // More rows match than the limit: the newest come back as before, and the headers say the page was cut.
    expect(await read("&limit=2")).toEqual({ status: 200, ids: ids.slice(0, 2), limit: "2", truncated: "1" });
    // Exactly the limit matches: a full page alone doesn't claim more rows.
    expect(await read("&limit=3")).toEqual({ status: 200, ids, limit: "3", truncated: "0" });
    // The default limit is still 100, and it's the one reported.
    expect(await read("")).toEqual({ status: 200, ids, limit: "100", truncated: "0" });
    // A zero limit still returns no rows, and now says whether any matched.
    expect(await read("&limit=0")).toEqual({ status: 200, ids: [], limit: "0", truncated: "1" });
    // A negative limit doesn't bound the read in SQLite, so nothing is cut and nothing is claimed.
    expect(await read("&limit=-1")).toEqual({ status: 200, ids, limit: null, truncated: null });

    // Without a limit the read still goes one row past the default: 101 matches come back as 100, marked cut.
    for (let i = 0; i < 98; i++) {
      await queueRepo.create({ sourceSession: "a@r", destinationSession: "b@r", body: `more ${i}`, nudge: false });
    }
    const page = await read("");
    expect({ rows: (page.ids as string[]).length, limit: page.limit, truncated: page.truncated }).toEqual({ rows: 100, limit: "100", truncated: "1" });
    expect((page.ids as string[]).includes(ids[2]!)).toBe(false);
  });

  it("GET /api/queue/list?attention=1 marks its cut the same way (#3572)", async () => {
    const ids: string[] = [];
    for (const [i, day] of ["01", "02"].entries()) {
      const { qitemId } = await queueRepo.create({ sourceSession: "a@r", destinationSession: "human-founder@external", body: `ask ${i}`, nudge: false });
      db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(`2026-01-${day}T00:00:00.000Z`, qitemId);
      ids.unshift(qitemId);
    }
    const read = async (limit: number) => {
      const res = await app.request(`/api/queue/list?attention=1&limit=${limit}`);
      return {
        ids: ((await res.json()) as Array<{ qitemId: string }>).map((row) => row.qitemId),
        limit: res.headers.get("X-OpenRig-Limit"),
        truncated: res.headers.get("X-OpenRig-Truncated"),
      };
    };
    expect(await read(1)).toEqual({ ids: ids.slice(0, 1), limit: "1", truncated: "1" });
    expect(await read(2)).toEqual({ ids, limit: "2", truncated: "0" });

    // A row the route's own attention check drops isn't counted as more rows. When it leaves the full read at the limit
    // or fewer, accepted rows may still lie past the read, so the page carries no marker rather than claim either way.
    const [newest, older] = queueRepo.listAttention({ limit: 2 });
    const dropped = { ...older!, qitemId: "qitem-not-stored", destinationSession: "human-@kernel" };
    const spy = vi.spyOn(queueRepo, "listAttention")
      .mockReturnValueOnce([newest!, dropped])
      .mockReturnValueOnce([newest!, dropped]);
    expect(await read(1)).toEqual({ ids: [newest!.qitemId], limit: null, truncated: null });
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 2 }));
    // A read that came back short holds every match, so a row the check drops from it leaves an honest 0.
    expect(await read(2)).toEqual({ ids: [newest!.qitemId], limit: "2", truncated: "0" });
    spy.mockRestore();
  });

  it("issue2728 keeps repeated tags composed with the attention list path", async () => {
    const matching = await queueRepo.create({
      sourceSession: "a@r", destinationSession: "human-founder@external", body: "older human ask",
      tags: ["review"], nudge: false,
    });
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run("2026-01-01T00:00:00.000Z", matching.qitemId);
    await queueRepo.create({
      sourceSession: "a@r", destinationSession: "human-founder@external", body: "newer unrelated human ask",
      tags: ["other"], nudge: false,
    });

    const response = await app.request("/api/queue/list?attention=1&tag=review&limit=1");
    expect(response.status).toBe(200);
    expect(((await response.json()) as Array<{ qitemId: string }>).map((item) => item.qitemId)).toEqual([matching.qitemId]);
  });

  it("GET /api/queue/list follows a handoff to its successor and filters by updatedSince", async () => {
    const post = (path: string, session: string, body: Record<string, unknown>) => app.request(path, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": session }, body: JSON.stringify(body),
    });
    const source = ((await (await post("/api/queue/create", "a@r", { destinationSession: "a@r", body: "source", nudge: false })).json()) as { qitemId: string }).qitemId;
    await post("/api/queue/create", "a@r", { destinationSession: "c@r", body: "unrelated", nudge: false });
    const handoff = await post(`/api/queue/${source}/handoff`, "a@r", { toSession: "c@r", nudge: false });
    expect(handoff.status).toBe(201);
    const successor = ((await handoff.json()) as { created: { qitemId: string } }).created.qitemId;
    const ids = async (query: string) => {
      const res = await app.request(`/api/queue/list?${query}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as Array<{ qitemId: string }>).map((q) => q.qitemId);
    };

    expect(await ids(`handedOffFrom=${source}`)).toEqual([successor]);
    expect(await ids("handedOffFrom=qitem-none")).toEqual([]);

    // Rows store ts_updated as toISOString(); any ISO-8601 time is normalized to that form first.
    expect(await ids(`destinationSession=c@r&updatedSince=${encodeURIComponent("2999-01-01T00:00:00Z")}`)).toEqual([]);
    expect((await ids(`destinationSession=c@r&updatedSince=${encodeURIComponent("2000-01-01T02:00:00+02:00")}`)).length).toBe(2);
    const invalid = await app.request("/api/queue/list?updatedSince=yesterday");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "updated_since_invalid" });

    // The attention path takes the same filters.
    await post("/api/queue/create", "a@r", { destinationSession: "human-founder@external", body: "approve", tier: "human-gate", summary: "approve", evidenceRef: "proof/e.md", nudge: false });
    expect((await ids("attention=1")).length).toBe(1);
    expect(await ids(`attention=1&updatedSince=${encodeURIComponent("2999-01-01T00:00:00Z")}`)).toEqual([]);
    expect(await ids(`attention=1&handedOffFrom=${source}`)).toEqual([]);
  });

  it("GET /api/queue/list applies an inclusive updatedSince with destination and state before the limit", async () => {
    const seed = async (destinationSession: string, state: "pending" | "done", time: string, created: string) => {
      const { qitemId } = await queueRepo.create({ sourceSession: "a@r", destinationSession, body: "time filter", nudge: false });
      db.prepare("UPDATE queue_items SET ts_updated = ?, ts_created = ?, state = ? WHERE qitem_id = ?")
        .run(`2026-12-01T05:00:00.${time}Z`, `2026-12-01T00:00:00.${created}Z`, state, qitemId);
      return qitemId;
    };
    const at = await seed("b@r", "pending", "001", "001");
    const after = await seed("b@r", "pending", "002", "002");
    await seed("b@r", "pending", "000", "003");
    await seed("b@r", "done", "003", "004");
    await seed("c@r", "pending", "004", "005");

    const params = new URLSearchParams({
      destinationSession: "b@r", state: "pending", updatedSince: "2026-12-01T00:00:00.001-05:00",
    });
    const compact = await app.request(`/api/queue/list?${params}&compact=1&limit=1`);
    expect(compact.headers.get("X-OpenRig-Truncated")).toBe("1");
    expect(await compact.json()).toMatchObject([{ qitemId: after, tsUpdated: "2026-12-01T05:00:00.002Z" }]);

    const full = await app.request(`/api/queue/list?${params}&limit=2`);
    expect(full.headers.get("X-OpenRig-Truncated")).toBe("0");
    expect(await full.json()).toMatchObject([
      { qitemId: after, tsUpdated: "2026-12-01T05:00:00.002Z" },
      { qitemId: at, tsUpdated: "2026-12-01T05:00:00.001Z" },
    ]);
  });

  it("GET /api/queue/list?sort=updated picks a bounded window by latest update, so an old item closed last is in it", async () => {
    const post = (path: string, session: string, body: Record<string, unknown>) => app.request(path, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": session }, body: JSON.stringify(body),
    });
    const create = async (body: string) => ((await (await post("/api/queue/create", "a@r", { destinationSession: "b@r", body, nudge: false })).json()) as { qitemId: string }).qitemId;
    const close = (qitemId: string, ts: string) => {
      db.prepare("UPDATE queue_items SET state = 'done', ts_updated = ? WHERE qitem_id = ?").run(ts, qitemId);
    };
    const oldest = await create("started first, finished last");
    db.prepare("UPDATE queue_items SET ts_created = '2026-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(oldest);
    const middle = await create("middle");
    db.prepare("UPDATE queue_items SET ts_created = '2026-01-02T00:00:00.000Z' WHERE qitem_id = ?").run(middle);
    const newest = await create("started last");
    db.prepare("UPDATE queue_items SET ts_created = '2026-01-03T00:00:00.000Z' WHERE qitem_id = ?").run(newest);
    close(middle, "2026-01-04T00:00:00.000Z");
    close(newest, "2026-01-05T00:00:00.000Z");
    close(oldest, "2026-01-06T00:00:00.000Z");
    const ids = async (query: string) => ((await (await app.request(`/api/queue/list?${query}`)).json()) as Array<{ qitemId: string }>).map((q) => q.qitemId);

    expect(await ids("state=done,handed-off&sort=updated&limit=2")).toEqual([oldest, newest]);
    // Without it the window stays newest created, and a sort it doesn't know changes nothing.
    expect(await ids("state=done,handed-off&limit=2")).toEqual([newest, middle]);
    expect(await ids("state=done,handed-off&sort=other&limit=2")).toEqual([newest, middle]);
  });

  it("GET /api/queue/list trims each state name and otherwise keeps today's matching", async () => {
    const post = (path: string, session: string, body: Record<string, unknown>) => app.request(path, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": session }, body: JSON.stringify(body),
    });
    const create = async (body: Record<string, unknown>) =>
      ((await (await post("/api/queue/create", "a@r", { nudge: false, ...body })).json()) as { qitemId: string }).qitemId;
    const pending = await create({ destinationSession: "b@r", body: "pending" });
    const inProgress = await create({ destinationSession: "b@r", body: "in progress" });
    const done = await create({ destinationSession: "b@r", body: "done" });
    expect((await post(`/api/queue/${inProgress}/claim`, "b@r", {})).status).toBe(200);
    expect((await post(`/api/queue/${done}/claim`, "b@r", {})).status).toBe(200);
    expect((await post(`/api/queue/${done}/update`, "b@r", { state: "done", closureReason: "no-follow-on", transitionNote: "done" })).status).toBe(200);
    const gate = await create({
      destinationSession: "human-founder@external", body: "approve me", tier: "human-gate",
      summary: "approve", evidenceRef: "proof/evidence.md",
    });

    const ids = async (query: string) => {
      const res = await app.request(`/api/queue/list?${query}`);
      expect(res.status).toBe(200);
      return ((await res.json()) as Array<{ qitemId: string }>).map((q) => q.qitemId).sort();
    };
    const plain = (rest: string) => ids(`destinationSession=b@r${rest}`);
    const attention = (rest: string) => ids(`attention=1&destinationSession=human-founder@external${rest}`);
    const state = (value: string) => `&state=${encodeURIComponent(value)}`;

    // The fix: a space around a name no longer drops it.
    expect(await plain(state("pending, in-progress"))).toEqual([pending, inProgress].sort());
    expect(await plain(state(" pending , in-progress "))).toEqual([pending, inProgress].sort());
    expect(await attention(state(" pending"))).toEqual([gate]);
    expect(await plain(`&activeOnly=1${state(" done")}`)).toEqual([done]);

    // Unchanged: an unknown name matches nothing, alone or beside a known one.
    expect(await plain(state("pending,in-progress"))).toEqual([pending, inProgress].sort());
    expect(await plain(state("pending,inprogress"))).toEqual([pending]);
    expect(await plain(state("in_progress"))).toEqual([]);
    expect(await attention(state("pending,inprogress"))).toEqual([gate]);
    expect(await attention(state("in_progress"))).toEqual([]);

    // Unchanged: only commas or spaces is an explicit filter that matches nothing, with or without activeOnly.
    for (const value of [",", " ", " , "]) {
      expect(await plain(state(value))).toEqual([]);
      expect(await plain(`&activeOnly=1${state(value)}`)).toEqual([]);
      expect(await attention(state(value))).toEqual([]);
    }

    // Unchanged: an absent or empty state keeps each path's default.
    for (const rest of ["", "&state="]) {
      expect(await plain(rest)).toEqual([pending, inProgress, done].sort());
      expect(await plain(`&activeOnly=1${rest}`)).toEqual([pending, inProgress].sort());
      expect(await attention(rest)).toEqual([gate]);
    }
  });

  // OPR.0.3.2.20 — `?attention=1` filter for the For You priority
  // windowing slice. Returns OPEN attention-class qitems (the durable
  // source of truth) so the UI Action-required + Approval lenses don't
  // depend on the lossy ephemeral event FIFO. HG-4 verified against
  // the mission-control read layer's canonical attention semantics:
  //   - approval class: tier === "human-gate"
  //   - action-required class: destinationSession is human-*@kernel|host
  //   - open state: pending | in-progress | blocked
  describe("OPR.0.3.2.20 GET /api/queue/list?attention=1 — open attention-class items", () => {
    it("tier-only agent rows do not create a human approval obligation", async () => {
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "b@r",
          body: "approve please",
          tier: "human-gate",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
        }),
      });
      const res = await app.request("/api/queue/list?attention=1");
      expect(res.status).toBe(200);
      const data = (await res.json()) as Array<{ tier: string | null; body: string }>;
      expect(data).toHaveLength(0);
    });

    it("HG-4 positive (action-required class): destination=human-foo@kernel open qitem is returned", async () => {
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "human-bob@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "needs human",
        }),
      });
      const res = await app.request("/api/queue/list?attention=1");
      const data = (await res.json()) as Array<{ destinationSession: string }>;
      expect(data).toHaveLength(1);
      expect(data[0]!.destinationSession).toBe("human-bob@kernel");
    });

    it("HG-4 positive: destination=human@host (bare human prefix) open qitem is returned", async () => {
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "human@host",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "needs human attention",
        }),
      });
      const res = await app.request("/api/queue/list?attention=1");
      const data = (await res.json()) as unknown[];
      expect(data).toHaveLength(1);
    });

    it("HG-4 negative: routine pending qitem (non-attention tier + non-human destination) is NOT returned", async () => {
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "b@r",
          body: "routine work",
        }),
      });
      const res = await app.request("/api/queue/list?attention=1");
      const data = (await res.json()) as unknown[];
      expect(data).toHaveLength(0);
    });

    it("HG-4 negative: closed attention qitem (state=done) is NOT returned", async () => {
      const create = await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "human-x@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "done already",
        }),
      });
      const item = (await create.json()) as { qitemId: string };
      await app.request(`/api/queue/${item.qitemId}/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "human-x@kernel" },
        body: JSON.stringify({
          actorSession: "human-x@kernel",
          state: "done",
          closureReason: "no-follow-on",
        }),
      });
      const res = await app.request("/api/queue/list?attention=1");
      const data = (await res.json()) as unknown[];
      expect(data).toHaveLength(0);
    });

    it("HG-5/HG-7 sane bound: ?attention=1&limit=N caps the result", async () => {
      // Seed 5 attention-class qitems
      for (let i = 0; i < 5; i++) {
        await app.request("/api/queue/create", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
          body: JSON.stringify({
            sourceSession: "a@r",
            destinationSession: `human-${i}@kernel`,
            body: `attn ${i}`,
          }),
        });
      }
      const res = await app.request("/api/queue/list?attention=1&limit=3");
      const data = (await res.json()) as unknown[];
      expect(data.length).toBeLessThanOrEqual(3);
    });

    it("HG-2 (the headline): attention-class items survive >100 unrelated routine qitems being created (queue is durable source)", async () => {
      // Seed ONE attention-class item first
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "human-founder@external",
          body: "approve me",
          tier: "human-gate",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
        }),
      });
      // Then create >100 routine qitems (no attention markers); these
      // would saturate any FIFO window in the UI but the queue is the
      // durable source — the attention filter must still surface the
      // human-gate item.
      for (let i = 0; i < 110; i++) {
        await app.request("/api/queue/create", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-OpenRig-Session": `routine-${i}@r` },
          body: JSON.stringify({
            sourceSession: `routine-${i}@r`,
            destinationSession: `other-${i}@r`,
            body: `noise ${i}`,
          }),
        });
      }
      const res = await app.request("/api/queue/list?attention=1");
      const data = (await res.json()) as Array<{ tier: string | null }>;
      // Attention item still present despite 110 routine qitems written
      // after it.
      expect(data.length).toBeGreaterThanOrEqual(1);
      expect(data.some((q) => q.tier === "human-gate")).toBe(true);
    });

    // Guard re-verify-2 (qitem-20260518192210) BLOCKER-1: the prior
    // forward-fix dropped destinationSession/sourceSession/targetRepo
    // composition. The fix routes those params through listAttention
    // into the SQL WHERE so scoped attention queries return only the
    // matching attention items.

    it("BLOCKER re-verify-2: attention=1 + destinationSession=X returns only X-scoped attention items", async () => {
      // Seed 2 attention items at different destinations.
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "advisor@r1" },
        body: JSON.stringify({
          sourceSession: "advisor@r1",
          destinationSession: "human-alice@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "for alice",
        }),
      });
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "advisor@r2" },
        body: JSON.stringify({
          sourceSession: "advisor@r2",
          destinationSession: "human-bob@kernel",
          body: "for bob",
          tier: "human-gate",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
        }),
      });
      // Also create a non-attention routine qitem destined to alice;
      // it must not appear.
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "advisor@r1" },
        body: JSON.stringify({
          sourceSession: "advisor@r1",
          destinationSession: "human-alice@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          state: "pending",
          body: "another for alice",
        }),
      });

      const res = await app.request("/api/queue/list?attention=1&destinationSession=human-alice@kernel");
      const data = (await res.json()) as Array<{ destinationSession: string; body: string }>;
      expect(data.length).toBeGreaterThanOrEqual(1);
      for (const item of data) {
        expect(item.destinationSession).toBe("human-alice@kernel");
      }
      // None of them should be for bob.
      expect(data.some((q) => q.destinationSession === "human-bob@kernel")).toBe(false);
    });

    it("BLOCKER re-verify-2: attention=1 + sourceSession=X returns only X-sourced attention items", async () => {
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "advisor-a@r" },
        body: JSON.stringify({
          sourceSession: "advisor-a@r",
          destinationSession: "human-x@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "from advisor-a",
        }),
      });
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "advisor-b@r" },
        body: JSON.stringify({
          sourceSession: "advisor-b@r",
          destinationSession: "human-y@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "from advisor-b",
        }),
      });
      const res = await app.request("/api/queue/list?attention=1&sourceSession=advisor-a@r");
      const data = (await res.json()) as Array<{ sourceSession: string }>;
      expect(data.length).toBeGreaterThanOrEqual(1);
      for (const item of data) {
        expect(item.sourceSession).toBe("advisor-a@r");
      }
    });

    it("BLOCKER re-verify-2: attention=1 unscoped still returns the global attention set (composition is OPT-IN, not required)", async () => {
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "human-x@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "global x",
        }),
      });
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "b@r" },
        body: JSON.stringify({
          sourceSession: "b@r",
          destinationSession: "human-y@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "global y",
        }),
      });
      const res = await app.request("/api/queue/list?attention=1");
      const data = (await res.json()) as unknown[];
      expect(data.length).toBeGreaterThanOrEqual(2);
    });

    // Guard re-verify BLOCKER 1 (qitem-20260518190827): the prior
    // fetch-then-filter approach (ATTENTION_FETCH_BOUND=1000 then
    // JS filter) would have hidden an attention item behind 1001+
    // newer routine open qitems. The fix pushes the attention
    // predicate INTO SQL so the LIMIT applies AFTER attention
    // filtering. This test scales the routine churn well past the
    // old ATTENTION_FETCH_BOUND to prove window-independence by
    // construction.
    // Guard re-verify-3 (qitem-20260518193005) BLOCKER 1: SQL LIKE
    // was a superset of the regex. Malformed rows like
    // `destination_session='human-@kernel'` (empty name segment)
    // match LIKE `human-%@kernel` but FAIL the strict regex. >LIMIT
    // such rows could fill the SQL window pre-JS-filter and hide
    // valid attention items behind them.
    //
    // Fix: SQLite function `is_human_seat_session` evaluates the
    // exact regex in SQL — malformed rows are rejected BEFORE LIMIT.
    it("BLOCKER re-verify-3: malformed superset rows ('human-@kernel') do NOT evict valid attention items", async () => {
      // Seed 1 valid attention item.
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "advisor@r" },
        body: JSON.stringify({
          sourceSession: "advisor@r",
          destinationSession: "human-alice@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "valid attention",
        }),
      });
      // Seed 1100 malformed rows that match LIKE 'human-%@kernel' or
      // similar but FAIL the strict regex (empty name segment;
      // forbidden chars). Mix forms to ensure no single LIKE branch
      // is the leak.
      for (let i = 0; i < 1100; i++) {
        const variant = i % 4;
        const dest = variant === 0
          ? "human-@kernel"          // empty segment between hyphen and @
          : variant === 1
            ? "human- @kernel"       // space (forbidden char) — would match LIKE 'human-%@kernel'
            : variant === 2
              ? "human-x:@kernel"    // colon (forbidden char)
              : "human-x/@kernel";   // slash (forbidden char)
        await app.request("/api/queue/create", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-OpenRig-Session": `garbage-${i}@r` },
          body: JSON.stringify({
            sourceSession: `garbage-${i}@r`,
            destinationSession: dest,
            body: `malformed ${i}`,
          }),
        });
      }
      const res = await app.request("/api/queue/list?attention=1&limit=100");
      const data = (await res.json()) as Array<{ destinationSession: string; body: string }>;
      // Valid item must surface — it is the ONLY row matching the
      // strict regex. Malformed rows must NOT appear.
      const valid = data.find((q) => q.destinationSession === "human-alice@kernel");
      expect(valid).toBeDefined();
      expect(valid!.body).toBe("valid attention");
      // No malformed rows in the result set.
      for (const q of data) {
        expect(q.destinationSession).not.toBe("human-@kernel");
        expect(q.destinationSession).not.toContain(" ");
        expect(q.destinationSession).not.toContain(":");
        expect(q.destinationSession).not.toContain("/");
      }
    });

    // Guard re-verify-3 (qitem-20260518193005) BLOCKER 2: targetRepo
    // composition was implemented in the previous forward-fix but
    // never pinned by a test. This discriminator proves
    // attention=1&targetRepo=X scopes the result + composes with the
    // attention predicate at the SQL stage (LIMIT applies AFTER).
    it("BLOCKER re-verify-3: attention=1 + targetRepo=X scopes attention to repo X", async () => {
      // Seed attention items in different repos.
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "human-bob@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "for repo-a",
          targetRepo: "repo-a",
        }),
      });
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "human-carol@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "for repo-b",
          targetRepo: "repo-b",
        }),
      });
      const res = await app.request("/api/queue/list?attention=1&targetRepo=repo-a");
      const data = (await res.json()) as Array<{ targetRepo: string | null; body: string }>;
      expect(data.length).toBeGreaterThanOrEqual(1);
      for (const item of data) {
        expect(item.targetRepo).toBe("repo-a");
      }
    });

    it("BLOCKER re-verify-3: targetRepo composition preserves the >1100-routine-open durability guarantee", async () => {
      // Seed 1 attention item with targetRepo=repo-X.
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "a@r" },
        body: JSON.stringify({
          sourceSession: "a@r",
          destinationSession: "human-z@kernel",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
          body: "repo-X attention",
          targetRepo: "repo-X",
        }),
      });
      // 1100 newer routine open qitems in OTHER repos that would
      // otherwise dominate the window if the targetRepo predicate
      // were applied post-LIMIT.
      for (let i = 0; i < 1100; i++) {
        await app.request("/api/queue/create", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-OpenRig-Session": `routine-${i}@r` },
          body: JSON.stringify({
            sourceSession: `routine-${i}@r`,
            destinationSession: `other-${i}@r`,
            body: `noise ${i}`,
            targetRepo: "repo-other",
          }),
        });
      }
      const res = await app.request("/api/queue/list?attention=1&targetRepo=repo-X");
      const data = (await res.json()) as Array<{ targetRepo: string | null; body: string }>;
      expect(data.length).toBe(1);
      expect(data[0]!.targetRepo).toBe("repo-X");
      expect(data[0]!.body).toBe("repo-X attention");
    });

    it("BLOCKER-1: attention item surfaces even when >1100 newer routine OPEN qitems exist (SQL predicate pushdown)", async () => {
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "old@r" },
        body: JSON.stringify({
          sourceSession: "old@r",
          destinationSession: "human-founder@external",
          body: "approve me — oldest",
          tier: "human-gate",
          summary: "test summary (FR-4 human-routed fixture)",
          evidenceRef: "proof/test-evidence.md",
        }),
      });
      // 1100 routine OPEN qitems land AFTER the attention item. They
      // each get a newer ts_created than the attention item; a
      // fetch-then-filter with LIMIT 1000 would never return the
      // attention item.
      for (let i = 0; i < 1100; i++) {
        await app.request("/api/queue/create", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-OpenRig-Session": `routine-${i}@r` },
          body: JSON.stringify({
            sourceSession: `routine-${i}@r`,
            destinationSession: `other-${i}@r`,
            body: `noise ${i}`,
          }),
        });
      }
      const res = await app.request("/api/queue/list?attention=1");
      const data = (await res.json()) as Array<{ tier: string | null; body: string }>;
      expect(data.length).toBeGreaterThanOrEqual(1);
      const found = data.find((q) => q.tier === "human-gate");
      expect(found).toBeDefined();
      expect(found!.body).toContain("oldest");
    });
  });

  // ---- PL-004 Phase A revision (R1) route tests ----

  describe("R1 cross-rig validation rejection", () => {
    let strictDb: Database.Database;
    let strictBus: EventBus;
    let strictRepo: QueueRepository;
    let strictApp: Hono;

    beforeEach(() => {
      strictDb = createDb();
      migrate(strictDb, [
        coreSchema,
        eventsSchema,
        streamItemsSchema, // 067's stream_items ALTER needs its base table present
        queueItemsSchema,
        queueTransitionsSchema,
        inboxEntriesSchema,
        outboxEntriesSchema,
        i3IdentityProvenanceSchema, // P21 §4 era-stamp column (last: needs all 4 tables)
      ]);
      strictBus = new EventBus(strictDb);
      strictRepo = new QueueRepository(strictDb, strictBus, {
        // Topology-backed validator stub: only `@known-rig` is recognized.
        validateRig: (s) => /^[^@]+@known-rig$/.test(s),
      });
      const strictInbox = new InboxHandler(strictDb, strictBus, strictRepo);
      const strictOutbox = new OutboxHandler(strictDb);
      strictRepo.attachOutbox(strictOutbox); // W1 MF2
      strictApp = buildApp({
        eventBus: strictBus,
        queueRepo: strictRepo,
        inboxHandler: strictInbox,
        outboxHandler: strictOutbox,
      });
    });

    afterEach(() => strictDb.close());

    it("POST /api/queue/create rejects unknown rig with 400 + structured error", async () => {
      const res = await strictApp.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@known-rig" },
        body: JSON.stringify({
          sourceSession: "alice@known-rig",
          destinationSession: "bob@phantom-rig",
          body: "x",
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("unknown_destination_rig");
      expect(body.message).toMatch(/phantom-rig/);
    });

    it("POST /api/queue/create accepts known rig with 201", async () => {
      const res = await strictApp.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@known-rig" },
        body: JSON.stringify({
          sourceSession: "alice@known-rig",
          destinationSession: "bob@known-rig",
          body: "ok",
        }),
      });
      expect(res.status).toBe(201);
    });

    it("POST /api/queue/:id/handoff rejects unknown destination rig", async () => {
      const created = await strictApp.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@known-rig" },
        body: JSON.stringify({
          sourceSession: "alice@known-rig",
          destinationSession: "bob@known-rig",
          body: "x",
        }),
      });
      const item = (await created.json()) as { qitemId: string };
      const res = await strictApp.request(`/api/queue/${item.qitemId}/handoff`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@known-rig" }, // P21 I3: handoff actor from the transport header
        body: JSON.stringify({
          fromSession: "bob@known-rig",
          toSession: "carol@phantom-rig",
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("unknown_destination_rig");
    });

    it("POST /api/queue/:id/handoff-and-complete rejects unknown destination rig", async () => {
      const created = await strictApp.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@known-rig" },
        body: JSON.stringify({
          sourceSession: "alice@known-rig",
          destinationSession: "bob@known-rig",
          body: "x",
        }),
      });
      const item = (await created.json()) as { qitemId: string };
      const res = await strictApp.request(`/api/queue/${item.qitemId}/handoff-and-complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@known-rig" }, // P21 I3: handoff actor from the transport header
        body: JSON.stringify({
          fromSession: "bob@known-rig",
          toSession: "carol@phantom-rig",
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("unknown_destination_rig");
    });
  });

  describe("R1 handoff-and-complete route", () => {
    it.each([
      { variant: "explicit body", body: "carol's piece", resolution: "Accepted" },
      { variant: "inherited body", body: undefined, resolution: "Accepted" },
      { variant: "inherited body without resolution", body: undefined, resolution: undefined },
    ])("closes the source and creates a successor with $variant", async ({ body, resolution }) => {
      const created = await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
        body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "bob@r", body: "x" }),
      });
      const item = (await created.json()) as { qitemId: string };
      const res = await app.request(`/api/queue/${item.qitemId}/handoff-and-complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@r" }, // P21 I3: handoff actor from the transport header
        body: JSON.stringify({
          fromSession: "bob@r",
          toSession: "carol@r",
          body,
          resolution,
          transitionNote: "Audit only",
        }),
      });
      expect(res.status).toBe(201);
      const result = (await res.json()) as {
        closed: { state: string; closureReason: string; handedOffTo: string };
        created: { state: string; handedOffFrom: string; destinationSession: string; body: string };
      };
      expect(result.closed.state).toBe("done");
      expect(result.closed.closureReason).toBe("handed_off_to");
      expect(result.closed.handedOffTo).toBe("carol@r");
      expect(result.created.state).toBe("pending");
      expect(result.created.handedOffFrom).toBe(item.qitemId);
      expect(result.created).toMatchObject({ body: body ?? "x", resolution: null });
      expect(result.closed).toMatchObject({ resolution: resolution ?? null });
      expect(queueRepo.getById(item.qitemId)?.resolution).toBe(resolution ?? null);
      expect(queueRepo.listTransitions(item.qitemId).at(-1)?.transitionNote).toBe("Audit only");
    });

    it("POST /api/queue/:id/handoff-and-complete returns 400 on missing toSession (fromSession is header-derived; missing-sender is the 401 path)", async () => {
      const res = await app.request("/api/queue/some-id/handoff-and-complete", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@r" },
        body: JSON.stringify({ fromSession: "bob@r" }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/toSession/);
    });
  });

  describe("R1 whoami route", () => {
    it("GET /api/queue/whoami returns counts + recent for the session", async () => {
      // Seed: 2 pending + 1 in-progress for bob; 1 unrelated for carol.
      const a = await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
        body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "bob@r", body: "1" }),
      });
      const itemA = (await a.json()) as { qitemId: string };
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
        body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "bob@r", body: "2" }),
      });
      await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
        body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "carol@r", body: "3" }),
      });
      await app.request(`/api/queue/${itemA.qitemId}/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@r" }, // P21 I3: claimant from the transport header
        body: JSON.stringify({ destinationSession: "bob@r" }),
      });

      const res = await app.request("/api/queue/whoami?session=bob@r");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        session: string;
        asDestination: { pending: number; inProgress: number; recent: unknown[] };
        asSource: { total: number };
      };
      expect(body.session).toBe("bob@r");
      expect(body.asDestination.pending).toBe(1);
      expect(body.asDestination.inProgress).toBe(1);
      expect(body.asDestination.recent).toHaveLength(2);
      expect(body.asSource.total).toBe(0);
    });

    it("resolves project-tagged current work against that catalog project's missions root", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-whoami-project-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
      for (const project of ["alpha", "beta"]) {
        const root = path.join(temporaryWorkspace, project);
        const slice = path.join(root, "work-items", "release", "slices", "01-work");
        fs.mkdirSync(slice, { recursive: true });
        fs.writeFileSync(path.join(root, "project.yaml"), `id: ${project}\nmissions:\n  root: work-items\n`);
        fs.writeFileSync(path.join(root, "SPEC.md"), `---\nid: ${project}\n---\n# ${project}\n`);
        fs.writeFileSync(path.join(root, "work-items", "release", "SPEC.md"), "---\nid: release\n---\n# Release\n");
        fs.writeFileSync(path.join(slice, "SPEC.md"), "---\nid: 01-work\n---\n# Work\n");
      }
      app = buildApp({
        eventBus: bus,
        queueRepo,
        inboxHandler: inbox,
        outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root"
          ? temporaryWorkspace
          : key === "workspace.catalog_path"
            ? path.join(temporaryWorkspace!, "workspace.yaml")
            // The legacy implementation used this root for every project, so
            // point it at beta to prove alpha is not silently misread as beta.
            : path.join(temporaryWorkspace!, "beta", "work-items") }) },
      });
      const created = await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
        body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "bob@r", body: "alpha work",
          tags: ["project:alpha", "mission:release", "slice:01-work"], nudge: false }),
      });
      expect(created.status).toBe(201);
      const { qitemId } = await created.json() as { qitemId: string };
      const claimed = await app.request(`/api/queue/${qitemId}/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@r" },
        body: JSON.stringify({ destinationSession: "bob@r" }),
      });
      expect(claimed.status).toBe(200);

      const response = await app.request("/api/queue/whoami?session=bob@r");
      expect(response.status).toBe(200);
      const body = await response.json() as { currentWork: { workNodePath: string } | null; currentWorkBasis: string; workRoots: string[] };
      expect(body.currentWork?.workNodePath).toBe(path.join(temporaryWorkspace, "alpha", "work-items", "release", "slices", "01-work"));
      expect(body.currentWorkBasis).toContain("one typed in-progress work node");
      // The refocus hook passes these to the trace, so work in a catalogued project traces to its own root (#2693).
      expect(body.workRoots).toEqual([path.join(temporaryWorkspace, "alpha"), path.join(temporaryWorkspace, "beta")]);

      const withCandidates = await app.request("/api/queue/whoami?session=bob@r&candidates=1");
      const candidateBody = await withCandidates.json() as { workCandidates: { candidates: Array<{ workNodePath: string | null }> } };
      expect(candidateBody.workCandidates.candidates).toEqual([
        expect.objectContaining({ workNodePath: path.join(temporaryWorkspace, "alpha", "work-items", "release", "slices", "01-work") }),
      ]);
      expect((candidateBody.workCandidates as { missionsRoot: string }).missionsRoot)
        .toBe(path.join(temporaryWorkspace, "beta", "work-items"));
      expect((candidateBody.workCandidates as { missionsOnHost: string[] }).missionsOnHost).toEqual(["release"]);
    });

    // A first run: the team's rows named the mission but not the project, so Studio's Work never counted them and the
    // slice stayed Planned after v1 was built. A row the mission already places gets its project written with it.
    it("a row naming its mission but not its project gets the project the mission is in, when exactly one project holds it", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-project-from-mission-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
      const mission = (project: string, dir: string, id: string) => {
        const root = path.join(temporaryWorkspace!, project, "work-items", dir);
        fs.mkdirSync(path.join(root, "slices", "01-site"), { recursive: true });
        fs.writeFileSync(path.join(root, "SPEC.md"), `---\nid: ${id}\n---\n# ${dir}\n`);
      };
      for (const project of ["alpha", "beta"]) {
        fs.mkdirSync(path.join(temporaryWorkspace, project), { recursive: true });
        fs.writeFileSync(path.join(temporaryWorkspace, project, "project.yaml"), `id: ${project}\nmissions:\n  root: work-items\n`);
        fs.writeFileSync(path.join(temporaryWorkspace, project, "SPEC.md"), `---\nid: ${project}\n---\n# ${project}\n`);
      }
      mission("alpha", "pottery-website", "OPR.99.0.1");
      mission("alpha", "shared", "OPR.99.0.2");
      mission("beta", "shared", "OPR.98.0.2");
      app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root" ? temporaryWorkspace
          : key === "workspace.catalog_path" ? path.join(temporaryWorkspace!, "workspace.yaml") : null }) } });
      const create = async (tags: string[]) => {
        const res = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@starter" },
          body: JSON.stringify({ sourceSession: "lead@starter", destinationSession: "build@starter", body: "build v1", tags, nudge: false }) });
        expect(res.status).toBe(201);
        return await res.json() as { qitemId: string; advisories?: Array<{ code: string; message: string }> };
      };
      const tagsOf = (id: string) => queueRepo.getById(id)!.tags;

      // By folder or by the mission's recorded id: the one project that holds it.
      const byFolder = await create(["mission:pottery-website", "slice:01-site"]);
      expect(tagsOf(byFolder.qitemId)).toEqual(["mission:pottery-website", "slice:01-site", "project:alpha"]);
      expect(byFolder.advisories).toEqual(expect.arrayContaining([{ code: "project_from_mission",
        message: "queue create: added project:alpha, the one project whose missions hold mission:pottery-website, so Studio's Work counts this row." }]));
      expect(tagsOf((await create(["mission:OPR.99.0.1"])).qitemId)).toEqual(["mission:OPR.99.0.1", "project:alpha"]);

      // Never a guess: a mission in two projects, in none, two missions, or a project already named, and the tags stay as given.
      for (const tags of [["mission:shared"], ["mission:nowhere"], ["mission:pottery-website", "mission:shared"], ["project:beta", "mission:pottery-website"], ["slice:01-site"]]) {
        const r = await create(tags);
        expect(tagsOf(r.qitemId)).toEqual(tags);
        expect((r.advisories ?? []).some((a) => a.code === "project_from_mission")).toBe(false);
      }

      // A handoff with no tags keeps the source's, and gains the project from its mission too.
      const src = await create(["slice:01-site"]);
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(["mission:pottery-website", "slice:01-site", "gate:build"]), src.qitemId);
      await app.request(`/api/queue/${src.qitemId}/claim`, { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build@starter" },
        body: JSON.stringify({ destinationSession: "build@starter" }) });
      const handed = await app.request(`/api/queue/${src.qitemId}/handoff`, { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build@starter" },
        body: JSON.stringify({ toSession: "review@starter", summary: "review v1", nudge: false }) });
      expect(handed.status).toBe(201);
      const h = await handed.json() as { created: { qitemId: string }; advisories?: Array<{ code: string }> };
      expect(tagsOf(h.created.qitemId)).toEqual(["mission:pottery-website", "slice:01-site", "gate:build", "project:alpha"]);
      expect((h.advisories ?? []).map((a) => a.code)).toContain("project_from_mission");

      // --gate alone (keepTags): the daemon keeps the source row's own tags with only its gate replaced, from the row it holds, so
      // the successor never depends on the caller reading the source first. Both hand-on verbs.
      for (const verb of ["handoff", "handoff-and-complete"]) {
        const from = await create(["slice:01-site"]);
        db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(["mission:pottery-website", "slice:01-site", "gate:build"]), from.qitemId);
        await app.request(`/api/queue/${from.qitemId}/claim`, { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build@starter" },
          body: JSON.stringify({ destinationSession: "build@starter" }) });
        const kept = await app.request(`/api/queue/${from.qitemId}/${verb}`, { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build@starter" },
          body: JSON.stringify({ toSession: "review@starter", summary: "review v1", nudge: false, tags: ["gate:review"], keepTags: true,
            ...(verb === "handoff-and-complete" ? { resolution: "built v1" } : {}) }) });
        expect(kept.status, verb).toBe(201);
        const k = await kept.json() as { created: { qitemId: string } };
        expect(tagsOf(k.created.qitemId), verb).toEqual(["gate:review", "mission:pottery-website", "slice:01-site", "project:alpha"]);
      }
    });

    // A FIFO where the inference reads (a project's root SPEC.md, or its project.yaml) never holds the write. A root source that
    // can't be read leaves that project's missions folder known, so the one project holding the mission is still found; a
    // project.yaml that can't be read leaves it unknown, so nothing is added. project-read-nonblocking.test.ts bounds the reads.
    it.skipIf(process.platform === "win32")("a mission-tagged write completes when a project's root SPEC.md or project.yaml is a FIFO, and adds a project only when it's certain", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-project-from-mission-fifo-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
      for (const project of ["alpha", "beta"]) {
        fs.mkdirSync(path.join(temporaryWorkspace, project, "missions"), { recursive: true });
        fs.writeFileSync(path.join(temporaryWorkspace, project, "project.yaml"), `id: ${project}\n`);
      }
      fs.mkdirSync(path.join(temporaryWorkspace, "beta", "missions", "pottery-website"));
      fs.writeFileSync(path.join(temporaryWorkspace, "beta", "missions", "pottery-website", "SPEC.md"), "---\nid: pottery\n---\n");
      fs.writeFileSync(path.join(temporaryWorkspace, "beta", "SPEC.md"), "---\nid: beta\n---\n");
      execFileSync("mkfifo", [path.join(temporaryWorkspace, "alpha", "SPEC.md")]);
      app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root" ? temporaryWorkspace
          : key === "workspace.catalog_path" ? path.join(temporaryWorkspace!, "workspace.yaml") : null }) } });
      const create = async () => {
        const res = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@starter" },
          body: JSON.stringify({ sourceSession: "lead@starter", destinationSession: "build@starter", body: "build v1", tags: ["mission:pottery-website"], nudge: false }) });
        expect(res.status).toBe(201);
        return queueRepo.getById((await res.json() as { qitemId: string }).qitemId)!.tags;
      };
      expect(await create()).toEqual(["mission:pottery-website", "project:beta"]);
      fs.rmSync(path.join(temporaryWorkspace, "alpha", "project.yaml"));
      execFileSync("mkfifo", [path.join(temporaryWorkspace, "alpha", "project.yaml")]);
      expect(await create()).toEqual(["mission:pottery-website"]);
    });

    // In a walk, a second catalog project with no work source (its project.yaml read with an error) held the same mission folder, and
    // the row was still given the first project: the errored one was skipped, not counted.
    it("a mission also held by a project that reads with an error is ambiguous: no project is added", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-project-from-mission-err-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n  - id: gamma\n    root: gamma\n");
      for (const project of ["alpha", "gamma"]) {
        fs.mkdirSync(path.join(temporaryWorkspace, project, "missions", "pottery-website", "slices", "01-site"), { recursive: true });
        fs.writeFileSync(path.join(temporaryWorkspace, project, "project.yaml"), `id: ${project}\n`);
        fs.writeFileSync(path.join(temporaryWorkspace, project, "missions", "pottery-website", "SPEC.md"), "# Pottery website\n");
      }
      fs.writeFileSync(path.join(temporaryWorkspace, "alpha", "SPEC.md"), "---\nid: alpha\n---\n# alpha\n");   // gamma has none: it reads with an error
      app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root" ? temporaryWorkspace
          : key === "workspace.catalog_path" ? path.join(temporaryWorkspace!, "workspace.yaml") : null }) } });
      const res = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@starter" },
        body: JSON.stringify({ sourceSession: "lead@starter", destinationSession: "build@starter", body: "build v1", tags: ["mission:pottery-website"], nudge: false }) });
      expect(res.status).toBe(201);
      const r = await res.json() as { qitemId: string; advisories?: Array<{ code: string }> };
      expect(queueRepo.getById(r.qitemId)!.tags).toEqual(["mission:pottery-website"]);
      expect((r.advisories ?? []).some((a) => a.code === "project_from_mission")).toBe(false);
    });

    // A project.yaml that can't be read (or names another id) leaves only the default missions folder, which can't show a mission
    // kept under a custom root: that project may hold it, so nothing is added, never the one project found elsewhere. And a same-id
    // retry of a row created unfiled returns it unchanged: no advisory says a project was added.
    it("a project whose missions root can't be read stops the inference; a retry that changed nothing says nothing was added", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-project-from-mission-unknown-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
      for (const [project, folder] of [["alpha", "missions"], ["beta", "work-items"]] as const) {
        fs.mkdirSync(path.join(temporaryWorkspace, project, folder, "pottery-website", "slices", "01-site"), { recursive: true });
        fs.writeFileSync(path.join(temporaryWorkspace, project, folder, "pottery-website", "SPEC.md"), "# Pottery website\n");
        fs.writeFileSync(path.join(temporaryWorkspace, project, "SPEC.md"), `---\nid: ${project}\n---\n# ${project}\n`);
      }
      fs.writeFileSync(path.join(temporaryWorkspace, "alpha", "project.yaml"), "id: alpha\n");
      fs.writeFileSync(path.join(temporaryWorkspace, "beta", "project.yaml"), "id: beta\nmissions: [unclosed\n");   // unreadable: its work-items root is unknown
      app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root" ? temporaryWorkspace
          : key === "workspace.catalog_path" ? path.join(temporaryWorkspace!, "workspace.yaml") : null }) } });
      const create = async (tags: string[], qitemId?: string) => {
        const res = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@starter" },
          body: JSON.stringify({ sourceSession: "lead@starter", destinationSession: "build@starter", body: "build v1", tags, nudge: false, ...(qitemId ? { qitemId } : {}) }) });
        expect([200, 201]).toContain(res.status);
        return await res.json() as { qitemId: string; advisories?: Array<{ code: string }> };
      };
      const r = await create(["mission:pottery-website"]);
      expect(queueRepo.getById(r.qitemId)!.tags).toEqual(["mission:pottery-website"]);
      expect((r.advisories ?? []).some((a) => a.code === "project_from_mission")).toBe(false);

      // beta repaired: the mission is now in two projects, still nothing added. Then beta's folder gone: alpha alone holds it, but a
      // retry with the first row's id returns that row unfiled and says so by saying nothing.
      fs.writeFileSync(path.join(temporaryWorkspace, "beta", "project.yaml"), "id: beta\nmissions:\n  root: work-items\n");
      expect(queueRepo.getById((await create(["mission:pottery-website"])).qitemId)!.tags).toEqual(["mission:pottery-website"]);
      fs.rmSync(path.join(temporaryWorkspace, "beta", "work-items"), { recursive: true });
      const again = await create(["mission:pottery-website"], r.qitemId);
      expect(again.qitemId).toBe(r.qitemId);
      expect(queueRepo.getById(r.qitemId)!.tags).toEqual(["mission:pottery-website"]);
      expect((again.advisories ?? []).some((a) => a.code === "project_from_mission")).toBe(false);
      expect(queueRepo.getById((await create(["mission:pottery-website"])).qitemId)!.tags).toEqual(["mission:pottery-website", "project:alpha"]);
    });

    // The uncatalogued fallback is for a workspace with no catalog at all. A catalog that's there but can't be read as a file (a
    // link to nothing) isn't that: nothing is added, never the workspace's own project. A link to a real catalog file is that catalog.
    it.skipIf(process.platform === "win32")("a catalog that's a link to nothing adds no project; an absent one keeps the uncatalogued fallback", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-project-from-mission-dangling-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "project.yaml"), "id: solo\n");
      fs.mkdirSync(path.join(temporaryWorkspace, "missions", "pottery-website", "slices", "01-site"), { recursive: true });
      fs.writeFileSync(path.join(temporaryWorkspace, "missions", "pottery-website", "SPEC.md"), "# Pottery website\n");
      const catalog = path.join(temporaryWorkspace, "workspace.yaml");
      app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root" ? temporaryWorkspace : key === "workspace.catalog_path" ? catalog : null }) } });
      const create = async () => {
        const res = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@starter" },
          body: JSON.stringify({ sourceSession: "lead@starter", destinationSession: "build@starter", body: "build v1", tags: ["mission:pottery-website"], nudge: false }) });
        expect([200, 201]).toContain(res.status);
        return queueRepo.getById(((await res.json()) as { qitemId: string }).qitemId)!.tags;
      };
      // No catalog: the workspace is its one project.
      expect(await create()).toEqual(["mission:pottery-website", "project:solo"]);
      // A catalog that links to nothing: nothing added.
      fs.symlinkSync(path.join(temporaryWorkspace, "gone.yaml"), catalog);
      expect(await create()).toEqual(["mission:pottery-website"]);
      // The link now reaches a catalog that lists the project holding the mission: that catalog places it.
      fs.mkdirSync(path.join(temporaryWorkspace, "alpha", "missions", "pottery-website"), { recursive: true });
      fs.writeFileSync(path.join(temporaryWorkspace, "alpha", "missions", "pottery-website", "SPEC.md"), "# Pottery website\n");
      fs.writeFileSync(path.join(temporaryWorkspace, "alpha", "project.yaml"), "id: alpha\n");
      fs.writeFileSync(path.join(temporaryWorkspace, "gone.yaml"), "projects:\n  - id: alpha\n    root: alpha\n");
      expect(await create()).toEqual(["mission:pottery-website", "project:alpha"]);
    });

    // The race the static control can't show: the catalog is absent at the first look and a link to nothing by the next. The
    // catalog read decides absent-or-unreadable once, by its own open, so the fallback is never taken for a catalog that's there.
    it.skipIf(process.platform === "win32")("a catalog that appears as a link to nothing between two looks at it adds no project", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-project-from-mission-race-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "project.yaml"), "id: solo\n");
      fs.mkdirSync(path.join(temporaryWorkspace, "missions", "pottery-website", "slices", "01-site"), { recursive: true });
      fs.writeFileSync(path.join(temporaryWorkspace, "missions", "pottery-website", "SPEC.md"), "# Pottery website\n");
      const catalog = path.join(temporaryWorkspace, "workspace.yaml");
      app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root" ? temporaryWorkspace : key === "workspace.catalog_path" ? catalog : null }) } });
      const create = async () => {
        const res = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@starter" },
          body: JSON.stringify({ sourceSession: "lead@starter", destinationSession: "build@starter", body: "build v1", tags: ["mission:pottery-website"], nudge: false }) });
        expect([200, 201]).toContain(res.status);
        return queueRepo.getById(((await res.json()) as { qitemId: string }).qitemId)!.tags;
      };
      try {
        catalogRace.path = catalog;
        catalogRace.appear = () => fs.symlinkSync(path.join(temporaryWorkspace!, "gone.yaml"), catalog);
        expect(await create()).toEqual(["mission:pottery-website"]);
        expect(fs.lstatSync(catalog).isSymbolicLink()).toBe(true);   // the race happened: the link appeared mid-read
      } finally { catalogRace.path = ""; }
    });

    // A catalog path through a regular file (ENOTDIR) isn't an absent catalog: inference adds nothing, and the write still lands.
    it("a catalog path through a regular file adds no project", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-project-from-mission-notdir-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "project.yaml"), "id: solo\n");
      fs.mkdirSync(path.join(temporaryWorkspace, "missions", "pottery-website", "slices", "01-site"), { recursive: true });
      fs.writeFileSync(path.join(temporaryWorkspace, "missions", "pottery-website", "SPEC.md"), "# Pottery website\n");
      fs.writeFileSync(path.join(temporaryWorkspace, "settings"), "a plain file\n");
      const catalog = path.join(temporaryWorkspace, "settings", "workspace.yaml");
      app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root" ? temporaryWorkspace : key === "workspace.catalog_path" ? catalog : null }) } });
      const res = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@starter" },
        body: JSON.stringify({ sourceSession: "lead@starter", destinationSession: "build@starter", body: "build v1", tags: ["mission:pottery-website"], nudge: false }) });
      expect([200, 201]).toContain(res.status);
      expect(queueRepo.getById(((await res.json()) as { qitemId: string }).qitemId)!.tags).toEqual(["mission:pottery-website"]);
    });

    // The default catalog read keeps its order: a catalog that's there and won't read is invalid, even if it's gone right after the
    // failed read, never taken for no catalog (which would put the workspace in its place).
    it.skipIf(process.platform === "win32")("a default catalog read that fails stays invalid when the catalog is removed right after", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-catalog-read-then-gone-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "project.yaml"), "id: solo\n");
      const catalog = path.join(temporaryWorkspace, "workspace.yaml");
      execFileSync("mkfifo", [catalog]);   // there, but not a regular file: the read fails
      const c = { get: () => ({ resolveOne: (key: string) => ({ value: key === "workspace.root" ? temporaryWorkspace : key === "workspace.catalog_path" ? catalog : null }) }) };
      try {
        catalogRace.path = catalog; catalogRace.on = "openSync";
        catalogRace.appear = () => fs.rmSync(catalog);
        let code = "";
        try { listProjects(c as never); } catch (error) { code = (error as ProjectReadError).code; }
        expect(code).toBe("workspace_catalog_invalid");
        expect(fs.existsSync(catalog)).toBe(false);   // the removal happened, right after the open
      } finally { catalogRace.path = ""; catalogRace.on = ""; }
    });

    it("selects the seat's project as work-install does, or says why none was selected (#3320)", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-whoami-work-project-")));
      const catalog = path.join(temporaryWorkspace, "workspace.yaml");
      for (const project of ["alpha", "beta"]) fs.mkdirSync(path.join(temporaryWorkspace, project));
      app = buildApp({
        eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.catalog_path" ? catalog : temporaryWorkspace }) },
      });
      const workProject = async (session: string) =>
        ((await (await app.request(`/api/queue/whoami?session=${session}`)).json()) as { workProject?: unknown }).workProject;

      fs.writeFileSync(catalog, "projects:\n  - id: alpha\n    root: alpha\n    rigs: [r]\n  - id: beta\n    root: beta\n    rigs: [other]\n");
      expect(await workProject("bob@r")).toEqual({ id: "alpha", root: path.join(temporaryWorkspace, "alpha"), selectedBy: "rig" });

      fs.writeFileSync(catalog, "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
      expect(await workProject("bob@r")).toEqual({ error: "multiple projects are declared; select one with --project (candidates: alpha, beta)" });

      fs.writeFileSync(catalog, "projects:\n  - id: alpha\n    root: alpha\n");
      expect(await workProject("bob@r")).toEqual({ id: "alpha", root: path.join(temporaryWorkspace, "alpha"), selectedBy: "single" });

      // An unreadable catalog selects nothing, and says why instead of going quiet.
      fs.writeFileSync(catalog, "projects: alpha\n");
      expect(await workProject("bob@r")).toEqual({ error: `${catalog} projects must each declare string id and root values` });
    });

    it("lists the selected project's missions under its declared missions root, beside workspace.root's", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-whoami-project-missions-")));
      const catalog = path.join(temporaryWorkspace, "workspace.yaml");
      const configured = path.join(temporaryWorkspace, "missions");
      const alpha = path.join(temporaryWorkspace, "alpha");
      fs.mkdirSync(path.join(configured, "local"), { recursive: true });
      fs.writeFileSync(path.join(configured, "local", "SPEC.md"), "---\nintent: a workspace mission\n---\n");
      // The project declares its own missions root; a folder with no SPEC.md isn't a mission.
      for (const mission of ["m2", "m1"]) {
        fs.mkdirSync(path.join(alpha, "work-items", mission), { recursive: true });
        fs.writeFileSync(path.join(alpha, "work-items", mission, "SPEC.md"), `---\nintent: ${mission}\n---\n`);
      }
      fs.mkdirSync(path.join(alpha, "work-items", "notes"), { recursive: true });
      fs.writeFileSync(path.join(alpha, "project.yaml"), "id: alpha\nmissions:\n  root: work-items\n");
      // A healthy catalog project has its own source file (SPEC.md or README.md); without one its missions root reads as unavailable.
      fs.writeFileSync(path.join(alpha, "SPEC.md"), "---\nid: alpha\n---\n# Alpha\n");
      app = buildApp({
        eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.catalog_path" ? catalog
          : key === "workspace.slices_root" ? configured : temporaryWorkspace }) },
      });
      const candidatesFor = async () => ((await (await app.request("/api/queue/whoami?session=bob@r&candidates=1")).json()) as {
        workProject?: unknown;
        workCandidates: { missionsRoot: string | null; missionsOnHost: string[]; projectMissions?: unknown };
      });

      fs.writeFileSync(catalog, "projects:\n  - id: alpha\n    root: alpha\n");
      const selected = await candidatesFor();
      expect(selected.workProject).toEqual({ id: "alpha", root: alpha, selectedBy: "single" });
      // The configured listing is unchanged; the selected project's own missions ride beside it for the refocus trace.
      expect(selected.workCandidates.missionsRoot).toBe(configured);
      expect(selected.workCandidates.missionsOnHost).toEqual(["local"]);
      expect(selected.workCandidates.projectMissions).toEqual({
        project: "alpha", missionsRoot: path.join(alpha, "work-items"), names: ["m1", "m2"], truncated: false,
      });

      // No single project selected: nothing is added, and the configured listing stands alone.
      fs.mkdirSync(path.join(temporaryWorkspace, "beta"));
      fs.writeFileSync(catalog, "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
      const unselected = await candidatesFor();
      expect(unselected.workProject).toEqual({ error: expect.stringContaining("multiple projects are declared") });
      expect(unselected.workCandidates.missionsOnHost).toEqual(["local"]);
      expect(unselected.workCandidates).not.toHaveProperty("projectMissions");
    });

    it("selects the seat's project from its recorded working folder (#3320)", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-whoami-work-cwd-")));
      const catalog = path.join(temporaryWorkspace, "workspace.yaml");
      for (const project of ["alpha", "beta"]) fs.mkdirSync(path.join(temporaryWorkspace, project, "src"), { recursive: true });
      fs.writeFileSync(catalog, "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
      const seats = createAllMigrationsTestDb();
      seats.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'r')").run();
      seats.prepare("INSERT INTO nodes (id, rig_id, logical_id, cwd) VALUES ('node-1', 'rig-1', 'bob', ?)")
        .run(path.join(temporaryWorkspace, "beta", "src"));
      seats.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-1', 'node-1', 'bob@r', 'running')").run();
      try {
        app = buildApp({
          eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox, db: seats,
          settingsStore: { resolveOne: (key) => ({ value: key === "workspace.catalog_path" ? catalog : temporaryWorkspace }) },
        });
        const body = (await (await app.request("/api/queue/whoami?session=bob@r")).json()) as { workProject?: unknown };
        expect(body.workProject).toEqual({ id: "beta", root: path.join(temporaryWorkspace, "beta"), selectedBy: "cwd" });
      } finally {
        seats.close();
      }
    });

    // A row that names a mission but no project is read in the one healthy catalog project the seat's rig selects, labelled
    // as inferred. Explicit tags keep their own answers, and any other selection keeps the configured root.
    describe("an untagged mission row and the project the seat's rig selects", () => {
      const INFERRED = "project alpha inferred from this seat's rig; the row names no project; add project:<id> to the row to name it";
      const RIG_SELECTS = (project: string) => "projects:\n"
        + ["alpha", "beta", "gamma"].map((id) => `  - id: ${id}\n    root: ${id}\n    rigs: [${id === project ? "r" : "other"}]\n`).join("");
      const setup = (catalogText: string, configuredMissions: string[] = []) => {
        temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-whoami-untagged-")));
        const catalog = path.join(temporaryWorkspace, "workspace.yaml");
        fs.writeFileSync(catalog, catalogText);
        // The configured root holds only the missions a case names (none by default): an untagged row read there finds
        // nothing else, as it did before.
        const configured = path.join(temporaryWorkspace, "configured");
        fs.mkdirSync(configured, { recursive: true });
        const slices: Record<string, string> = {};
        for (const mission of configuredMissions) {
          const slice = path.join(configured, mission, "slices", "01-work");
          fs.mkdirSync(slice, { recursive: true });
          fs.writeFileSync(path.join(configured, mission, "SPEC.md"), `---\nid: ${mission}\n---\n# ${mission}\n`);
          fs.writeFileSync(path.join(slice, "SPEC.md"), "---\nid: 01-work\n---\n# Work\n");
          slices[`configured/${mission}`] = slice;
        }
        for (const project of ["alpha", "beta", "gamma"]) {
          const root = path.join(temporaryWorkspace, project);
          const slice = path.join(root, "work-items", "release", "slices", "01-work");
          fs.mkdirSync(slice, { recursive: true });
          // gamma is catalogued but unhealthy: its project file names another id.
          fs.writeFileSync(path.join(root, "project.yaml"), `id: ${project === "gamma" ? "not-gamma" : project}\nmissions:\n  root: work-items\n`);
          fs.writeFileSync(path.join(root, "SPEC.md"), `---\nid: ${project}\n---\n# ${project}\n`);
          fs.writeFileSync(path.join(root, "work-items", "release", "SPEC.md"), "---\nid: release\n---\n# Release\n");
          fs.writeFileSync(path.join(slice, "SPEC.md"), "---\nid: 01-work\n---\n# Work\n");
          slices[project] = slice;
        }
        app = buildApp({
          eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
          settingsStore: { resolveOne: (key) => ({ value: key === "workspace.catalog_path" ? catalog
            : key === "workspace.slices_root" ? configured : temporaryWorkspace }) },
        });
        return slices;
      };
      const create = async (tags: string[]) => {
        const created = await app.request("/api/queue/create", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
          body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "bob@r", body: "work", tags, nudge: false }),
        });
        expect(created.status).toBe(201);
        return (await created.json() as { qitemId: string }).qitemId;
      };
      const claimed = async (tags: string[]) => {
        const qitemId = await create(tags);
        const claim = await app.request(`/api/queue/${qitemId}/claim`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@r" },
          body: JSON.stringify({ destinationSession: "bob@r" }),
        });
        expect(claim.status).toBe(200);
        return qitemId;
      };
      // A row written before the create route added a project from the mission (or by a path that doesn't), so its project
      // is still inferred when it's read: written straight to the store.
      const claimedUntagged = async (tags: string[]) => {
        const row = await queueRepo.create({ sourceSession: "alice@r", destinationSession: "bob@r", body: "work", tags, nudge: false });
        queueRepo.claim({ qitemId: row.qitemId, destinationSession: "bob@r" });
        return row.qitemId;
      };
      type Whoami = {
        currentWork: { workNodePath: string } | null;
        currentWorkBasis: string;
        workCandidates: { candidates: Array<{ workNodePath: string | null; source: string; unresolved: string | null }> };
      };
      const whoami = async () => (await (await app.request("/api/queue/whoami?session=bob@r&candidates=1")).json()) as Whoami;

      it("resolves in the rig's selected project, and says the project was inferred", async () => {
        const slices = setup(RIG_SELECTS("alpha"));
        await claimed(["mission:release", "slice:01-work"]);
        const body = await whoami();
        expect(body.currentWork?.workNodePath).toBe(slices.alpha);
        expect(body.currentWorkBasis).toContain(INFERRED);
        expect(body.workCandidates.candidates).toEqual([
          expect.objectContaining({ workNodePath: slices.alpha, unresolved: null, source: expect.stringContaining(INFERRED) }),
        ]);
      });

      it("infers the only catalog project when its entry lists this seat's rig", async () => {
        const slices = setup("projects:\n  - id: alpha\n    root: alpha\n    rigs: [r]\n");
        await claimedUntagged(["mission:release", "slice:01-work"]);
        const body = await whoami();
        expect(body.currentWork?.workNodePath).toBe(slices.alpha);
        expect(body.currentWorkBasis).toContain(INFERRED);
      });

      it("a row created through the route names the one project whose missions hold its mission, so it resolves there", async () => {
        const slices = setup("projects:\n  - id: alpha\n    root: alpha\n");
        const qitemId = await claimed(["mission:release", "slice:01-work"]);
        expect(queueRepo.getById(qitemId)!.tags).toEqual(["mission:release", "slice:01-work", "project:alpha"]);
        const body = await whoami();
        expect(body.currentWork?.workNodePath).toBe(slices.alpha);
        expect(body.currentWorkBasis).not.toContain("inferred");
      });

      it("keeps the configured root, unlabelled, for a row whose mission only the configured root holds", async () => {
        const slices = setup(RIG_SELECTS("alpha"), ["local-work"]);
        await claimed(["mission:local-work", "slice:01-work"]);
        await claimed(["mission:release", "slice:01-work"]);
        const { candidates } = (await whoami()).workCandidates;
        expect(candidates).toHaveLength(2);
        expect(candidates).toEqual(expect.arrayContaining([
          expect.objectContaining({ workNodePath: slices["configured/local-work"], unresolved: null, source: expect.not.stringContaining("inferred") }),
          expect.objectContaining({ workNodePath: slices.alpha, unresolved: null, source: expect.stringContaining(INFERRED) }),
        ]));
      });

      it.each([
        { name: "an empty project tag", tags: ["project:"], resolves: null, reason: null },
        { name: "a whitespace-only project tag", tags: ["project:   "], resolves: null, reason: null },
        { name: "an empty project in bundled tags", tags: ["other:tag, project:  "], resolves: null, reason: null },
        { name: "the rig's own project", tags: ["project:alpha"], resolves: "alpha" as const, reason: null },
        { name: "another project", tags: ["project:beta"], resolves: "beta" as const, reason: null },
        { name: "several projects", tags: ["project:alpha", "project:beta"], resolves: null,
          reason: "multiple project tags (alpha, beta); used configured root" },
        { name: "a project not in the catalogue", tags: ["project:missing"], resolves: null,
          reason: "project:missing is not in the project catalogue; used configured root" },
        { name: "an unavailable project", tags: ["project:gamma"], resolves: null,
          reason: "project:gamma is unavailable in the project catalogue; used configured root" },
      ])("an explicit tag naming $name keeps its own answer, never the inferred project", async ({ tags, resolves, reason }) => {
        const slices = setup(RIG_SELECTS("alpha"));
        await claimed([...tags, "mission:release", "slice:01-work"]);
        const body = await whoami();
        expect(body.currentWork?.workNodePath ?? null).toBe(resolves ? slices[resolves] : null);
        expect(body.currentWorkBasis).not.toContain("inferred");
        if (reason) expect(body.currentWorkBasis).toContain(reason);
        expect(body.workCandidates.candidates.every((candidate) => !candidate.source.includes("inferred"))).toBe(true);
      });

      it.each([
        { name: "no project is selected", catalog: "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n" },
        { name: "the only catalog project is selected, not by the rig", catalog: "projects:\n  - id: alpha\n    root: alpha\n" },
        { name: "the rig selects an unavailable project", catalog: RIG_SELECTS("gamma") },
      ])("keeps the configured root when $name", async ({ catalog }) => {
        setup(catalog);
        await claimedUntagged(["mission:release", "slice:01-work"]);
        const body = await whoami();
        expect(body.currentWork).toBeNull();
        expect(body.currentWorkBasis).toContain("typed work did not resolve");
        expect(body.currentWorkBasis).not.toContain("inferred");
      });

      it("labels a held row's scope as inferred, and the held row stays context, not current work", async () => {
        const slices = setup(RIG_SELECTS("alpha"));
        const qitemId = await create(["mission:release", "slice:01-work"]);
        queueRepo.update({ qitemId, actorSession: "bob@r", state: "blocked", blockedOn: "external:waiting" });
        const body = (await (await app.request("/api/queue/whoami?session=bob@r&held=1")).json()) as {
          currentWork: unknown;
          heldAndPendingWork: { held: Array<{ qitemId: string; missionPath: string | null; slicePath: string | null; missionsRootFallback: string | null }> };
        };
        expect(body.currentWork).toBeNull();
        expect(body.heldAndPendingWork.held).toEqual([expect.objectContaining({ qitemId,
          missionPath: path.dirname(path.dirname(slices.alpha)), slicePath: slices.alpha, missionsRootFallback: INFERRED })]);
      });
    });

    it.each([
      {
        name: "an unknown project tag",
        catalog: "projects:\n  - id: alpha\n    root: alpha\n",
        tags: ["project:missing", "mission:release", "slice:01-work"],
        reason: "project:missing is not in the project catalogue; used configured root",
      },
      {
        name: "several distinct project tags",
        catalog: "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n",
        tags: ["project:alpha", "project:beta", "mission:release", "slice:01-work"],
        reason: "multiple project tags (alpha, beta); used configured root",
      },
      {
        name: "a missing catalog",
        catalog: null,
        tags: ["project:alpha", "mission:release", "slice:01-work"],
        reason: "project:alpha could not be used because the workspace catalog is not configured; used configured root",
      },
      {
        name: "an invalid catalog",
        catalog: "projects: invalid\n",
        tags: ["project:alpha", "mission:release", "slice:01-work"],
        reason: "project:alpha could not be used because the workspace catalog is unavailable; used configured root",
      },
      {
        name: "duplicate catalog IDs",
        catalog: "projects:\n  - id: alpha\n    root: alpha\n  - id: alpha\n    root: other\n",
        tags: ["project:alpha", "mission:release", "slice:01-work"],
        reason: "project:alpha could not be used because the workspace catalog is unavailable; used configured root",
      },
      {
        name: "a catalog entry with a project error",
        catalog: "projects:\n  - id: alpha\n    root: alpha\n",
        tags: ["project:alpha", "mission:release", "slice:01-work"],
        projectError: true,
        reason: "project:alpha is unavailable in the project catalogue; used configured root",
      },
    ])("falls back to the configured root for $name and explains why", async ({ catalog, tags, projectError, reason }) => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-whoami-project-fallback-")));
      if (catalog !== null) fs.writeFileSync(path.join(temporaryWorkspace, "workspace.yaml"), catalog);
      const configuredRoot = path.join(temporaryWorkspace, "configured", "work-items");
      const mission = path.join(configuredRoot, "release");
      const slice = path.join(mission, "slices", "01-work");
      fs.mkdirSync(slice, { recursive: true });
      fs.writeFileSync(path.join(mission, "SPEC.md"), "---\nid: release\n---\n# Release\n");
      fs.writeFileSync(path.join(slice, "SPEC.md"), "---\nid: 01-work\n---\n# Work\n");
      if (catalog !== null && catalog.includes("id: alpha")) {
        const projectRoot = path.join(temporaryWorkspace, "alpha");
        fs.mkdirSync(projectRoot, { recursive: true });
        fs.writeFileSync(path.join(projectRoot, "project.yaml"), projectError ? "id: not-alpha\n" : "id: alpha\n");
        fs.writeFileSync(path.join(projectRoot, "SPEC.md"), "---\nid: alpha\n---\n# Alpha\n");
      }
      app = buildApp({
        eventBus: bus,
        queueRepo,
        inboxHandler: inbox,
        outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root"
          ? temporaryWorkspace
          : key === "workspace.catalog_path"
            ? path.join(temporaryWorkspace!, "workspace.yaml")
            : configuredRoot }) },
      });
      const created = await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
        body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "bob@r", body: "fallback work", tags, nudge: false }),
      });
      expect(created.status).toBe(201);
      const { qitemId } = await created.json() as { qitemId: string };
      const claimed = await app.request(`/api/queue/${qitemId}/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@r" },
        body: JSON.stringify({ destinationSession: "bob@r" }),
      });
      expect(claimed.status).toBe(200);

      const response = await app.request("/api/queue/whoami?session=bob@r&candidates=1");
      expect(response.status).toBe(200);
      const body = await response.json() as {
        currentWork: { workNodePath: string } | null;
        currentWorkBasis: string;
        workCandidates: {
          missionsRoot: string | null;
          missionsOnHost: string[];
          candidates: Array<{ workNodePath: string | null; unresolved: string | null }>;
        };
      };
      expect(body.currentWork?.workNodePath).toBe(slice);
      expect(body.currentWorkBasis).toContain(reason);
      expect(body.workCandidates.missionsRoot).toBe(configuredRoot);
      expect(body.workCandidates.missionsOnHost).toEqual(["release"]);
      expect(body.workCandidates.candidates).toEqual([
        expect.objectContaining({ workNodePath: slice, unresolved: null, source: expect.stringContaining(reason) }),
      ]);
    });

    it("does not fall back to the configured root when a selected project's node is missing", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-whoami-project-no-fallback-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n");
      const configuredRoot = path.join(temporaryWorkspace, "configured", "work-items");
      const configuredSlice = path.join(configuredRoot, "release", "slices", "01-work");
      fs.mkdirSync(configuredSlice, { recursive: true });
      fs.writeFileSync(path.join(configuredRoot, "release", "SPEC.md"), "---\nid: release\n---\n# Release\n");
      fs.writeFileSync(path.join(configuredSlice, "SPEC.md"), "---\nid: 01-work\n---\n# Work\n");
      const projectRoot = path.join(temporaryWorkspace, "alpha");
      fs.mkdirSync(projectRoot, { recursive: true });
      fs.writeFileSync(path.join(projectRoot, "project.yaml"), "id: alpha\nmissions:\n  root: work-items\n");
      fs.writeFileSync(path.join(projectRoot, "SPEC.md"), "---\nid: alpha\n---\n# Alpha\n");
      app = buildApp({
        eventBus: bus,
        queueRepo,
        inboxHandler: inbox,
        outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root"
          ? temporaryWorkspace
          : key === "workspace.catalog_path"
            ? path.join(temporaryWorkspace!, "workspace.yaml")
            : configuredRoot }) },
      });
      const item = await queueRepo.create({ sourceSession: "alice@r", destinationSession: "bob@r", body: "project work",
        tags: ["project:alpha", "mission:release", "slice:01-work"], nudge: false });
      const claimed = await app.request(`/api/queue/${item.qitemId}/claim`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@r" },
        body: JSON.stringify({ destinationSession: "bob@r" }),
      });
      expect(claimed.status).toBe(200);

      const response = await app.request("/api/queue/whoami?session=bob@r&candidates=1");
      const body = await response.json() as {
        currentWork: { workNodePath: string } | null;
        currentWorkBasis: string;
        workCandidates: { candidates: Array<{ workNodePath: string | null; unresolved: string | null }> };
      };
      expect(body.currentWork).toBeNull();
      expect(body.currentWorkBasis).toContain("mission release resolves to 0 directories");
      expect(body.workCandidates.candidates).toEqual([
        expect.objectContaining({ workNodePath: null, unresolved: expect.stringContaining("resolves to 0 directories") }),
      ]);
    });

    it("keeps same-named work distinct when in-progress rows select different projects", async () => {
      temporaryWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openrig-whoami-project-same-name-")));
      fs.writeFileSync(path.join(temporaryWorkspace, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
      const projectPaths = new Map<string, string>();
      for (const project of ["alpha", "beta"]) {
        const root = path.join(temporaryWorkspace, project);
        const slice = path.join(root, "work-items", "release", "slices", "01-work");
        projectPaths.set(project, slice);
        fs.mkdirSync(slice, { recursive: true });
        fs.writeFileSync(path.join(root, "project.yaml"), `id: ${project}\nmissions:\n  root: work-items\n`);
        fs.writeFileSync(path.join(root, "SPEC.md"), `---\nid: ${project}\n---\n# ${project}\n`);
        fs.writeFileSync(path.join(root, "work-items", "release", "SPEC.md"), "---\nid: release\n---\n# Release\n");
        fs.writeFileSync(path.join(slice, "SPEC.md"), "---\nid: 01-work\n---\n# Work\n");
      }
      app = buildApp({
        eventBus: bus,
        queueRepo,
        inboxHandler: inbox,
        outboxHandler: outbox,
        settingsStore: { resolveOne: (key) => ({ value: key === "workspace.root"
          ? temporaryWorkspace
          : key === "workspace.catalog_path"
            ? path.join(temporaryWorkspace!, "workspace.yaml")
            : path.join(temporaryWorkspace!, "configured", "work-items") }) },
      });
      const claim = async (project: string) => {
        const item = await queueRepo.create({ sourceSession: "alice@r", destinationSession: "bob@r", body: `${project} work`,
          tags: [`project:${project}`, "mission:release", "slice:01-work"], nudge: false });
        const response = await app.request(`/api/queue/${item.qitemId}/claim`, {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@r" },
          body: JSON.stringify({ destinationSession: "bob@r" }),
        });
        expect(response.status).toBe(200);
        return item.qitemId;
      };
      const alphaId = await claim("alpha");
      const betaId = await claim("beta");

      const response = await app.request("/api/queue/whoami?session=bob@r");
      const body = await response.json() as {
        currentWork: { workNodePath: string } | null;
        currentWorkBasis: string;
        currentWorkChoice?: { candidates: Array<{ qitemId: string; projects: string[]; workNodePath: string | null }> };
      };
      expect(body.currentWork).toBeNull();
      expect(body.currentWorkBasis).toBe("2 distinct typed work nodes — refusing to guess");
      expect(body.currentWorkChoice?.candidates).toEqual(expect.arrayContaining([
        expect.objectContaining({ qitemId: alphaId, projects: ["alpha"], workNodePath: projectPaths.get("alpha") }),
        expect.objectContaining({ qitemId: betaId, projects: ["beta"], workNodePath: projectPaths.get("beta") }),
      ]));
    });

    // OPR.0.7.0.12 — work candidates ride only an explicit request, and the read writes nothing.
    it("GET /api/queue/whoami adds workCandidates only with candidates=1, read-only", async () => {
      const created = await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
        body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "bob@r", body: "x", tags: ["mission:m"] }),
      });
      expect(created.status).toBe(201);
      const counts = () => ({
        items: (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n,
        transitions: (db.prepare("SELECT COUNT(*) AS n FROM queue_transitions").get() as { n: number }).n,
      });
      const before = counts();
      const plain = (await (await app.request("/api/queue/whoami?session=bob@r")).json()) as Record<string, unknown>;
      expect(plain).not.toHaveProperty("workCandidates");
      const asked = await app.request("/api/queue/whoami?session=bob@r&candidates=1");
      expect(asked.status).toBe(200);
      const body = (await asked.json()) as { workCandidates: { next: Array<{ missions: string[] }>; candidates: unknown[]; held: unknown[] } };
      expect(body.workCandidates.next).toEqual([expect.objectContaining({ missions: ["m"] })]);
      expect(body.workCandidates.candidates).toEqual([]);
      expect(counts()).toEqual(before);
    });

    // Plain whoami names every candidate and asks the agent to choose when no single work node is
    // settled; ordinary unambiguous work and a seat with no rows carry no choice.
    it("GET /api/queue/whoami names each in-progress candidate when current work is not settled", async () => {
      const top = mkdtempSync(join(tmpdir(), "whoami-choice-"));
      try {
        const missions = join(top, "missions");
        for (const [mission, slice] of [["release", "01-work"], ["release-b", "02-other"]]) {
          mkdirSync(join(missions, mission!, "slices", slice!), { recursive: true });
          writeFileSync(join(missions, mission!, "SPEC.md"), "---\nintent: x\n---\n", "utf8");
        }
        app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox, slicesRoot: missions });
        const claimed = async (tags: string[]) => {
          const item = await queueRepo.create({ sourceSession: "alice@r", destinationSession: "bob@r", body: "w", tags, nudge: false });
          const res = await app.request(`/api/queue/${item.qitemId}/claim`, {
            method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "bob@r" },
            body: JSON.stringify({ destinationSession: "bob@r" }),
          });
          expect(res.status).toBe(200);
          return item.qitemId;
        };
        const whoami = async () => (await (await app.request("/api/queue/whoami?session=bob@r")).json()) as {
          currentWork: { workNodePath: string } | null; currentWorkBasis: string;
          currentWorkChoice?: { instruction: string; candidates: Array<Record<string, unknown>> };
        };

        expect(await whoami()).not.toHaveProperty("currentWorkChoice");
        const first = await claimed(["project:alpha", "mission:release", "slice:01-work"]);
        const settled = await whoami();
        expect(settled.currentWork?.workNodePath).toBe(join(missions, "release", "slices", "01-work"));
        expect(settled).not.toHaveProperty("currentWorkChoice");

        const second = await claimed(["project:beta", "mission:release-b", "slice:02-other"]);
        const open = await whoami();
        expect(open.currentWork).toBeNull();
        expect(open.currentWorkBasis).toBe("2 distinct typed work nodes — refusing to guess");
        expect(open.currentWorkChoice?.instruction).toMatch(/^OpenRig did not choose your current work\. Choose/);
        expect(open.currentWorkChoice?.candidates).toEqual([
          expect.objectContaining({ qitemId: first, projects: ["alpha"], mission: "release", slice: "01-work",
            workNodePath: join(missions, "release", "slices", "01-work") }),
          expect.objectContaining({ qitemId: second, projects: ["beta"], mission: "release-b", slice: "02-other",
            workNodePath: join(missions, "release-b", "slices", "02-other") }),
        ]);
        const asked = (await (await app.request("/api/queue/whoami?session=bob@r&candidates=1")).json()) as Record<string, unknown>;
        expect(asked).toHaveProperty("currentWorkChoice");
        expect(asked).toHaveProperty("workCandidates");
      } finally {
        rmSync(top, { recursive: true, force: true });
      }
    });

    // A set-aside row must stay in "held" however many newer pending rows the seat has: the two
    // lists are bounded separately, so a full next list can't push it out.
    it("GET /api/queue/whoami?candidates=1 keeps an older blocked row in held past 50 newer pending rows", async () => {
      const create = async (body: string) => {
        const res = await app.request("/api/queue/create", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
          body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "bob@r", body }),
        });
        return ((await res.json()) as { qitemId: string }).qitemId;
      };
      const parked = await create("parked");
      db.prepare("UPDATE queue_items SET state = 'blocked', blocked_on = 'external:gate', ts_created = ? WHERE qitem_id = ?")
        .run("2020-01-01T00:00:00.000Z", parked);
      for (let i = 0; i < 51; i++) await create(`pending ${i}`);

      const res = await app.request("/api/queue/whoami?session=bob@r&candidates=1");
      expect(res.status).toBe(200);
      const { workCandidates } = (await res.json()) as { workCandidates: {
        held: Array<{ qitemId: string; blockedOn: string }>; next: unknown[];
        heldTruncated: boolean; nextTruncated: boolean; heldAndNextTruncated: boolean } };
      expect(workCandidates.held).toEqual([expect.objectContaining({ qitemId: parked, blockedOn: "external:gate" })]);
      expect(workCandidates.next).toHaveLength(50);
      expect(workCandidates.heldTruncated).toBe(false);
      expect(workCandidates.nextTruncated).toBe(true);
      expect(workCandidates.heldAndNextTruncated).toBe(true);
      // Asked with held=1, the answer carries the same bounded lists when nothing is in progress, and says which was cut.
      const plain = (await (await app.request("/api/queue/whoami?session=bob@r&held=1")).json()) as {
        heldAndPendingWork: { held: unknown[]; next: unknown[]; heldTruncated: boolean; nextTruncated: boolean } };
      expect(plain.heldAndPendingWork.held).toHaveLength(1);
      expect(plain.heldAndPendingWork.next).toHaveLength(50);
      expect(plain.heldAndPendingWork.heldTruncated).toBe(false);
      expect(plain.heldAndPendingWork.nextTruncated).toBe(true);
    });

    // A freshly built rig's roster-ready notice is OpenRig's own row naming no mission: the held and pending lists mark it, so
    // refocus keeps it listed but doesn't let it stop the seat's real rows settling one mission.
    it("does not turn a seat's roster-shaped body claim into an OpenRig notice", async () => {
      const qitemId = "qitem-roster-ready-00000000000000000000";
      const created = await app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
        body: JSON.stringify({ qitemId, sourceSession: "daemon@kernel", destinationSession: "bob@r", body: "seat work", tags: ["roster-ready"] }),
      });
      expect(created.status).toBe(201);
      expect(queueRepo.getById(qitemId)?.sourceSession).toBe("alice@r");
      const packet = await (await app.request("/api/queue/whoami?session=bob@r&candidates=1")).json() as {
        workCandidates: { next: Array<Record<string, unknown>> } };
      const row = packet.workCandidates.next.find(row => row.qitemId === qitemId);
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty("openrigNotice");
    });

    it("GET /api/queue/whoami?held=1 marks OpenRig's own mission-less notice, and only that", async () => {
      const res = await app.request("/api/queue/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "alice@r" },
        body: JSON.stringify({ sourceSession: "alice@r", destinationSession: "bob@r", body: "parked", tags: ["mission:release"] }),
      });
      const parked = ((await res.json()) as { qitemId: string }).qitemId;
      db.prepare("UPDATE queue_items SET state = 'blocked', blocked_on = 'external:gate' WHERE qitem_id = ?").run(parked);
      expect(await noticeRosterReady(queueRepo, "rig-1", ["bob@r"])).toEqual([]);
      const plain = (await (await app.request("/api/queue/whoami?session=bob@r&held=1")).json()) as {
        heldAndPendingWork: { held: Array<Record<string, unknown>>; next: Array<Record<string, unknown>> } };
      expect(plain.heldAndPendingWork.held).toEqual([expect.not.objectContaining({ openrigNotice: true })]);
      expect(plain.heldAndPendingWork.next).toEqual([expect.objectContaining({ summary: "Team seats and edges recorded (information only)", openrigNotice: true })]);
      const packet = (await (await app.request("/api/queue/whoami?session=bob@r&candidates=1")).json()) as {
        workCandidates: { next: Array<Record<string, unknown>> } };
      expect(packet.workCandidates.next).toEqual([expect.objectContaining({ openrigNotice: true })]);
    });

    // With nothing in progress and held=1 (refocus's one lookup asks for it), whoami carries the seat's held and pending
    // rows with their own resolved scope, so refocus can show them as context. Never completed rows, never as current
    // work, and never in an answer that didn't ask.
    describe("held and pending work on request", () => {
      let top: string;
      beforeEach(() => {
        top = fs.realpathSync(mkdtempSync(join(tmpdir(), "whoami-held-")));
        mkdirSync(join(top, "missions", "release", "slices", "01-work"), { recursive: true });
        writeFileSync(join(top, "missions", "release", "SPEC.md"), "---\nintent: x\n---\n", "utf8");
        app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox, slicesRoot: join(top, "missions") });
      });
      afterEach(() => rmSync(top, { recursive: true, force: true }));
      const row = async (state: "blocked" | "pending" | "done" | "in-progress", tags: string[], fields: { summary?: string; body?: string } = {}) => {
        const item = await queueRepo.create({ sourceSession: "alice@r", destinationSession: "bob@r", body: fields.body ?? "w",
          summary: fields.summary, tags, nudge: false });
        if (state !== "pending") db.prepare("UPDATE queue_items SET state = ?, blocked_on = ? WHERE qitem_id = ?")
          .run(state, state === "blocked" ? "external:gate" : null, item.qitemId);
        return item.qitemId;
      };
      type Answer = { currentWork: unknown; currentWorkBasis: string; heldAndPendingWork?: { missionsRoot: string;
        held: Array<Record<string, unknown>>; next: Array<Record<string, unknown>>; heldTruncated: boolean; nextTruncated: boolean } };
      const whoami = async (query = "&held=1") => (await (await app.request(`/api/queue/whoami?session=bob@r${query}`)).json()) as Answer;

      it("carries it only when asked, as candidates=1 does, so the default answer is unchanged", async () => {
        const parked = await row("blocked", ["mission:release"], { summary: "parked" });
        await row("pending", ["mission:release", "slice:01-work"], { summary: "pick up the work" });
        const plain = await whoami("");
        expect(plain.currentWork).toBeNull();
        expect(plain).not.toHaveProperty("heldAndPendingWork");
        expect(await whoami("&held=0")).not.toHaveProperty("heldAndPendingWork");
        const asked = await whoami();
        expect(asked.heldAndPendingWork?.held.map((held) => held.qitemId)).toEqual([parked]);
        expect(asked.heldAndPendingWork?.next).toHaveLength(1);
        // Apart from the field, the asked answer is the plain one.
        const { heldAndPendingWork: _held, ...rest } = asked;
        expect(rest).toEqual(plain);
      });

      it("names each row's resolved mission and slice, and a summary-less row's first body line", async () => {
        const parked = await row("blocked", ["mission:release"], { body: "\n# Wait for the eval keys\ndetails" });
        const next = await row("pending", ["mission:release", "slice:01-work"], { summary: "pick up the work" });
        const done = await row("done", ["mission:release", "slice:01-work"], { summary: "finished" });
        const answer = await whoami();
        expect(answer.currentWork).toBeNull();
        expect(answer.currentWorkBasis).toMatch(/^no typed in-progress work/);
        expect(answer.heldAndPendingWork).toEqual({
          missionsRoot: join(top, "missions"),
          held: [{ qitemId: parked, summary: "Wait for the eval keys", blockedOn: "external:gate", continuation: null,
            missions: ["release"], slice: null, missionPath: join(top, "missions", "release"), slicePath: null, unresolved: null, missionsRootFallback: null }],
          next: [{ qitemId: next, summary: "pick up the work", missions: ["release"], slice: "01-work",
            missionPath: join(top, "missions", "release"), slicePath: join(top, "missions", "release", "slices", "01-work"), unresolved: null, missionsRootFallback: null }],
          heldTruncated: false, nextTruncated: false,
        });
        expect(JSON.stringify(answer)).not.toContain(done);
      });

      it("adds nothing for completed-only work, which never becomes current", async () => {
        await row("done", ["mission:release", "slice:01-work"]);
        const answer = await whoami();
        expect(answer.currentWork).toBeNull();
        expect(answer).not.toHaveProperty("heldAndPendingWork");
        expect(answer).not.toHaveProperty("currentWorkChoice");
      });

      it("resolves one mission name in two catalogued projects to two directories", async () => {
        temporaryWorkspace = fs.realpathSync(mkdtempSync(join(tmpdir(), "whoami-held-projects-")));
        writeFileSync(join(temporaryWorkspace, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
        for (const project of ["alpha", "beta"]) {
          mkdirSync(join(temporaryWorkspace, project, "work-items", "release"), { recursive: true });
          writeFileSync(join(temporaryWorkspace, project, "project.yaml"), `id: ${project}\nmissions:\n  root: work-items\n`);
          writeFileSync(join(temporaryWorkspace, project, "SPEC.md"), `---\nid: ${project}\n---\n`);
          writeFileSync(join(temporaryWorkspace, project, "work-items", "release", "SPEC.md"), "---\nid: release\n---\n");
        }
        const workspace = temporaryWorkspace;
        app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
          settingsStore: { resolveOne: (key) => ({ value: key === "workspace.catalog_path" ? join(workspace, "workspace.yaml") : workspace }) } });
        await row("blocked", ["project:alpha", "mission:release"]);
        await row("pending", ["project:beta", "mission:release"]);
        const work = (await whoami()).heldAndPendingWork!;
        expect(work.held[0]!.missionPath).toBe(join(workspace, "alpha", "work-items", "release"));
        expect(work.next[0]!.missionPath).toBe(join(workspace, "beta", "work-items", "release"));
      });

      // The project-tagged cases, composed with the shipped trace: whether the configured root standing in for a row's
      // project leaves the mission's identity open depends on whether another root could hold a same-named mission.
      const settings = (values: Record<string, string | undefined>) =>
        ({ resolveOne: (key: string) => ({ value: values[key] }) });
      const traceOf = (answer: Answer) => spawnSync("python3", [path.resolve(import.meta.dirname,
        "../assets/plugins/openrig-core/skills/refocusing/scripts/trace-to-root.py"), "--trees", "work", "--check", "--unresolved-work-advisory",
        "--work-basis", answer.currentWorkBasis, "--held-work", "-"], { encoding: "utf8", input: JSON.stringify(answer.heldAndPendingWork),
        env: { PATH: process.env.PATH, HOME: top, OPENRIG_WORKSPACE_ROOT: top } });
      const SHARED = "CONTEXT FROM HELD AND PENDING WORK — nothing is in progress";
      const PARTIAL = "does not settle one mission (a row's mission resolved only through a fallback missions root)";

      it("treats the configured root as the only root when no catalogue is configured: one shared trace", async () => {
        writeFileSync(join(top, "SPEC.md"), "---\nintent: the workspace\n---\n", "utf8");
        app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
          settingsStore: settings({ "workspace.root": top, "workspace.slices_root": join(top, "missions") }) });
        await row("blocked", ["project:solo", "mission:release"]);
        await row("pending", ["project:solo", "mission:release"]);
        const answer = await whoami();
        const work = answer.heldAndPendingWork!;
        for (const scoped of [...work.held, ...work.next]) {
          expect(scoped).toMatchObject({ missionPath: join(top, "missions", "release"), unresolved: null, missionsRootFallback: null });
        }
        const traced = traceOf(answer);
        expect(traced.status, traced.stdout + traced.stderr).toBe(0);
        expect(traced.stdout).toContain(`${SHARED}, and every held and pending row (1 held, 1 pending) resolves to this mission`);
        expect(traced.stdout).not.toContain("FALLBACK MISSIONS ROOT");
      });

      it("keeps a row's mission partial when the catalogue lists other projects and not the row's", async () => {
        mkdirSync(join(top, "alpha"));
        writeFileSync(join(top, "alpha", "project.yaml"), "id: alpha\n");
        writeFileSync(join(top, "alpha", "SPEC.md"), "---\nid: alpha\n---\n");
        writeFileSync(join(top, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n");
        app = buildApp({ eventBus: bus, queueRepo, inboxHandler: inbox, outboxHandler: outbox,
          settingsStore: settings({ "workspace.root": top, "workspace.slices_root": join(top, "missions") }) });
        await row("blocked", ["project:ghost", "mission:release"]);
        const answer = await whoami();
        const reason = "project:ghost is not in the project catalogue; used configured root";
        expect(answer.heldAndPendingWork!.held[0]).toMatchObject({ missionPath: join(top, "missions", "release"), unresolved: null,
          missionsRootFallback: reason });
        const traced = traceOf(answer);
        expect(traced.status, traced.stdout + traced.stderr).toBe(0);
        expect(traced.stdout).toContain(PARTIAL);
        expect(traced.stdout).toContain(`RESOLVED ONLY THROUGH A FALLBACK MISSIONS ROOT: ${reason}`);
        expect(traced.stdout).not.toContain(SHARED);
      });

      it("keeps a row's mission partial when the catalogue can't be read", async () => {
        // This harness's catalogue path is the missions folder itself, which can't be read as a catalogue.
        await row("blocked", ["project:ghost", "mission:release"]);
        const answer = await whoami();
        const reason = "project:ghost could not be used because the workspace catalog is unavailable; used configured root";
        expect(answer.heldAndPendingWork!.held[0]).toMatchObject({ missionPath: join(top, "missions", "release"), unresolved: null,
          missionsRootFallback: reason });
        const traced = traceOf(answer);
        expect(traced.status, traced.stdout + traced.stderr).toBe(0);
        expect(traced.stdout).toContain(PARTIAL);
        expect(traced.stdout).not.toContain(SHARED);
      });

      it("adds nothing beside in-progress work, which keeps today's answer", async () => {
        await row("blocked", ["mission:release"]);
        const claimed = await row("in-progress", ["mission:release", "slice:01-work"]);
        const answer = await whoami();
        expect((answer.currentWork as { workNodePath: string }).workNodePath).toBe(join(top, "missions", "release", "slices", "01-work"));
        expect(answer).not.toHaveProperty("heldAndPendingWork");
        expect(claimed).toBeTruthy();
      });
    });

    it("GET /api/queue/whoami returns 400 without session query param", async () => {
      const res = await app.request("/api/queue/whoami");
      expect(res.status).toBe(400);
    });

    it("GET /api/queue/whoami returns 400 for a recentLimit that is not a number", async () => {
      const res = await app.request("/api/queue/whoami?session=bob@r&recentLimit=abc");
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "recentLimit must be a number" });
      // Everything parseInt reads keeps working as before, clamped by whoami.
      for (const value of ["5", "1.5", "2x", "-1"]) {
        const ok = await app.request(`/api/queue/whoami?session=bob@r&recentLimit=${value}`);
        expect(ok.status, value).toBe(200);
      }
    });
  });

  describe("R1 SSE route — live GET reaches the SSE handler (not shadowed by /:qitemId)", () => {
    // Live GET tests per QA finding: HEAD comparison was inadequate because
    // dynamic route shadowing (/:qitemId catching `sse` and `watch` as ids)
    // returns 404 with `qitem_not_found` instead of the SSE handler.
    // Real GET that asserts content-type: text/event-stream proves the
    // SSE handler is reached. We cancel the response body to release the
    // long-lived stream.

    it("GET /api/queue/sse returns 200 + content-type: text/event-stream (handler reached)", async () => {
      const res = await app.request("/api/queue/sse");
      try {
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
      } finally {
        await res.body?.cancel();
      }
    });

    it("GET /api/queue/watch returns 200 + content-type: text/event-stream (handler reached)", async () => {
      const res = await app.request("/api/queue/watch");
      try {
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
      } finally {
        await res.body?.cancel();
      }
    });

    it("GET /api/queue/sse does NOT return qitem_not_found (route-order regression guard)", async () => {
      const res = await app.request("/api/queue/sse");
      try {
        // If /:qitemId catches `sse` as an id, it returns 404 JSON with
        // {"error":"qitem_not_found"}. This must never happen.
        expect(res.status).not.toBe(404);
        const ct = res.headers.get("content-type") ?? "";
        expect(ct).not.toContain("application/json");
      } finally {
        await res.body?.cancel();
      }
    });
  });
});
