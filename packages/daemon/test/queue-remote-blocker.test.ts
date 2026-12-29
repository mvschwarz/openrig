// A park whose blocker is an item on another registered host: `host:<hostId>/<qitemId>`. The park is checked against
// that host's item through the existing host read (an unknown host, a missing item or a closed one is refused; a host
// that can't be reached parks with its state unknown), and the stuck sweep's tick reads the item again, bounded, and
// resumes or rebinds the waiting row with the same rule a local blocker's close uses.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import type { HostRegistry, HostRegistryLoadResult } from "../src/domain/hosts/hosts-registry-reader.js";
import { runRemoteBlockerPass } from "../src/domain/remote-blocker.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const REGISTRY: HostRegistry = {
  hosts: [
    { id: "far", transport: "http", url: "http://far.test" },
    { id: "near", transport: "http", url: "http://near.test" },
  ],
};
const NO_BINDINGS = { version: 1 as const, bindings: {} };
const INTERVAL = 300;

type Daemon = { db: Database.Database; bus: EventBus; repo: QueueRepository; app: Hono };

function makeDaemon(fetchImpl?: typeof fetch): Daemon {
  const db = createAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true });
  repo.attachOutbox(new OutboxHandler(db));
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("eventBus", bus);
    set("queueRepo", repo);
    set("db", db);
    set("hostRegistryLoader", () => registry());
    set("hostBindingsLoader", () => NO_BINDINGS);
    if (fetchImpl) set("remoteFetchImpl", fetchImpl);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return { db, bus, repo, app };
}

let far: Daemon;
let near: Daemon;
let home: Daemon;
let calls: string[];
let down: Set<string>;
/** Runs before the remote answers, once (a write that lands between the read and the apply). */
let beforeAnswer: (() => void) | null;
/** Answers in place of the remote daemon (`real` is its own answer). */
let respond: ((u: URL, real: () => Promise<Response>) => Promise<Response>) | null;
/** What this daemon's host registry reads. */
let registry: () => HostRegistryLoadResult;
let clock: number;

const spyFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = new URL(String(url));
  calls.push(u.href);
  if (down.has(u.hostname)) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  const hook = beforeAnswer;
  beforeAnswer = null;
  hook?.();
  const real = async () => (u.hostname === "far.test" ? far : near).app.request(`${u.pathname}${u.search}`, init);
  return respond ? respond(u, real) : real();
}) as typeof fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  calls = [];
  down = new Set();
  beforeAnswer = null;
  respond = null;
  registry = () => ({ ok: true, registry: REGISTRY });
  clock = Date.parse("2026-12-14T00:00:00.000Z");
  setSelfHostId("home");
  far = makeDaemon();
  near = makeDaemon();
  home = makeDaemon(spyFetch);
});
afterEach(() => {
  vi.useRealTimers();
  setSelfHostId(null);
  for (const d of [far, near, home]) d.db.close();
});

async function post(app: Hono, path: string, body: Record<string, unknown>, session = "worker@rig", headers: Record<string, string> = {}) {
  const response = await app.request(path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": session, ...headers }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

/** An item on another daemon, claimed by its owner. */
async function remoteItem(on: Daemon = far, destinationSession = "builder@rig"): Promise<string> {
  const row = await on.repo.create({ sourceSession: "orch@rig", destinationSession, body: "upstream work", nudge: false });
  on.repo.claim({ qitemId: row.qitemId, destinationSession });
  return row.qitemId;
}
function closeRemote(id: string, on: Daemon = far): void {
  on.repo.update({ qitemId: id, actorSession: "builder@rig", state: "done", closureReason: "no-follow-on" });
}
async function waiter(): Promise<string> {
  const row = await home.repo.create({ sourceSession: "orch@rig", destinationSession: "worker@rig", body: "waits on far", nudge: false });
  home.repo.claim({ qitemId: row.qitemId, destinationSession: "worker@rig" });
  return row.qitemId;
}
const park = (id: string, blockedOn: string, extra: Record<string, unknown> = {}) =>
  post(home.app, `/api/queue/${id}/update`, { state: "blocked", blockedOn, transitionNote: "parked", ...extra });
/** A park written straight to the repository (no remote read), for the pass's own tests. */
function parkDirect(id: string, blockedOn: string, extra: { wakeAfterSeconds?: number; wakeWatchdogId?: string } = {}) {
  home.repo.update({ qitemId: id, actorSession: "worker@rig", state: "blocked", blockedOn, transitionNote: "parked", ...extra });
}
const pass = (over: Partial<Parameters<typeof runRemoteBlockerPass>[0]> = {}) => runRemoteBlockerPass({
  repo: home.repo, loadRegistry: () => registry(), loadBindings: () => NO_BINDINGS,
  fetchImpl: spyFetch, selfHostId: "home", now: () => clock, random: () => 0.5, intervalSeconds: INTERVAL, ...over,
});
const advisory = (body: Record<string, any>, code: string) => (body.advisories ?? []).find((a: { code?: string }) => a.code === code);
const notes = (id: string) => (home.db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id")
  .all(id) as Array<{ transition_note: string | null }>).map((r) => r.transition_note);
const transitionCount = (id: string) => (home.db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ?").get(id) as { n: number }).n;
const wakeIntents = (id: string) => (home.db.prepare("SELECT outbox_id FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE 'wake-intent-blocker-%'")
  .all(id) as Array<{ outbox_id: string }>).length;
function watchdogFor(session: string): string {
  return new WatchdogJobsRepository(home.db).register({
    policy: "periodic-reminder", specYaml: `policy: periodic-reminder\ntarget:\n  session: "${session}"\nmessage: "check far"\n`,
    targetSession: session, intervalSeconds: 600, registeredBySession: session,
  }).jobId;
}

describe("a park on host:<host>/<id> (the reference and the park check)", () => {
  it("parks on host:far/<live id> with no blocker_no_local_item advisory and blocker.remote.state in-progress", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    const { status, body } = await park(id, `host:far/${upstream}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(advisory(body, "blocker_no_local_item")).toBeUndefined();
    expect(body.waiting.blocker.remote).toMatchObject({ hostId: "far", qitemId: upstream, status: "observed", state: "in-progress" });
    expect(body.waiting.blocker).toMatchObject({ state: "in-progress", owner: "builder@rig" });
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`]);
  });

  it("refuses host:nowhere/<id> with blocker_host_unknown and writes nothing", async () => {
    const id = await waiter();
    const { status, body } = await park(id, "host:nowhere/qitem-x");
    expect(status).toBeGreaterThanOrEqual(400);
    expect(body).toMatchObject({ error: "blocker_host_unknown", rejectedBlocker: "host:nowhere/qitem-x", blockerHost: "nowhere" });
    expect(body.message).toContain("far");
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    expect(calls).toEqual([]);
  });

  it("refuses host:<self>/<id> with blocker_host_is_self", async () => {
    const local = await home.repo.create({ sourceSession: "orch@rig", destinationSession: "dev@rig", body: "here", nudge: false });
    const id = await waiter();
    const { status, body } = await park(id, `host:home/${local.qitemId}`);
    expect(status).toBeGreaterThanOrEqual(400);
    expect(body).toMatchObject({ error: "blocker_host_is_self", rejectedBlocker: `host:home/${local.qitemId}`, blockerHost: "home" });
    expect(body.message).toContain(local.qitemId);
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    expect(calls).toEqual([]);
  });

  it("refuses host:<an entry whose hostId is this daemon>/<id> with blocker_host_is_self", async () => {
    registry = () => ({ ok: true, registry: { hosts: [...REGISTRY.hosts, { id: "homebox", transport: "http", url: "http://homebox.test", hostId: "home" }] } });
    const local = await home.repo.create({ sourceSession: "orch@rig", destinationSession: "dev@rig", body: "here", nudge: false });
    const id = await waiter();
    const { status, body } = await park(id, `host:homebox/${local.qitemId}`);
    expect(status).toBeGreaterThanOrEqual(400);
    expect(body).toMatchObject({ error: "blocker_host_is_self", rejectedBlocker: `host:homebox/${local.qitemId}`, blockerHost: "homebox" });
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    expect(calls).toEqual([]);
  });

  it("remote 404 → blocker_not_found {rejectedBlocker, blockerHost}", async () => {
    const id = await waiter();
    const { status, body } = await park(id, "host:far/qitem-gone");
    expect(status).toBeGreaterThanOrEqual(400);
    expect(body).toMatchObject({ error: "blocker_not_found", rejectedBlocker: "host:far/qitem-gone", blockerHost: "far" });
    expect(body).not.toHaveProperty("blockedOn");
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    // A create that starts parked on it is refused too, and no row is made.
    const before = (home.db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    const created = await post(home.app, "/api/queue/create", { sourceSession: "orch@rig", destinationSession: "worker@rig",
      body: "starts parked", blockedOn: "host:far/qitem-gone", nudge: false }, "orch@rig");
    expect(created.body).toMatchObject({ error: "blocker_not_found", blockerHost: "far" });
    expect((home.db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n).toBe(before);
  });

  it("remote done / canceled → blocker_not_live with blockerState", async () => {
    const done = await remoteItem();
    closeRemote(done);
    const canceled = await remoteItem();
    far.db.prepare("UPDATE queue_items SET state = 'canceled' WHERE qitem_id = ?").run(canceled);
    const id = await waiter();
    for (const [ref, state] of [[done, "done"], [canceled, "canceled"]] as const) {
      const { status, body } = await park(id, `host:far/${ref}`);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(body).toMatchObject({ error: "blocker_not_live", rejectedBlocker: `host:far/${ref}`, blockerState: state, blockerHost: "far" });
    }
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
  });

  it("remote answer with hubQitemId → blocker_not_found", async () => {
    const aliased = await far.repo.create({ sourceSession: "orch@rig", destinationSession: "builder@rig", body: "hub-tagged",
      tags: ["network-hub-item:qitem-hub-1"], nudge: false });
    const id = await waiter();
    const { body } = await park(id, "host:far/qitem-hub-1");
    expect(body).toMatchObject({ error: "blocker_not_found", rejectedBlocker: "host:far/qitem-hub-1", blockerHost: "far" });
    expect(aliased.qitemId).not.toBe("qitem-hub-1");
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
  });

  it("unreachable at park → parked, advisory remote_blocker_state_unknown failureClass unreachable, remote.status unknown", async () => {
    down.add("far.test");
    const id = await waiter();
    const { status, body } = await park(id, "host:far/qitem-somewhere");
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "blocked", blockedOn: "host:far/qitem-somewhere" });
    const unknown = advisory(body, "remote_blocker_state_unknown");
    expect(unknown).toMatchObject({ blockerHost: "far", failureClass: "unreachable" });
    expect(unknown.message).toContain(`${INTERVAL}`);
    expect(unknown.message).toMatch(/backstop: none/);
    expect(body.waiting.blocker.remote).toMatchObject({ status: "unknown", reason: "unreachable", state: null });
    expect(body.waiting.blocker).toMatchObject({ state: null, owner: null });
  });

  it("auth-failed (401) or a 5xx at park → parked, its state unknown with that failureClass", async () => {
    for (const [status, failureClass] of [[401, "auth-failed"], [500, "remote-error"]] as const) {
      respond = async () => json({ error: "refused" }, status);
      const { status: code, body } = await park(await waiter(), "host:far/qitem-somewhere");
      expect(code).toBe(200);
      expect(body).toMatchObject({ state: "blocked", blockedOn: "host:far/qitem-somewhere" });
      expect(advisory(body, "remote_blocker_state_unknown")).toMatchObject({ blockerHost: "far", failureClass });
      expect(body.waiting.blocker.remote).toMatchObject({ status: "unknown", reason: failureClass, state: null });
    }
  });

  it("a pull or ssh host, or an unreadable registry → parked with its state unknown (host-unresolved) and the wake asked for", async () => {
    const withUnsupported = () => ({ ok: true as const, registry: { hosts: [...REGISTRY.hosts,
      { id: "pulled", transport: "http" as const, url: "http://pulled.test", queue_delivery: "pull" as const },
      { id: "shell", transport: "ssh" as const, target: "shell.test" }] } });
    const unreadable = () => ({ ok: false as const, error: "hosts.yaml: hosts[0].url: required" });
    for (const [loader, hostId] of [[withUnsupported, "pulled"], [withUnsupported, "shell"], [unreadable, "far"]] as const) {
      registry = loader;
      const id = await waiter();
      const { status, body } = await park(id, `host:${hostId}/qitem-x`, { wakeAfterSeconds: 1800 });
      expect(status).toBe(200);
      expect(body).toMatchObject({ state: "blocked", blockedOn: `host:${hostId}/qitem-x`, backstopArmed: true });
      const unknown = advisory(body, "remote_blocker_state_unknown");
      expect(unknown).toMatchObject({ blockerHost: hostId, failureClass: "host-unresolved" });
      expect(unknown.message).toMatch(/backstop: armed/);
      expect(body.waiting.blocker.remote).toMatchObject({ status: "unknown", reason: "host-unresolved", state: null });
    }
    expect(calls).toEqual([]);
  });

  it("no host registry at all → blocker_host_unknown, as before", async () => {
    registry = () => ({ ok: false, error: "host registry not found", missing: true });
    const id = await waiter();
    expect((await park(id, "host:far/qitem-x")).body).toMatchObject({ error: "blocker_host_unknown", blockerHost: "far" });
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    expect(calls).toEqual([]);
  });

  it("a host: value that isn't host:<host>/<id> parks as a legacy gate name, unread, with blocker_no_local_item naming the reference form", async () => {
    const id = await waiter();
    const { status, body } = await park(id, "host:far");
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "blocked", blockedOn: "host:far" });
    expect(body.backstopArmed).toBeUndefined();
    const advisory = (body.advisories as Array<{ code: string; message: string }>).find((a) => a.code === "blocker_no_local_item");
    expect(advisory?.message).toContain("host:<host>/<qitem-id>");
    expect(calls).toEqual([]);
  });

  it("a same-id create retry after the remote item closed gets its stored row back; a new create on it is refused", async () => {
    const upstream = await remoteItem();
    const qitemId = "qitem-20261214000000-retry001";
    const create = (id?: string) => post(home.app, "/api/queue/create", { ...(id ? { qitemId: id } : {}), sourceSession: "orch@rig",
      destinationSession: "worker@rig", body: "starts parked", blockedOn: `host:far/${upstream}`, nudge: false }, "orch@rig");
    expect((await create(qitemId)).body).toMatchObject({ qitemId, state: "blocked", blockedOn: `host:far/${upstream}`, backstopArmed: false });
    closeRemote(upstream);
    const retry = await create(qitemId);
    expect(retry.status).toBeLessThan(400);
    expect(retry.body).toMatchObject({ qitemId, state: "blocked", blockedOn: `host:far/${upstream}`, parkWarning: { code: "qitem_park_not_confirmed" } });
    expect((home.db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE qitem_id = ?").get(qitemId) as { n: number }).n).toBe(1);
    expect((await create()).body).toMatchObject({ error: "blocker_not_live", blockerState: "done", blockerHost: "far" });
  });

  it("a same-id create retry naming a host: blocker that can't be reached gets the stored park back, with no unknown-state advisory about a blocker it doesn't wait on", async () => {
    const local = await home.repo.create({ sourceSession: "orch@rig", destinationSession: "dev@rig", body: "here", nudge: false });
    const qitemId = "qitem-20261214000000-retry002";
    const create = (blockedOn: string) => post(home.app, "/api/queue/create", { qitemId, sourceSession: "orch@rig",
      destinationSession: "worker@rig", body: "starts parked", blockedOn, nudge: false }, "orch@rig");
    expect((await create(local.qitemId)).body).toMatchObject({ qitemId, state: "blocked", blockedOn: local.qitemId });
    down.add("far.test");
    const retry = await create("host:far/qitem-somewhere");
    expect(retry.status).toBeLessThan(400);
    expect(retry.body).toMatchObject({ qitemId, state: "blocked", blockedOn: local.qitemId, parkWarning: { code: "qitem_park_not_confirmed" } });
    expect(advisory(retry.body, "remote_blocker_state_unknown")).toBeUndefined();
  });

  it("the park's own read is bounded at 3 s, inside a writer's 5 s: a host that never answers gives the park back with its state unknown", async () => {
    // A fetch that honours its abort signal and never answers on its own.
    const hangs = (async (_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
    })) as typeof fetch;
    const slow = makeDaemon(hangs);
    try {
      const row = await slow.repo.create({ sourceSession: "orch@rig", destinationSession: "worker@rig", body: "waits on far", nudge: false });
      slow.repo.claim({ qitemId: row.qitemId, destinationSession: "worker@rig" });
      vi.useFakeTimers();
      let reply: { status: number; body: Record<string, any> } | undefined;
      const running = post(slow.app, `/api/queue/${row.qitemId}/update`, { state: "blocked", blockedOn: "host:far/qitem-slow", transitionNote: "parked" })
        .then((r) => { reply = r; });
      await vi.advanceTimersByTimeAsync(2_900);
      expect(reply).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      expect(reply).toMatchObject({ status: 200, body: { state: "blocked", blockedOn: "host:far/qitem-slow" } });
      expect(advisory(reply!.body, "remote_blocker_state_unknown")).toMatchObject({ blockerHost: "far", failureClass: "unreachable" });
      await running;
    } finally {
      await vi.advanceTimersByTimeAsync(5_000);
      slow.db.close();
    }
  });

  it("a re-park with no blockedOn that restores a claimed row's host: blocker reads it: closed → blocker_not_live, nothing written", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    expect((await park(id, `host:far/${upstream}`)).status).toBe(200);
    home.repo.claim({ qitemId: id, destinationSession: "worker@rig" });
    closeRemote(upstream);
    calls = [];
    const { status, body } = await post(home.app, `/api/queue/${id}/update`, { state: "blocked", transitionNote: "parked again" });
    expect(status).toBeGreaterThanOrEqual(400);
    expect(body).toMatchObject({ error: "blocker_not_live", rejectedBlocker: `host:far/${upstream}`, blockerState: "done", blockerHost: "far" });
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`]);
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
  });

  it("a re-park with no blockedOn whose row is parked on another blocker while the host: one is read → 409 qitem_state_changed, the later park stays", async () => {
    const upstream = await remoteItem();
    const other = await home.repo.create({ qitemId: "qitem-other", sourceSession: "orch@rig", destinationSession: "dev@rig", body: "local", nudge: false });
    const id = await waiter();
    expect((await park(id, `host:far/${upstream}`)).status).toBe(200);
    home.repo.claim({ qitemId: id, destinationSession: "worker@rig" });
    beforeAnswer = () => parkDirect(id, other.qitemId);
    const { status, body } = await post(home.app, `/api/queue/${id}/update`, { state: "blocked", transitionNote: "parked again" });
    expect(status).toBe(409);
    expect(body).toMatchObject({ error: "qitem_state_changed" });
    expect(home.repo.getById(id, { waiting: false })).toMatchObject({ state: "blocked", blockedOn: "qitem-other" });
    expect(notes(id).at(-1)).toBe("parked");
  });

  // The newer park is on the same reference, so only its transition tells it from the one that was there before the read.
  it.each([["with no blockedOn", false], ["naming the same blocker", true]] as const)(
    "a delayed re-park %s, whose row was parked again while the host was read → 409 qitem_state_changed, the newer park keeps its timer", async (_case, named) => {
      const upstream = await remoteItem();
      const id = await waiter();
      const ref = `host:far/${upstream}`;
      parkDirect(id, ref);
      beforeAnswer = () => parkDirect(id, ref, { wakeAfterSeconds: 60 });
      const { status, body } = await post(home.app, `/api/queue/${id}/update`,
        { state: "blocked", transitionNote: "the older request", wakeAfterSeconds: 1800, ...(named ? { blockedOn: ref } : {}) });
      expect(status).toBe(409);
      expect(body).toMatchObject({ error: "qitem_state_changed" });
      expect(notes(id).at(-1)).toBe("parked");
      const timer = home.repo.getParkWakeStatus(id)!;
      expect(timer).toMatchObject({ kind: "timer", live: true });
      expect(new WatchdogJobsRepository(home.db).getById(timer.ref)).toMatchObject({ intervalSeconds: 60 });
    });

  it("a park naming a host: blocker on a row that was only claimed again while the host was read still parks", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    beforeAnswer = () => { home.repo.claim({ qitemId: id, destinationSession: "worker@rig" }); };
    const { status, body } = await park(id, `host:far/${upstream}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
  });

  // A runtime switch that commits while the blocker is read retires the occupant that asked: its write is refused.
  const retire = (seat: string) => {
    home.db.pragma("foreign_keys = OFF"); // the switch's node row doesn't matter here
    home.db.prepare(`INSERT INTO seat_runtime_switches (id, node_id, canonical_session, staging_session, predecessor_pane, successor_pane,
      predecessor_generation, successor_generation, from_runtime, to_runtime, phase, reason, plan_json, deadline_at, committed_at)
      VALUES ('sw1', 'node-1', ?, 'openrig-switch-sw1', '%0', '%5', 'gen-old', 'gen-new', 'codex', 'claude-code', 'finished', 'limit', '{}',
      '2026-12-14T03:00:00Z', '2026-12-14T00:00:01.000Z')`).run(seat);
    home.db.pragma("foreign_keys = ON");
  };
  const OLD = { "X-OpenRig-Occupant-Generation": "gen-old" };

  it("a park whose occupant is retired by a runtime switch while the host is read → 409 occupant_retired_by_switch, nothing written", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    const before = transitionCount(id);
    beforeAnswer = () => { retire("worker@rig"); };
    const { status, body } = await post(home.app, `/api/queue/${id}/update`,
      { state: "blocked", blockedOn: `host:far/${upstream}`, transitionNote: "parked" }, "worker@rig", OLD);
    expect(status).toBe(409);
    expect(body).toMatchObject({ error: "occupant_retired_by_switch" });
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    expect(transitionCount(id)).toBe(before);
  });

  it("a create that starts parked, whose occupant is retired by a runtime switch while the host is read → 409 occupant_retired_by_switch, no row", async () => {
    const upstream = await remoteItem();
    beforeAnswer = () => { retire("orch@rig"); };
    const { status, body } = await post(home.app, "/api/queue/create", { sourceSession: "orch@rig", destinationSession: "worker@rig",
      body: "starts parked", blockedOn: `host:far/${upstream}`, nudge: false }, "orch@rig", OLD);
    expect(status).toBe(409);
    expect(body).toMatchObject({ error: "occupant_retired_by_switch" });
    expect(home.db.prepare("SELECT COUNT(*) AS n FROM queue_items").get()).toEqual({ n: 0 });
  });

  it.each([["ssh", { id: "shell", transport: "ssh" as const, target: "shell.test" }],
    ["pull-only", { id: "shell", transport: "http" as const, url: "http://shell.test", queue_delivery: "pull" as const }]] as const)(
    "a park and a create on a host with an %s entry say OpenRig can't check the item from here, and how to end the wait", async (_case, entry) => {
      registry = () => ({ ok: true, registry: { hosts: [...REGISTRY.hosts, entry] } as HostRegistry });
      const id = await waiter();
      const parked = (await park(id, "host:shell/qitem-x")).body;
      const created = (await post(home.app, "/api/queue/create", { sourceSession: "orch@rig", destinationSession: "worker@rig",
        body: "starts parked", blockedOn: "host:shell/qitem-x", nudge: false }, "orch@rig")).body;
      for (const row of [parked, created]) {
        expect(row).toMatchObject({ state: "blocked", blockedOn: "host:shell/qitem-x" });
        for (const code of ["remote_blocker_state_unknown", "park_without_wake"]) {
          const { message } = advisory(row, code);
          expect(message).toContain("OpenRig can't check");
          expect(message).toContain("from here until");
          expect(message).toContain(`rig queue resolve ${row.qitemId} --decision`);
          expect(message).not.toContain("when that item closes");
        }
      }
    });

  it("a wait on another host's item is ended by resolve, whose refusal names host: with the other gates", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    const contract = new MissionControlWriteContract({ db: home.db, eventBus: home.bus, queueRepo: home.repo,
      actionLog: new MissionControlActionLog(home.db) });
    await contract.act({ verb: "resolve", qitemId: id, actorSession: "worker@rig", decision: "far finished it by hand", notify: false });
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    await expect(contract.act({ verb: "resolve", qitemId: id, actorSession: "worker@rig", decision: "again", notify: false }))
      .rejects.toThrow("external:, fold:, auth: or host: gate");
  });
});

describe("the daemon's check of host: blockers on the stuck-sweep tick", () => {
  it("pass: remote done → waiter pending, note auto-unparked …host:far/…, one wake intent, generated timer retired", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`, { wakeAfterSeconds: 1800 });
    const timer = home.repo.getParkWakeStatus(id);
    expect(timer).toMatchObject({ kind: "timer", live: true });
    closeRemote(upstream);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
    expect(notes(id).at(-1)).toBe(`auto-unparked: blocker host:far/${upstream} reached terminal state 'done'`);
    expect(wakeIntents(id)).toBe(1);
    expect(new WatchdogJobsRepository(home.db).getById(timer!.ref)?.state).not.toBe("active");
  });

  it("pass: remote canceled also releases", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    far.db.prepare("UPDATE queue_items SET state = 'canceled' WHERE qitem_id = ?").run(upstream);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
    expect(notes(id).at(-1)).toBe(`auto-unparked: blocker host:far/${upstream} reached terminal state 'canceled'`);
  });

  it("pass: handed-off to one live successor of another owner → blocked_on host:far/<succ>, custody-moved note, --wake-after timer still live", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`, { wakeAfterSeconds: 1800 });
    const timer = home.repo.getParkWakeStatus(id)!;
    const { created } = await far.repo.handoff({ qitemId: upstream, fromSession: "builder@rig", toSession: "dev@rig", nudge: false });
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${created.qitemId}` });
    expect(notes(id).at(-1)).toBe(`blocker custody moved from host:far/${upstream} to host:far/${created.qitemId}`);
    expect(home.repo.getParkWakeStatus(id)).toMatchObject({ kind: "timer", ref: timer.ref, live: true });
    expect(wakeIntents(id)).toBe(0);
  });

  it("pass: handed-off to a successor on far held by a session named like the waiter's owner → rebind to host:far/<succ> (another host's seat)", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    const { created } = await far.repo.handoff({ qitemId: upstream, fromSession: "builder@rig", toSession: "worker@rig", nudge: false });
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${created.qitemId}` });
    expect(notes(id).at(-1)).toBe(`blocker custody moved from host:far/${upstream} to host:far/${created.qitemId}`);
    expect(wakeIntents(id)).toBe(0);
  });

  it("pass: cross-host successor on this host → rebind to the bare local id", async () => {
    const upstream = await remoteItem();
    const successor = await home.repo.create({ qitemId: "qitem-20261214000000-succ0001", sourceSession: "builder@rig",
      destinationSession: "dev@rig", body: "carried on here", chainOfRecord: [upstream], nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    far.db.prepare(`UPDATE queue_items SET state = 'handed-off', handed_off_to = 'dev@rig', closure_reason = 'handed_off_to',
      closure_target = ? WHERE qitem_id = ?`).run(`${successor.qitemId}@home`, upstream);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: successor.qitemId });
    // From here the local close of that row resumes it.
    home.repo.claim({ qitemId: successor.qitemId, destinationSession: "dev@rig" });
    home.repo.update({ qitemId: successor.qitemId, actorSession: "dev@rig", state: "done", closureReason: "no-follow-on" });
    expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
  });

  it("pass: remote in-progress → no write, observation updated", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    const before = transitionCount(id);
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "unchecked", checkedAt: null });
    await pass();
    expect(transitionCount(id)).toBe(before);
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "observed", state: "in-progress",
      lastObservedState: "in-progress", checkedAt: new Date(clock).toISOString() });
  });

  it("pass: a handed-off answer that doesn't say which row the handoff made keeps the wait, its state unknown", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    const { created } = await far.repo.handoff({ qitemId: upstream, fromSession: "builder@rig", toSession: "dev@rig", nudge: false });
    const before = transitionCount(id);
    // An older daemon without the successor face, and one whose successor lookup failed.
    const strips = [(b: Record<string, unknown>) => { delete b.successors; delete b.successorNote; },
      (b: Record<string, unknown>) => { b.successors = []; b.successorNote = "Its successor couldn't be looked up; the closure target is as recorded."; }];
    for (const strip of strips) {
      respond = async (_u, real) => { const b = await (await real()).json() as Record<string, unknown>; strip(b); return json(b); };
      await pass();
      expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
      expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "remote-error", state: null });
    }
    expect(transitionCount(id)).toBe(before);
    expect(wakeIntents(id)).toBe(0);
    respond = null;
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${created.qitemId}` });
  });

  it("pass: handed off to another registered host → waits on host:<that host>/<id> once that host's row descends from the item", async () => {
    const upstream = await remoteItem();
    await near.repo.create({ qitemId: "qitem-20261214000000-onnear01", sourceSession: "builder@rig", destinationSession: "dev@rig",
      body: "carried on near", chainOfRecord: [upstream], nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    far.db.prepare(`UPDATE queue_items SET state = 'handed-off', handed_off_to = 'dev@rig', closure_reason = 'handed_off_to',
      closure_target = ? WHERE qitem_id = ?`).run("qitem-20261214000000-onnear01@near", upstream);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: "host:near/qitem-20261214000000-onnear01" });
    expect(notes(id).at(-1)).toBe(`blocker custody moved from host:far/${upstream} to host:near/qitem-20261214000000-onnear01`);
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`, "http://near.test/api/queue/qitem-20261214000000-onnear01"]);
    expect(wakeIntents(id)).toBe(0);
  });

  it.each(["done", "canceled", "failed", "denied"] as const)(
    "pass: handed off to another registered host whose row descends from the item but is %s there → release, not moved", async (closed) => {
      const upstream = await remoteItem();
      const succ = `qitem-20261214000000-${{ done: "closeddn", canceled: "closedcx", failed: "closedfl", denied: "closeddy" }[closed]}`;
      await near.repo.create({ qitemId: succ, sourceSession: "builder@rig", destinationSession: "dev@rig", body: "carried on near",
        chainOfRecord: [upstream], nudge: false });
      near.db.prepare("UPDATE queue_items SET state = ? WHERE qitem_id = ?").run(closed, succ);
      const id = await waiter();
      parkDirect(id, `host:far/${upstream}`);
      far.db.prepare(`UPDATE queue_items SET state = 'handed-off', handed_off_to = 'dev@rig', closure_reason = 'handed_off_to',
        closure_target = ? WHERE qitem_id = ?`).run(`${succ}@near`, upstream);
      await pass();
      expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
      expect(notes(id).at(-1)).toBe(`auto-unparked: blocker host:far/${upstream} reached terminal state 'handed-off'`);
      expect(calls).toEqual([`http://far.test/api/queue/${upstream}`, `http://near.test/api/queue/${succ}`]);
    });

  it("pass: handed off to another registered host whose row descends from the item and was handed off again there → waits on it there, then on its successor", async () => {
    const upstream = await remoteItem();
    const succ = "qitem-20261214000000-closedho";
    await near.repo.create({ qitemId: succ, sourceSession: "builder@rig", destinationSession: "dev@rig", body: "carried on near",
      chainOfRecord: [upstream], nudge: false });
    near.repo.claim({ qitemId: succ, destinationSession: "dev@rig" });
    const { created } = await near.repo.handoff({ qitemId: succ, fromSession: "dev@rig", toSession: "ops@rig", nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    far.db.prepare(`UPDATE queue_items SET state = 'handed-off', handed_off_to = 'dev@rig', closure_reason = 'handed_off_to',
      closure_target = ? WHERE qitem_id = ?`).run(`${succ}@near`, upstream);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:near/${succ}` });
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`, `http://near.test/api/queue/${succ}`]);
    calls = [];
    clock += INTERVAL * 1000;
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:near/${created.qitemId}` });
    expect(calls).toEqual([`http://near.test/api/queue/${succ}`]);
  });

  // Reconciliation closes the copy a finished transfer left behind as superseded by the same id on the destination host.
  const transferAway = (on: Daemon, qitemId: string) => on.db.prepare(`UPDATE queue_items SET state = 'canceled', closure_reason = 'superseded',
    closure_target = ? WHERE qitem_id = ?`).run(`${qitemId}@elsewhere`, qitemId);

  it("pass: handed off on the same host to a successor that was handed off again → waits on it there, then on its successor", async () => {
    const upstream = await remoteItem();
    const { created: first } = await far.repo.handoff({ qitemId: upstream, fromSession: "builder@rig", toSession: "dev@rig", nudge: false });
    far.repo.claim({ qitemId: first.qitemId, destinationSession: "dev@rig" });
    const { created: second } = await far.repo.handoff({ qitemId: first.qitemId, fromSession: "dev@rig", toSession: "ops@rig", nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${first.qitemId}` });
    clock += INTERVAL * 1000;
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${second.qitemId}` });
    expect(wakeIntents(id)).toBe(0);
  });

  // Its host's face gives a successor's state, not why it closed: the wait moves to it, and the next check reads that row.
  it.each([["transferred to another host by a finished queue transfer → the wait stays there, its state unknown", true],
    ["canceled → release once that is read", false]] as const)(
    "pass: handed off on the same host to a successor that was %s", async (_case, transferred) => {
      const upstream = await remoteItem();
      const { created: successor } = await far.repo.handoff({ qitemId: upstream, fromSession: "builder@rig", toSession: "dev@rig", nudge: false });
      if (transferred) transferAway(far, successor.qitemId);
      else far.repo.update({ qitemId: successor.qitemId, actorSession: "dev@rig", state: "canceled", transitionNote: "not needed" });
      const id = await waiter();
      parkDirect(id, `host:far/${upstream}`);
      await pass();
      expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${successor.qitemId}` });
      clock += INTERVAL * 1000;
      await pass();
      if (!transferred) return void expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
      expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${successor.qitemId}` });
      expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "host-unresolved" });
      expect(wakeIntents(id)).toBe(0);
    });

  it.each([["still open", false], ["handed off again from there", true]] as const)(
    "pass: handed off on the same host to a successor that a destination fallback moved to another session, %s → waits on it there", async (_case, again) => {
      const upstream = await remoteItem();
      const { created: successor } = await far.repo.handoff({ qitemId: upstream, fromSession: "builder@rig", toSession: "gone@rig", nudge: false });
      far.repo.routeToFallback(successor.qitemId, "dev@rig", "gone@rig is unreachable");
      if (again) {
        far.repo.claim({ qitemId: successor.qitemId, destinationSession: "dev@rig" });
        await far.repo.handoff({ qitemId: successor.qitemId, fromSession: "dev@rig", toSession: "ops@rig", nudge: false });
      }
      const id = await waiter();
      parkDirect(id, `host:far/${upstream}`);
      await pass();
      expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${successor.qitemId}` });
      expect(wakeIntents(id)).toBe(0);
    });

  it("pass: a successor on this host that was handed off again here, and whose own successor a destination fallback moved → rebind to that row", async () => {
    const upstream = await remoteItem();
    const first = await home.repo.create({ sourceSession: "builder@rig", destinationSession: "dev@rig", body: "carried on here",
      chainOfRecord: [upstream], nudge: false });
    home.repo.claim({ qitemId: first.qitemId, destinationSession: "dev@rig" });
    const { created: second } = await home.repo.handoff({ qitemId: first.qitemId, fromSession: "dev@rig", toSession: "gone@rig", nudge: false });
    home.repo.routeToFallback(second.qitemId, "ops@rig", "gone@rig is unreachable");
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, `${first.qitemId}@home`);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: second.qitemId });
  });

  it("pass: a successor on this host that was handed off again here → rebind to the row it was handed to", async () => {
    const upstream = await remoteItem();
    const first = await home.repo.create({ sourceSession: "builder@rig", destinationSession: "dev@rig", body: "carried on here",
      chainOfRecord: [upstream], nudge: false });
    home.repo.claim({ qitemId: first.qitemId, destinationSession: "dev@rig" });
    const { created: second } = await home.repo.handoff({ qitemId: first.qitemId, fromSession: "dev@rig", toSession: "ops@rig", nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, `${first.qitemId}@home`);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: second.qitemId });
    expect(wakeIntents(id)).toBe(0);
  });

  it("pass: a successor on this host that was handed off again to another registered host → waits on host:<that host>/<id>", async () => {
    const upstream = await remoteItem();
    const first = await home.repo.create({ sourceSession: "builder@rig", destinationSession: "dev@rig", body: "carried on here",
      chainOfRecord: [upstream], nudge: false });
    const next = "qitem-20261214000000-onnear02";
    await near.repo.create({ qitemId: next, sourceSession: "dev@rig", destinationSession: "ops@rig", body: "carried on near",
      chainOfRecord: [upstream, first.qitemId], nudge: false });
    home.db.prepare(`UPDATE queue_items SET state = 'handed-off', handed_off_to = 'ops@rig', closure_reason = 'handed_off_to',
      closure_target = ? WHERE qitem_id = ?`).run(`${next}@near`, first.qitemId);
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, `${first.qitemId}@home`);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:near/${next}` });
  });

  it("pass: a successor on this host that is held for a transfer to another host → the wait stays on host:far/<id>", async () => {
    const upstream = await remoteItem();
    const successor = await home.repo.create({ sourceSession: "builder@rig", destinationSession: "dev@rig", body: "carried on here",
      chainOfRecord: [upstream], nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, `${successor.qitemId}@home`);
    const unfenced = home.repo.transferFence.bind(home.repo);
    let held = true;
    vi.spyOn(home.repo, "transferFence").mockImplementation((qitemId: string) => held && qitemId === successor.qitemId
      ? { fenced: true as const, destinationHostId: "near", archiveDigest: "d".repeat(64), reconciledAt: null } : unfenced(qitemId));
    const before = transitionCount(id);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(transitionCount(id)).toBe(before);
    held = false;
    clock += INTERVAL * 1000;
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: successor.qitemId });
  });

  it.each([["the item", (b: Record<string, any>) => { b.state = "archived"; }],
    ["its handoff's successor", (b: Record<string, any>) => { b.successors[0].state = "archived"; }]] as const)(
    "pass: a state this daemon doesn't know for %s → the wait stays, its state unknown (remote-error)", async (_case, change) => {
      const upstream = await remoteItem();
      const id = await waiter();
      parkDirect(id, `host:far/${upstream}`);
      await far.repo.handoff({ qitemId: upstream, fromSession: "builder@rig", toSession: "dev@rig", nudge: false });
      respond = async (_u, real) => { const b = await (await real()).json() as Record<string, any>; change(b); return json(b); };
      const before = transitionCount(id);
      await pass();
      expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
      expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "remote-error", state: null });
      expect(transitionCount(id)).toBe(before);
    });

  it("pass: the item was transferred to another host by a finished queue transfer → the wait stays, its state unknown", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    transferAway(far, upstream);
    const before = transitionCount(id);
    await pass();
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "host-unresolved", state: null });
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(transitionCount(id)).toBe(before);
  });

  it("pass: the onward host's successor was transferred away by a finished queue transfer → the wait stays, its state unknown", async () => {
    const upstream = await remoteItem();
    const succ = "qitem-20261214000000-movedoff";
    await near.repo.create({ qitemId: succ, sourceSession: "builder@rig", destinationSession: "dev@rig", body: "carried on near",
      chainOfRecord: [upstream], nudge: false });
    transferAway(near, succ);
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, `${succ}@near`);
    const before = transitionCount(id);
    await pass();
    expectWaitKept(id, upstream, before);
  });

  it("pass: an item superseded by another item (not a transfer) still releases", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    far.db.prepare("UPDATE queue_items SET state = 'canceled', closure_reason = 'superseded', closure_target = 'qitem-other' WHERE qitem_id = ?").run(upstream);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
  });

  it("pass: grouping the rows that wait on one item doesn't copy the group for each row", async () => {
    const upstream = await remoteItem();
    const rows = 2_000;
    const insert = home.db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, blocked_on, body)
      VALUES (?, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z', 'orch@rig', 'worker@rig', 'blocked', ?, 'waits')`);
    home.db.transaction(() => { for (let i = 0; i < rows; i++) insert.run(`qitem-many-${i}`, `host:far/${upstream}`); })();
    // Every copy of a group iterates it: count the ids iterated while the pass groups its rows (it reads nothing here).
    let iterated = 0;
    const iterate = Array.prototype[Symbol.iterator];
    Array.prototype[Symbol.iterator] = function (this: unknown[]) {
      if (typeof this[0] === "string" && this[0].startsWith("qitem-many-")) iterated += this.length;
      return iterate.call(this);
    } as typeof iterate;
    try { await pass({ maxReads: 0 }); } finally { Array.prototype[Symbol.iterator] = iterate; }
    expect(iterated).toBeLessThanOrEqual(rows);
  });

  it("pass: handed off to a host that isn't registered → release", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    far.db.prepare(`UPDATE queue_items SET state = 'handed-off', handed_off_to = 'dev@rig', closure_reason = 'handed_off_to',
      closure_target = ? WHERE qitem_id = ?`).run("qitem-20261214000000-nowhere1@nowhere", upstream);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
    expect(notes(id).at(-1)).toBe(`auto-unparked: blocker host:far/${upstream} reached terminal state 'handed-off'`);
  });

  it("pass: a successor on this host that is closed, or held by the waiter's owner → release", async () => {
    for (const [owner, closed] of [["dev@rig", true], ["worker@rig", false]] as const) {
      const upstream = await remoteItem();
      const successor = await home.repo.create({ sourceSession: "builder@rig", destinationSession: owner, body: "carried on here",
        chainOfRecord: [upstream], nudge: false });
      if (closed) {
        home.repo.claim({ qitemId: successor.qitemId, destinationSession: owner });
        home.repo.update({ qitemId: successor.qitemId, actorSession: owner, state: "done", closureReason: "no-follow-on" });
      }
      const id = await waiter();
      parkDirect(id, `host:far/${upstream}`);
      far.db.prepare(`UPDATE queue_items SET state = 'handed-off', handed_off_to = ?, closure_reason = 'handed_off_to',
        closure_target = ? WHERE qitem_id = ?`).run(owner, `${successor.qitemId}@home`, upstream);
      await pass();
      expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
      expect(notes(id).at(-1)).toBe(`auto-unparked: blocker host:far/${upstream} reached terminal state 'handed-off'`);
    }
  });

  // The host in a handoff's closure target (`<id>@<host>`) is a name from the producing daemon's registry. A row here only
  // counts as its successor when it descends from the item (its chain of record ends with the item's id), whatever name
  // the producer used; a name in this daemon's registry is followed only to a row there that descends from the item.
  const handOffFar = (upstream: string, target: string) => far.db.prepare(`UPDATE queue_items SET state = 'handed-off',
    handed_off_to = 'dev@rig', closure_reason = 'handed_off_to', closure_target = ? WHERE qitem_id = ?`).run(target, upstream);

  /** The waiter's wait stays on host:far/<upstream>, its state unknown (host-unresolved), with nothing written. */
  const expectWaitKept = (id: string, upstream: string, before: number) => {
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "host-unresolved", state: null });
    expect(transitionCount(id)).toBe(before);
    expect(wakeIntents(id)).toBe(0);
  };

  // This daemon's 'near' has no such row, or has one with that id that doesn't come from the item.
  it.each([["has no row with that id", false], ["has a row with that id that doesn't come from the item", true]] as const)(
    "pass: the producer's 'near' is another machine than this daemon's 'near', which %s → the wait stays, its state unknown", async (_case, unrelated) => {
      const upstream = await remoteItem();
      const succ = "qitem-20261214000000-samename";
      if (unrelated) await near.repo.create({ qitemId: succ, sourceSession: "builder@rig", destinationSession: "dev@rig", body: "other work", nudge: false });
      const id = await waiter();
      parkDirect(id, `host:far/${upstream}`);
      handOffFar(upstream, `${succ}@near`);
      const before = transitionCount(id);
      await pass();
      expectWaitKept(id, upstream, before);
      expect(calls).toEqual([`http://far.test/api/queue/${upstream}`, `http://near.test/api/queue/${succ}`]);
    });

  // A name for this daemon (its own id, or an entry of its registry with its hostId) is the producer's name too.
  it.each([["its own id (home), with no row here", "home", false], ["an alias of it (homebox), with no row here", "homebox", false],
    ["its own id (home), with a live row of that id here that doesn't come from the item", "home", true]] as const)(
    "pass: handed off to %s → the wait stays, its state unknown, not released", async (_case, name, liveRow) => {
      registry = () => ({ ok: true, registry: { hosts: [...REGISTRY.hosts, { id: "homebox", transport: "http", url: "http://homebox.test", hostId: "home" }] } });
      const upstream = await remoteItem();
      const succ = "qitem-20261214000000-selfname";
      if (liveRow) await home.repo.create({ qitemId: succ, sourceSession: "builder@rig", destinationSession: "dev@rig", body: "other work", nudge: false });
      const id = await waiter();
      parkDirect(id, `host:far/${upstream}`);
      handOffFar(upstream, `${succ}@${name}`);
      const before = transitionCount(id);
      await pass();
      expectWaitKept(id, upstream, before);
      expect(calls).toEqual([`http://far.test/api/queue/${upstream}`]);
    });

  it("pass: a successor here that a destination fallback moved to another session still descends from the item → rebind to it", async () => {
    const upstream = await remoteItem();
    // The handoff went to gone@rig; this daemon's destination fallback put the successor with dev@rig instead.
    const successor = await home.repo.create({ qitemId: "qitem-20261214000000-fellback", sourceSession: "builder@rig",
      destinationSession: "dev@rig", body: "carried on here", chainOfRecord: [upstream, "fallback-from:gone@rig"], nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    far.db.prepare(`UPDATE queue_items SET state = 'handed-off', handed_off_to = 'gone@rig', closure_reason = 'handed_off_to',
      closure_target = ? WHERE qitem_id = ?`).run(`${successor.qitemId}@near`, upstream);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: successor.qitemId });
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`]);
  });

  it("pass: the onward host's row came from the item through the producer's relay to itself (pushed:<host>:<id>) → waits on it there", async () => {
    const upstream = await remoteItem();
    const succ = "qitem-20261214000000-relayed1";
    await near.repo.create({ qitemId: succ, sourceSession: "builder@rig", destinationSession: "dev@rig", body: "carried on near",
      chainOfRecord: [`pushed:far:${upstream}`], nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, `${succ}@near`);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:near/${succ}` });
  });

  it("pass: the producer's 'near' is this daemon (the row here descends from the item) → rebind to the bare local id, near not read", async () => {
    const upstream = await remoteItem();
    const successor = await home.repo.create({ qitemId: "qitem-20261214000000-nearisme", sourceSession: "builder@rig",
      destinationSession: "dev@rig", body: "carried on here", chainOfRecord: [upstream], nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, `${successor.qitemId}@near`);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: successor.qitemId });
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`]);
  });

  it("pass: handed off to an alias of this daemon (homebox, hostId home) with a live successor here → rebind to it, not released", async () => {
    registry = () => ({ ok: true, registry: { hosts: [...REGISTRY.hosts, { id: "homebox", transport: "http", url: "http://homebox.test", hostId: "home" }] } });
    const upstream = await remoteItem();
    const successor = await home.repo.create({ qitemId: "qitem-20261214000000-viaalias", sourceSession: "builder@rig",
      destinationSession: "dev@rig", body: "carried on here", chainOfRecord: [upstream], nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, `${successor.qitemId}@homebox`);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: successor.qitemId });
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`]);
    home.repo.claim({ qitemId: successor.qitemId, destinationSession: "dev@rig" });
    home.repo.update({ qitemId: successor.qitemId, actorSession: "dev@rig", state: "done", closureReason: "no-follow-on" });
    expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
  });

  it("pass: handed off to an ssh host → the wait stays, its state unknown (host-unresolved), the host not read", async () => {
    registry = () => ({ ok: true, registry: { hosts: [...REGISTRY.hosts, { id: "shell", transport: "ssh" as const, target: "shell.test" }] } });
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, "qitem-20261214000000-onward01@shell");
    const before = transitionCount(id);
    await pass();
    expectWaitKept(id, upstream, before);
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`]);
  });

  it("pass: this daemon's registry unreadable when the onward host is looked up → the wait stays, its state unknown (host-unresolved)", async () => {
    const upstream = await remoteItem();
    // near has the successor: only the unreadable registry keeps it from being followed.
    await near.repo.create({ qitemId: "qitem-20261214000000-onward02", sourceSession: "builder@rig", destinationSession: "dev@rig",
      body: "carried on near", chainOfRecord: [upstream], nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, "qitem-20261214000000-onward02@near");
    const before = transitionCount(id);
    // Read once for far (the item), then for the onward host: unreadable from the second read.
    let readsOfRegistry = 0;
    registry = () => (++readsOfRegistry > 1 ? { ok: false as const, error: "hosts.yaml: hosts[0].url: required" } : { ok: true as const, registry: REGISTRY });
    await pass();
    expectWaitKept(id, upstream, before);
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`]);
    expect(readsOfRegistry).toBe(2);
  });

  it("pass: the onward host's row can't be read (unreachable) → the wait stays, its state unknown, not followed", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, "qitem-20261214000000-ondown01@near");
    down.add("near.test");
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "unreachable", state: null });
  });

  it("pass: an onward host that can't be reached is not read again in the pass, and backs off", async () => {
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const upstream = await remoteItem();
      const id = await waiter();
      parkDirect(id, `host:far/${upstream}`);
      handOffFar(upstream, `qitem-20261214000000-ondown0${n}@near`);
      ids.push(upstream);
    }
    down.add("near.test");
    await pass();
    expect(calls.filter((url) => url.startsWith("http://near.test"))).toHaveLength(1);
    expect(calls.filter((url) => url.startsWith("http://far.test"))).toHaveLength(2);
    // Still backing off at the next tick: far is read again, near isn't.
    calls = [];
    down.clear();
    clock += INTERVAL * 1000;
    await pass();
    expect(calls.sort()).toEqual(ids.map((u) => `http://far.test/api/queue/${u}`).sort());
  });

  it("pass: the onward host is the item's own host and can't be reached on that read → that host backs off", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, "qitem-20261214000000-samehost@far");
    // far answers the item's read, then can't be reached on the onward read.
    const farDropsAfterFirst = (async (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).hostname === "far.test" && calls.length > 0) down.add("far.test");
      return spyFetch(url, init);
    }) as typeof fetch;
    await pass({ fetchImpl: farDropsAfterFirst });
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`, "http://far.test/api/queue/qitem-20261214000000-samehost"]);
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "unreachable", state: null });
    expect(home.repo.remoteBlockerHostBackoff.has("far")).toBe(true);
  });

  it("pass: the onward host's read counts toward the pass's reads", async () => {
    for (const n of [1, 2]) {
      const upstream = await remoteItem();
      parkDirect(await waiter(), `host:far/${upstream}`);
      handOffFar(upstream, `qitem-20261214000000-onbudg0${n}@near`);
    }
    await pass({ maxReads: 2 });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatch(/^http:\/\/far\.test\//);
    expect(calls[1]).toMatch(/^http:\/\/near\.test\/api\/queue\/qitem-20261214000000-onbudg0/);
  });

  it("pass: the item's read takes the pass's last read → the onward host isn't read past the limit, and the reference is read first on the next pass", async () => {
    const [first, second] = [await remoteItem(), await remoteItem()].sort((a, b) => `host:far/${a}`.localeCompare(`host:far/${b}`));
    const live = await waiter();
    parkDirect(live, `host:far/${first}`);
    const id = await waiter();
    parkDirect(id, `host:far/${second}`);
    const succ = "qitem-20261214000000-onbudlim";
    await near.repo.create({ qitemId: succ, sourceSession: "builder@rig", destinationSession: "dev@rig", body: "carried on near",
      chainOfRecord: [second], nudge: false });
    handOffFar(second, `${succ}@near`);
    await pass({ maxReads: 2 });
    expect(calls).toEqual([`http://far.test/api/queue/${first}`, `http://far.test/api/queue/${second}`]);
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${second}` });
    calls = [];
    clock += INTERVAL * 1000;
    await pass({ maxReads: 2 });
    expect(calls).toEqual([`http://far.test/api/queue/${second}`, `http://near.test/api/queue/${succ}`]);
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:near/${succ}` });
  });

  it("pass: an onward host that never answers is given up on at the pass deadline; the wait stays, unreachable", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    handOffFar(upstream, "qitem-20261214000000-onhang01@near");
    vi.useFakeTimers();
    const nearHangs = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.hostname !== "near.test") return spyFetch(url, init);
      calls.push(u.href);
      return new Promise<Response>(() => {});
    }) as typeof fetch;
    let settled = false;
    const running = pass({ fetchImpl: nearHangs, deadlineMs: 2_000 }).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await running;
    expect(settled).toBe(true);
    expect(calls).toEqual([`http://far.test/api/queue/${upstream}`, "http://near.test/api/queue/qitem-20261214000000-onhang01"]);
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "unreachable", state: null });
    expect(home.repo.remoteBlockerHostBackoff.has("near")).toBe(true);
  });

  it("pass: the item gone from its host (404) keeps the wait, reason missing", async () => {
    const id = await waiter();
    parkDirect(id, "host:far/qitem-gone");
    const before = transitionCount(id);
    await pass();
    expect(calls).toEqual(["http://far.test/api/queue/qitem-gone"]);
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: "host:far/qitem-gone" });
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "missing", state: null });
    expect(transitionCount(id)).toBe(before);
    expect(wakeIntents(id)).toBe(0);
  });

  it("more than 1000 rows waiting on a live item don't keep another row's closed blocker from being read", async () => {
    const live = await remoteItem();
    const onNear = await remoteItem(near);
    for (let i = 0; i < 1000; i++) parkDirect(await waiter(), `host:far/${live}`);
    const id = await waiter();
    parkDirect(id, `host:near/${onNear}`);
    closeRemote(onNear, near);
    await pass();
    expect(calls).toEqual(expect.arrayContaining([`http://near.test/api/queue/${onNear}`]));
    expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
  }, 120_000);

  it("60 refs, 3 rows sharing one ref → exactly 50 GETs, the shared ref read once", async () => {
    const shared = "host:far/qitem-a-shared";
    for (let i = 0; i < 3; i++) parkDirect(await waiter(), shared);
    for (let i = 0; i < 59; i++) parkDirect(await waiter(), `host:far/qitem-c4a-${i}`);
    await pass();
    expect(calls).toHaveLength(50);
    expect(calls.filter((url) => url.endsWith("/qitem-a-shared"))).toHaveLength(1);
    // The next pass reads the refs this one left first.
    const first = new Set(calls);
    calls = [];
    clock += INTERVAL * 1000;
    await pass();
    expect(calls).toHaveLength(50);
    expect(new Set(calls.slice(0, 10)).size).toBe(10);
    expect(calls.slice(0, 10).filter((url) => first.has(url))).toEqual([]);
  });

  it("first ECONNREFUSED on far stops far for the pass; host near still read", async () => {
    const onNear = await remoteItem(near);
    parkDirect(await waiter(), "host:far/qitem-a");
    parkDirect(await waiter(), "host:far/qitem-b");
    parkDirect(await waiter(), `host:near/${onNear}`);
    down.add("far.test");
    await pass();
    expect(calls.filter((url) => url.startsWith("http://far.test"))).toHaveLength(1);
    expect(calls.filter((url) => url.startsWith("http://near.test"))).toEqual([`http://near.test/api/queue/${onNear}`]);
  });

  it("backoff: far skipped at clock+interval, read at clock+2·interval; URL carries no waitSeconds/sender", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    down.add("far.test");
    await pass();
    expect(calls).toHaveLength(1);
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "unreachable",
      nextCheckAt: new Date(clock + 2 * INTERVAL * 1000).toISOString() });
    down.clear();
    clock += INTERVAL * 1000;
    await pass();
    expect(calls).toHaveLength(1);
    clock += INTERVAL * 1000;
    await pass();
    expect(calls).toHaveLength(2);
    expect(new URL(calls[1]!).search).toBe("");
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "observed", state: "in-progress" });
  });

  it("a fetch that never settles is aborted at the 60 s pass deadline; row stays blocked, unknown", async () => {
    const id = await waiter();
    parkDirect(id, "host:far/qitem-slow");
    vi.useFakeTimers();
    const hanging = (async () => new Promise<Response>(() => {})) as typeof fetch;
    let settled = false;
    const running = pass({ fetchImpl: hanging }).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(settled).toBe(true);
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: "host:far/qitem-slow" });
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "unreachable" });
  });

  it("one read is bounded at 5 s: far, which never answers, is given up on and near is still read in the same pass", async () => {
    const onNear = await remoteItem(near);
    const id = await waiter();
    parkDirect(id, "host:far/qitem-slow");
    parkDirect(await waiter(), `host:near/${onNear}`);
    vi.useFakeTimers();
    // A fetch on far that honours its abort signal and never answers on its own.
    const farHangs = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.hostname !== "far.test") return spyFetch(url, init);
      calls.push(u.href);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
    }) as typeof fetch;
    let settled = false;
    const running = pass({ fetchImpl: farHangs }).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(settled).toBe(true);
    await running;
    expect(calls).toEqual(["http://far.test/api/queue/qitem-slow", `http://near.test/api/queue/${onNear}`]);
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "unreachable" });
  });

  it("new QueueRepository over the same db → remote.reason unchecked; boot pass resumes a blocker closed while down", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    await park(id, `host:far/${upstream}`);
    expect(home.repo.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "observed" });
    closeRemote(upstream);
    const restarted = new QueueRepository(home.db, new EventBus(home.db), { validateRig: () => true });
    restarted.attachOutbox(new OutboxHandler(home.db));
    expect(restarted.getById(id)!.waiting!.blocker!.remote).toMatchObject({ status: "unknown", reason: "unchecked" });
    await pass({ repo: restarted });
    expect(restarted.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
  });
});

describe("idempotence: the waiting row is changed only while it still waits on the ref the pass read", () => {
  it("two passes over the same done answer → one release transition, one wake intent", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    closeRemote(upstream);
    await Promise.all([pass(), pass()]);
    expect(notes(id).filter((n) => n?.startsWith("auto-unparked:"))).toHaveLength(1);
    expect(wakeIntents(id)).toBe(1);
    await pass();
    expect(notes(id).filter((n) => n?.startsWith("auto-unparked:"))).toHaveLength(1);
  });

  it("spyFetch re-parks the row on qitem-other before answering → not resumed, blocked_on qitem-other", async () => {
    const upstream = await remoteItem();
    const other = await home.repo.create({ qitemId: "qitem-other", sourceSession: "orch@rig", destinationSession: "dev@rig", body: "local", nudge: false });
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    closeRemote(upstream);
    beforeAnswer = () => parkDirect(id, other.qitemId);
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: "qitem-other" });
    expect(notes(id).some((n) => n?.startsWith("auto-unparked:"))).toBe(false);
  });

  it("spyFetch claims the row before answering → stays in-progress, no transition added", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    closeRemote(upstream);
    let afterClaim = 0;
    beforeAnswer = () => { home.repo.claim({ qitemId: id, destinationSession: "worker@rig" }); afterClaim = transitionCount(id); };
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "in-progress", blockedOn: null });
    expect(transitionCount(id)).toBe(afterClaim);
    expect(wakeIntents(id)).toBe(0);
  });

  it("spyFetch hands the waiting row off before answering done → stays handed-off, no transition added", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    closeRemote(upstream);
    let afterHandoff = 0;
    beforeAnswer = () => {
      void home.repo.handoff({ qitemId: id, fromSession: "worker@rig", toSession: "dev@rig", nudge: false });
      afterHandoff = transitionCount(id);
    };
    await pass();
    // The handoff leaves blocked_on in place: only the state fence keeps the pass from setting the row back to pending.
    expect(home.repo.getById(id, { waiting: false })).toMatchObject({ state: "handed-off", blockedOn: `host:far/${upstream}` });
    expect(transitionCount(id)).toBe(afterHandoff);
    expect(wakeIntents(id)).toBe(0);
  });
});

describe("an answer ends only the park that was in place when it was read", () => {
  it("claimed and parked again on the same ref while the read was out → that later park stays; the next pass reads it for itself", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    closeRemote(upstream);
    let afterRepark = 0;
    beforeAnswer = () => {
      home.repo.claim({ qitemId: id, destinationSession: "worker@rig" });
      parkDirect(id, `host:far/${upstream}`);
      afterRepark = transitionCount(id);
    };
    await pass();
    expect(home.repo.getById(id, { waiting: false })).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(transitionCount(id)).toBe(afterRepark);
    expect(wakeIntents(id)).toBe(0);
    clock += INTERVAL * 1000;
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "pending", blockedOn: null });
  });

  it("a row held for a transfer to another host is left as it is when its blocker closes", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    parkDirect(id, `host:far/${upstream}`);
    closeRemote(upstream);
    const unfenced = home.repo.transferFence.bind(home.repo);
    vi.spyOn(home.repo, "transferFence").mockImplementation((qitemId: string) => qitemId === id
      ? { fenced: true as const, destinationHostId: "near", archiveDigest: "d".repeat(64), reconciledAt: null } : unfenced(qitemId));
    const before = transitionCount(id);
    await pass();
    expect(home.repo.getById(id, { waiting: false })).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}` });
    expect(transitionCount(id)).toBe(before);
    expect(wakeIntents(id)).toBe(0);
  });
});

describe("the backstop a host: park keeps", () => {
  it("park host:… --wake-after → backstopArmed true; --wake-watchdog → backstopArmed true; none → false + park_without_wake naming the daemon check", async () => {
    const upstream = await remoteItem();
    const timed = await park(await waiter(), `host:far/${upstream}`, { wakeAfterSeconds: 1800 });
    expect(timed.body).toMatchObject({ state: "blocked", backstopArmed: true });
    const watched = await park(await waiter(), `host:far/${upstream}`, { wakeWatchdogId: watchdogFor("worker@rig") });
    expect(watched.body).toMatchObject({ state: "blocked", backstopArmed: true });
    const bare = await park(await waiter(), `host:far/${upstream}`);
    expect(bare.body).toMatchObject({ state: "blocked", backstopArmed: false });
    const noWake = advisory(bare.body, "park_without_wake");
    expect(noWake.message).toContain("far");
    expect(noWake.message).toContain(`every ${INTERVAL}s`);
    expect(noWake.message).toContain(`rig queue resolve ${bare.body.qitemId} --decision`);
  });

  it("a create that starts parked on host:… with wakeAfterSeconds → backstopArmed true", async () => {
    const upstream = await remoteItem();
    const created = await post(home.app, "/api/queue/create", { sourceSession: "orch@rig", destinationSession: "worker@rig",
      body: "starts parked", blockedOn: `host:far/${upstream}`, wakeAfterSeconds: 1800, nudge: false }, "orch@rig");
    expect(created.body).toMatchObject({ state: "blocked", blockedOn: `host:far/${upstream}`, backstopArmed: true });
  });

  it("a create that starts parked on an ssh host's item with wakeAfterSeconds → parked, its state unknown, backstopArmed true", async () => {
    registry = () => ({ ok: true, registry: { hosts: [...REGISTRY.hosts, { id: "shell", transport: "ssh" as const, target: "shell.test" }] } });
    const created = await post(home.app, "/api/queue/create", { sourceSession: "orch@rig", destinationSession: "worker@rig",
      body: "starts parked", blockedOn: "host:shell/qitem-x", wakeAfterSeconds: 1800, nudge: false }, "orch@rig");
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ state: "blocked", blockedOn: "host:shell/qitem-x", backstopArmed: true });
    expect(advisory(created.body, "remote_blocker_state_unknown")).toMatchObject({ blockerHost: "shell", failureClass: "host-unresolved" });
  });

  it("a park on a local item carries no backstopArmed (only a host: park does)", async () => {
    const local = await home.repo.create({ sourceSession: "orch@rig", destinationSession: "dev@rig", body: "here", nudge: false });
    const parked = await park(await waiter(), local.qitemId);
    expect(parked.body).toMatchObject({ state: "blocked", blockedOn: local.qitemId });
    expect(parked.body).not.toHaveProperty("backstopArmed");
    const created = await post(home.app, "/api/queue/create", { sourceSession: "orch@rig", destinationSession: "worker@rig",
      body: "starts parked", blockedOn: local.qitemId, nudge: false }, "orch@rig");
    expect(created.body).toMatchObject({ state: "blocked", blockedOn: local.qitemId });
    expect(created.body).not.toHaveProperty("backstopArmed");
  });

  it("rebind keeps an attached --wake-watchdog as the current arm", async () => {
    const upstream = await remoteItem();
    const id = await waiter();
    const job = watchdogFor("worker@rig");
    parkDirect(id, `host:far/${upstream}`, { wakeWatchdogId: job });
    const { created } = await far.repo.handoff({ qitemId: upstream, fromSession: "builder@rig", toSession: "dev@rig", nudge: false });
    await pass();
    expect(home.repo.getById(id)).toMatchObject({ state: "blocked", blockedOn: `host:far/${created.qitemId}` });
    expect(home.repo.getParkWakeStatus(id)).toMatchObject({ kind: "watchdog", ref: job, live: true, phase: "armed" });
  });
});
