// The optional write check (queue.write_check) on the queue routes: off by default, one allow and one refuse per route,
// the checker's input holding the values the route writes, the synchronous comparison after the wait (snapshot and
// ledger), nested writes from the checker's own run, pull accept checked by the receiver, and the excluded routes.
// The checker is a fake runner (the route's `writeCheckRunner` seam) so a test can act while it "runs": a nested write is
// made the way a checker's own `rig` call reaches the daemon, from the environment the gate built for the run (the
// allow-listed variables and the run marker, no seat identity), never from this test runner's environment.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import type { HostRegistry, HostRegistryLoadResult } from "../src/domain/hosts/hosts-registry-reader.js";
import { pullPayloadDigest, type StagedPullPayload } from "../src/domain/queue-pull.js";
import { WRITE_CHECK_RUN_ENV, WRITE_CHECK_RUN_HEADER, type WriteCheckRunOptions, type WriteCheckRunner, type WriteCheckVerdict } from "../src/domain/write-check.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const CHECKER = '["/usr/local/bin/example-write-check"]';
const ALPHA = "alpha@example-rig";
const BETA = "beta@example-rig";
const GAMMA = "gamma@example-rig";
const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

interface Input { v: number; op: string; host: string; actor: { session: string | null; signed: boolean }; target: Record<string, unknown>;
  fields: Record<string, unknown>; nested: null | { by: string; depth: number }; forwardedFrom: unknown; truncation: unknown }
interface Call { argv: readonly string[]; input: Input; env: NodeJS.ProcessEnv }

type Decide = (input: Input, opts: WriteCheckRunOptions) => WriteCheckVerdict | Promise<WriteCheckVerdict>;

interface Daemon { db: Database.Database; repo: QueueRepository; app: Hono; calls: Call[]; setDecide(d: Decide): void; setting: { value: string } }

function makeDaemon(opts: { registry?: () => HostRegistryLoadResult; fetchImpl?: typeof fetch; context?: Record<string, unknown> } = {}): Daemon {
  const db = createAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  const calls: Call[] = [];
  let decide: Decide = () => ({ verdict: "allow" });
  const setting = { value: CHECKER };
  const runner: WriteCheckRunner = async (argv, json, runOpts) => {
    const input = JSON.parse(json) as Input;
    calls.push({ argv, input, env: runOpts.env });
    const verdict = await decide(input, runOpts);
    runOpts.onExit?.();
    return { verdict, exitCode: verdict.verdict === "allow" ? 0 : verdict.verdict === "refuse" ? 75 : 3, signal: null, ms: 1 };
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("db", db);
    set("eventBus", bus);
    set("queueRepo", repo);
    set("settingsStore", { resolveOne: (key: string) => ({ value: key === "queue.write_check" ? setting.value : "" }) });
    set("writeCheckRunner", runner);
    if (opts.registry) set("hostRegistryLoader", opts.registry);
    set("hostBindingsLoader", () => ({ version: 1, bindings: {} }));
    if (opts.fetchImpl) set("remoteFetchImpl", opts.fetchImpl);
    for (const [key, value] of Object.entries(opts.context ?? {})) set(key, value);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return { db, repo, app, calls, setting, setDecide: (d) => { decide = d; } };
}

const post = (d: Daemon, url: string, body: unknown, headers: Record<string, string> = {}, env?: object) =>
  d.app.request(`/api/queue${url}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }, env);
const as = (session: string) => ({ "X-OpenRig-Session": session });

/** A nested `rig` write as a checker's run makes it: only the run's marker header, from the env the gate built, and no
 *  sender header (the run's env carries no seat identity). */
function nestedHeaders(runEnv: NodeJS.ProcessEnv): Record<string, string> {
  expect(runEnv).not.toHaveProperty("OPENRIG_SESSION_NAME");
  expect(runEnv).not.toHaveProperty("RIGGED_SESSION_NAME");
  expect(runEnv).not.toHaveProperty("TMUX_PANE");
  const marker = runEnv[WRITE_CHECK_RUN_ENV];
  expect(marker).toMatch(/^host-a:[0-9a-f]+:\d+$/);
  return { [WRITE_CHECK_RUN_HEADER]: marker! };
}

async function row(d: Daemon, over: Record<string, unknown> = {}) {
  return d.repo.create({ sourceSession: ALPHA, destinationSession: BETA, body: "the work", nudge: false, ...over } as never);
}
async function claimed(d: Daemon) {
  const item = await row(d);
  d.repo.claim({ qitemId: item.qitemId, destinationSession: BETA });
  return item;
}

let daemon: Daemon;
beforeEach(() => {
  setSelfHostId("host-a");
  daemon = makeDaemon();
});
afterEach(async () => {
  setSelfHostId(null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  daemon.db.close();
});

describe("off by default (test 1)", () => {
  it("no covered queue route runs the checker when the setting is unset", async () => {
    daemon.setting.value = "";
    const created = await post(daemon, "/create", { destinationSession: BETA, body: "b", nudge: false }, as(ALPHA));
    expect(created.status).toBe(201);
    const { qitemId } = await created.json() as { qitemId: string };
    expect((await post(daemon, `/${qitemId}/update`, { transitionNote: "a note" }, as(BETA))).status).toBe(200);
    expect((await post(daemon, `/${qitemId}/claim`, {}, as(BETA))).status).toBe(200);
    expect((await post(daemon, `/${qitemId}/unclaim`, {}, as(BETA))).status).toBe(200);
    const parked = await claimed(daemon);
    expect((await post(daemon, `/${parked.qitemId}/update`, { state: "blocked", blockedOn: "external:vendor-reply" }, as(BETA))).status).toBe(200);
    const closing = await claimed(daemon);
    expect((await post(daemon, `/${closing.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA))).status).toBe(200);
    expect((await post(daemon, `/${qitemId}/handoff`, { toSession: GAMMA, nudge: false }, as(BETA))).status).toBe(201);
    const other = await row(daemon);
    expect((await post(daemon, `/${other.qitemId}/handoff-and-complete`, { toSession: GAMMA, resolution: "done here", nudge: false }, as(BETA))).status).toBe(201);
    expect(daemon.calls).toEqual([]);
  });

  it("an invalid value is off, never run", async () => {
    daemon.setting.value = '["relative/checker"]';
    expect((await post(daemon, "/create", { destinationSession: BETA, body: "b", nudge: false }, as(ALPHA))).status).toBe(201);
    expect(daemon.calls).toEqual([]);
  });

  it("an unchecked answer is unchanged: no advisories are added", async () => {
    daemon.setting.value = "";
    const res = await post(daemon, "/create", { destinationSession: BETA, body: "b", nudge: false }, as(ALPHA));
    expect(await res.json()).not.toHaveProperty("advisories");
  });
});

describe("per route: allow and refuse (test 3)", () => {
  const refuse: Decide = () => ({ verdict: "refuse", reason: "not today" });

  it("create: allowed with the final values; refused writes nothing", async () => {
    const ok = await post(daemon, "/create", { destinationSession: BETA, body: "the body", summary: "one line", priority: "urgent", tags: ["project:example"], nudge: false }, as(ALPHA));
    expect(ok.status).toBe(201);
    expect(daemon.calls[0]!.input).toMatchObject({ v: 1, op: "queue.create", host: "host-a", actor: { session: ALPHA, signed: true },
      fields: { destination: BETA, body: "the body", summary: "one line", priority: "urgent", tags: ["project:example"], blockedOn: null, targetHost: null },
      nested: null, forwardedFrom: null, truncation: null });
    daemon.setDecide(refuse);
    const before = daemon.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number };
    const no = await post(daemon, "/create", { destinationSession: BETA, body: "again", nudge: false }, as(ALPHA));
    expect(no.status).toBe(409);
    expect(await no.json()).toMatchObject({ error: "write_check_refused", refusedBy: "host-a", op: "queue.create", reason: "not today",
      message: "refused by the write check on host-a: not today" });
    expect(daemon.db.prepare("SELECT COUNT(*) c FROM queue_items").get()).toEqual(before);
  });

  it("update (a note): allowed and refused", async () => {
    const item = await row(daemon);
    expect((await post(daemon, `/${item.qitemId}/update`, { transitionNote: "progress" }, as(BETA))).status).toBe(200);
    expect(daemon.calls.at(-1)!.input).toMatchObject({ op: "queue.update", target: { qitemId: item.qitemId, state: "pending" },
      fields: { path: "append", transitionNote: "progress" } });
    daemon.setDecide(refuse);
    const count = daemon.repo.listTransitions(item.qitemId).length;
    expect((await post(daemon, `/${item.qitemId}/update`, { transitionNote: "more" }, as(BETA))).status).toBe(409);
    expect(daemon.repo.listTransitions(item.qitemId).length).toBe(count);
  });

  it("block: the checker sees the previewed effective blocker; refused leaves the row", async () => {
    const item = await claimed(daemon);
    expect((await post(daemon, `/${item.qitemId}/update`, { state: "blocked", blockedOn: "external:vendor-reply" }, as(BETA))).status).toBe(200);
    expect(daemon.calls.at(-1)!.input.fields).toMatchObject({ path: "state", state: "blocked", blockedOn: "external:vendor-reply" });
    const other = await claimed(daemon);
    daemon.setDecide(refuse);
    expect((await post(daemon, `/${other.qitemId}/update`, { state: "blocked", blockedOn: "external:vendor-reply" }, as(BETA))).status).toBe(409);
    expect(daemon.repo.getById(other.qitemId)!.state).toBe("in-progress");
  });

  it("close: the checker sees the normalized closing resolution; refused leaves the row open", async () => {
    const item = await claimed(daemon);
    const res = await post(daemon, `/${item.qitemId}/update`, { state: "done", closureReason: "no-follow-on", resolution: "shipped it" }, as(BETA));
    expect(res.status).toBe(200);
    expect(daemon.calls.at(-1)!.input.fields).toMatchObject({ path: "state", state: "done", closureReason: "no-follow-on", resolution: "shipped it", blockedOn: null });
    const other = await claimed(daemon);
    daemon.setDecide(refuse);
    expect((await post(daemon, `/${other.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA))).status).toBe(409);
    expect(daemon.repo.getById(other.qitemId)!.state).toBe("in-progress");
  });

  it("claim and unclaim: allowed and refused", async () => {
    const item = await row(daemon);
    daemon.setDecide(refuse);
    expect((await post(daemon, `/${item.qitemId}/claim`, {}, as(BETA))).status).toBe(409);
    expect(daemon.repo.getById(item.qitemId)!.state).toBe("pending");
    daemon.setDecide(() => ({ verdict: "allow" }));
    expect((await post(daemon, `/${item.qitemId}/claim`, {}, as(BETA))).status).toBe(200);
    expect(daemon.calls.at(-1)!.input).toMatchObject({ op: "queue.claim", fields: { qitemId: item.qitemId, actor: BETA } });
    daemon.setDecide(refuse);
    expect((await post(daemon, `/${item.qitemId}/unclaim`, {}, as(BETA))).status).toBe(409);
    expect(daemon.repo.getById(item.qitemId)!.state).toBe("in-progress");
    daemon.setDecide(() => ({ verdict: "allow" }));
    expect((await post(daemon, `/${item.qitemId}/unclaim`, {}, as(BETA))).status).toBe(200);
    expect(daemon.calls.at(-1)!.input.op).toBe("queue.unclaim");
  });

  it("handoff and handoff-and-complete: allowed with the successor's values; refused writes nothing", async () => {
    const item = await row(daemon);
    expect((await post(daemon, `/${item.qitemId}/handoff`, { toSession: GAMMA, summary: "next step", nudge: false }, as(BETA))).status).toBe(201);
    expect(daemon.calls.at(-1)!.input).toMatchObject({ op: "queue.handoff", fields: { to: GAMMA, summary: "next step", body: "the work" } });
    const other = await row(daemon);
    expect((await post(daemon, `/${other.qitemId}/handoff-and-complete`, { toSession: GAMMA, resolution: "my part is done", nudge: false }, as(BETA))).status).toBe(201);
    expect(daemon.calls.at(-1)!.input).toMatchObject({ op: "queue.handoff_and_complete", fields: { to: GAMMA, resolution: "my part is done" } });
    daemon.setDecide(refuse);
    const third = await row(daemon);
    expect((await post(daemon, `/${third.qitemId}/handoff`, { toSession: GAMMA, nudge: false }, as(BETA))).status).toBe(409);
    expect((await post(daemon, `/${third.qitemId}/handoff-and-complete`, { toSession: GAMMA, nudge: false }, as(BETA))).status).toBe(409);
    expect(daemon.repo.getById(third.qitemId)!.state).toBe("pending");
  });

  it("a handoff without tags shows the checker the successor's tags (the source row's), not null", async () => {
    const item = await row(daemon, { tags: ["alpha", "beta"] });
    expect((await post(daemon, `/${item.qitemId}/handoff`, { toSession: GAMMA, nudge: false }, as(BETA))).status).toBe(201);
    expect(daemon.calls.at(-1)!.input).toMatchObject({ op: "queue.handoff", fields: { tags: ["alpha", "beta"] } });
  });

  it("a checker that fails open lets the write go, and the answer carries the advisory", async () => {
    daemon.setDecide(() => ({ verdict: "fail-open", message: "exited 3: policy file missing" }));
    const res = await post(daemon, "/create", { destinationSession: BETA, body: "b", nudge: false }, as(ALPHA));
    expect(res.status).toBe(201);
    expect((await res.json() as { advisories: unknown[] }).advisories).toContainEqual({ code: "write_check_failed_open", host: "host-a",
      message: "write check failed open on host-a: exited 3: policy file missing" });
  });
});

describe("update input (test 12)", () => {
  it("holds note, summary, evidenceRef, the blocker set, kept and cleared, and the closing resolution", async () => {
    const item = await claimed(daemon);
    await post(daemon, `/${item.qitemId}/update`, { state: "blocked", blockedOn: "external:vendor-reply", transitionNote: "waiting", summary: "waits on vendor", evidenceRef: "notes/vendor.md" }, as(BETA));
    expect(daemon.calls.at(-1)!.input.fields).toMatchObject({ transitionNote: "waiting", summary: "waits on vendor", evidenceRef: "notes/vendor.md", blockedOn: "external:vendor-reply" });
    // Re-park with no blocker named: the kept blocker.
    await post(daemon, `/${item.qitemId}/update`, { state: "blocked", transitionNote: "still waiting" }, as(BETA));
    expect(daemon.calls.at(-1)!.input.fields).toMatchObject({ blockedOn: "external:vendor-reply" });
    // Unblock: a clear the checker sees as null.
    await post(daemon, `/${item.qitemId}/update`, { state: "in-progress", transitionNote: "resumed" }, as(BETA));
    expect(daemon.calls.at(-1)!.input.fields).toMatchObject({ state: "in-progress", blockedOn: null });
    // A non-closing update with a resolution: the row's own resolution, unchanged.
    await post(daemon, `/${item.qitemId}/update`, { state: "blocked", blockedOn: "external:again", resolution: "ignored here" }, as(BETA));
    expect(daemon.calls.at(-1)!.input.fields).toMatchObject({ resolution: null });
    await post(daemon, `/${item.qitemId}/update`, { state: "in-progress", transitionNote: "resumed again" }, as(BETA));
    // The close: appended.
    await post(daemon, `/${item.qitemId}/update`, { state: "done", closureReason: "no-follow-on", resolution: "shipped" }, as(BETA));
    expect(daemon.calls.at(-1)!.input.fields).toMatchObject({ resolution: "shipped" });
    expect(daemon.repo.getById(item.qitemId)!.resolution).toBe("shipped");
  });
});

describe("update recheck and snapshot (tests 4, 11, 17)", () => {
  it("a state change while the checker runs is refused qitem_state_changed (test 4)", async () => {
    const item = await claimed(daemon);
    daemon.setDecide(() => { daemon.repo.update({ qitemId: item.qitemId, actorSession: BETA, state: "blocked", blockedOn: "external:other" }); return { verdict: "allow" }; });
    const res = await post(daemon, `/${item.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed" });
    expect(daemon.repo.getById(item.qitemId)!.state).toBe("blocked");
  });

  it("structural: nothing is awaited between the write target and repo.update (test 4)", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.resolve(here, "../src/routes/queue.ts"), "utf8");
    const start = source.indexOf('app.post("/:qitemId/update"');
    const handler = source.slice(start, source.indexOf("app.post(", start + 10));
    const block = handler.slice(handler.indexOf("const target = byIdWriteTarget(getRepo(c).db, qitemId, sender);"), handler.indexOf("getRepo(c).update({"));
    expect(block.length).toBeGreaterThan(100);
    expect(block).not.toMatch(/\bawait\b/);
    // The check itself sits before that block.
    expect(handler.indexOf("writeCheckGate(c, { op: \"queue.update\"")).toBeLessThan(handler.indexOf("const target = byIdWriteTarget(getRepo(c).db, qitemId, sender);"));
  });

  it("another writer's note during the wait is refused (11a, 17)", async () => {
    const item = await claimed(daemon);
    daemon.setDecide(() => { daemon.repo.update({ qitemId: item.qitemId, actorSession: GAMMA, transitionNote: "someone else" }); return { verdict: "allow" }; });
    const res = await post(daemon, `/${item.qitemId}/update`, { transitionNote: "mine" }, as(BETA));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed" });
  });

  it("a custody switch during the wait is refused (11c, test 5 for update)", async () => {
    const item = await claimed(daemon);
    daemon.setDecide(() => { daemon.repo.unclaim(item.qitemId, BETA, "manual"); return { verdict: "allow" }; });
    expect((await post(daemon, `/${item.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA))).status).toBe(409);
  });

  it("a changed effective value is refused (11d): the kept blocker changes underneath a re-park", async () => {
    const item = await claimed(daemon);
    daemon.repo.update({ qitemId: item.qitemId, actorSession: BETA, state: "blocked", blockedOn: "external:first" });
    daemon.setDecide(() => {
      // Same state, different kept blocker: the preview differs.
      daemon.db.prepare("UPDATE queue_items SET blocked_on = ? WHERE qitem_id = ?").run("external:second", item.qitemId);
      return { verdict: "allow" };
    });
    const res = await post(daemon, `/${item.qitemId}/update`, { state: "blocked", transitionNote: "re-park" }, as(BETA));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed" });
  });

  it("a change of write target during the wait is refused (11b)", async () => {
    const item = await row(daemon, { qitemId: "qitem-sender-1" });
    // The sender names its item; a receipt mapping it to another local row appears while the checker runs.
    const other = await row(daemon, { qitemId: "qitem-local-other" });
    daemon.setDecide(() => {
      daemon.db.prepare(`INSERT INTO queue_pull_receipts (sender_entry, sender_host_id, remote_qitem_id, local_qitem_id, digest, accepted_at)
        VALUES ('entry-b', 'host-b', ?, ?, 'digest', '2026-12-31T00:00:00.000Z')`).run(item.qitemId, other.qitemId);
      return { verdict: "allow" };
    });
    const res = await post(daemon, `/${item.qitemId}/update?sender=host-b`, { transitionNote: "note" }, as(BETA));
    expect([404, 409]).toContain(res.status);
    expect(daemon.repo.listTransitions(item.qitemId).some((t) => t.transitionNote === "note")).toBe(false);
    expect(daemon.repo.listTransitions(other.qitemId).some((t) => t.transitionNote === "note")).toBe(false);
  });

  it("the snapshot holds on a close and on a local park, not only a remote park (test 17)", async () => {
    const blocker = await row(daemon, { destinationSession: GAMMA });
    const parked = await claimed(daemon);
    daemon.setDecide(() => { daemon.repo.update({ qitemId: parked.qitemId, actorSession: GAMMA, transitionNote: "interloper" }); return { verdict: "allow" }; });
    expect((await post(daemon, `/${parked.qitemId}/update`, { state: "blocked", blockedOn: blocker.qitemId }, as(BETA))).status).toBe(409);
    expect((await post(daemon, `/${parked.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA))).status).toBe(409);
    expect(daemon.repo.getById(parked.qitemId)!.state).toBe("in-progress");
  });
});

describe("handoff and claim snapshots (tests 5, 11)", () => {
  it("a custody change during a handoff's check is refused by the new recheck (test 5)", async () => {
    const item = await row(daemon);
    daemon.setDecide(() => { daemon.repo.claim({ qitemId: item.qitemId, destinationSession: BETA }); return { verdict: "allow" }; });
    const res = await post(daemon, `/${item.qitemId}/handoff`, { toSession: GAMMA, nudge: false }, as(BETA));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed" });
    expect(daemon.repo.getById(item.qitemId)!.state).toBe("in-progress");
  });

  it("another writer's note during a claim's check is refused (11, claim)", async () => {
    const item = await row(daemon);
    daemon.setDecide(() => { daemon.repo.update({ qitemId: item.qitemId, actorSession: GAMMA, transitionNote: "meanwhile" }); return { verdict: "allow" }; });
    expect((await post(daemon, `/${item.qitemId}/claim`, {}, as(BETA))).status).toBe(409);
    expect(daemon.repo.getById(item.qitemId)!.state).toBe("pending");
  });

  it("a custody holder change during a claim's check is refused (11c, claim)", async () => {
    const item = await row(daemon);
    // The row is given to another seat while the checker runs, with no transition: the holder the checker was shown is gone.
    daemon.setDecide(() => { daemon.db.prepare("UPDATE queue_items SET destination_session = ? WHERE qitem_id = ?").run(GAMMA, item.qitemId); return { verdict: "allow" }; });
    const res = await post(daemon, `/${item.qitemId}/claim`, {}, as(BETA));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed", changedDuringWriteCheck: "its custody holder changed" });
    expect(daemon.repo.getById(item.qitemId)!.state).toBe("pending");
  });

  it("a changed effective value during a local handoff's check is refused (11d, handoff)", async () => {
    const item = await row(daemon);
    // The handoff names no body, so the successor's body is the row's: a change to it with no transition changes what was checked.
    daemon.setDecide(() => { daemon.db.prepare("UPDATE queue_items SET body = ? WHERE qitem_id = ?").run("rewritten meanwhile", item.qitemId); return { verdict: "allow" }; });
    const res = await post(daemon, `/${item.qitemId}/handoff`, { toSession: GAMMA, nudge: false }, as(BETA));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "qitem_state_changed", changedDuringWriteCheck: "the values checked changed" });
    expect(daemon.repo.getById(item.qitemId)!.state).toBe("pending");
  });

  it("a changed effective value during a park toward another host's blocker is refused by the snapshot (11d, update with readRow)", async () => {
    const far = makeDaemon();
    const upstream = await far.repo.create({ sourceSession: ALPHA, destinationSession: GAMMA, body: "upstream", nudge: false } as never);
    const registry: HostRegistry = { hosts: [{ id: "far", transport: "http", url: "http://far.test" }] };
    const home = makeDaemon({ registry: () => ({ ok: true, registry }),
      fetchImpl: (async (url: string | URL, init?: RequestInit) => far.app.request(new URL(String(url)).pathname, init)) as typeof fetch });
    try {
      const item = await home.repo.create({ sourceSession: ALPHA, destinationSession: BETA, body: "w", nudge: false } as never);
      home.repo.claim({ qitemId: item.qitemId, destinationSession: BETA });
      // A non-closing update keeps the row's own resolution, so the checker was shown it; it changes with no transition.
      home.setDecide(() => { home.db.prepare("UPDATE queue_items SET resolution = ? WHERE qitem_id = ?").run("changed meanwhile", item.qitemId); return { verdict: "allow" }; });
      const res = await home.app.request(`/api/queue/${item.qitemId}/update`, { method: "POST", headers: { "Content-Type": "application/json", ...as(BETA) },
        body: JSON.stringify({ state: "blocked", blockedOn: `host:far/${upstream.qitemId}` }) });
      expect(res.status).toBe(409);
      // The snapshot's own refusal (it names what changed), not the readRow guard's: the row wasn't parked before.
      expect(await res.json()).toMatchObject({ error: "qitem_state_changed", changedDuringWriteCheck: "the values checked changed" });
      expect(home.repo.getById(item.qitemId)!.state).toBe("in-progress");
    } finally { far.db.close(); home.db.close(); }
  });
});

describe("nested writes and the ledger (tests 7, 17, 19, 22; review condition 2)", () => {
  const nestedNote = (qitemId: string, opts: WriteCheckRunOptions, body: Record<string, unknown> = { actorSession: "checker@external", transitionNote: "checked by policy" }) =>
    post(daemon, `/${qitemId}/update`, body, nestedHeaders(opts.env));

  it("the checker's own nested note (a body-named actor) skips its check and doesn't refuse the outer write", async () => {
    const item = await claimed(daemon);
    let nested: Response | undefined;
    daemon.setDecide(async (_input, opts) => { nested = await nestedNote(item.qitemId, opts); return { verdict: "allow" }; });
    const res = await post(daemon, `/${item.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA));
    expect(nested!.status).toBe(200);
    expect(res.status).toBe(200);
    // One check only: the nested write was verified by its live token and skipped.
    expect(daemon.calls).toHaveLength(1);
    expect(daemon.repo.getById(item.qitemId)!.state).toBe("done");
    // Recorded as claimed (a body-named actor), never as a signed seat (test 22, condition 2).
    const note = daemon.repo.listTransitions(item.qitemId).find((t) => t.transitionNote === "checked by policy")!;
    expect(note.actorSession).toBe("checker@external");
    expect(note.identityProvenance).toBe("claimed:v1");
  });

  it("a nested write with no body-named actor is refused actor_required (test 22)", async () => {
    const item = await claimed(daemon);
    let nested: Response | undefined;
    daemon.setDecide(async (_input, opts) => { nested = await nestedNote(item.qitemId, opts, { transitionNote: "no actor" }); return { verdict: "allow" }; });
    expect((await post(daemon, `/${item.qitemId}/update`, { transitionNote: "outer" }, as(BETA))).status).toBe(200);
    expect(nested!.status).toBe(400);
    expect(await nested!.json()).toMatchObject({ error: "actor_required" });
  });

  it("(19a) a nested note plus another writer's edit during the wait is refused", async () => {
    const item = await claimed(daemon);
    daemon.setDecide(async (_input, opts) => {
      await nestedNote(item.qitemId, opts);
      daemon.repo.update({ qitemId: item.qitemId, actorSession: GAMMA, transitionNote: "unrelated writer" });
      return { verdict: "allow" };
    });
    expect((await post(daemon, `/${item.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA))).status).toBe(409);
  });

  it("(19b) the token is gone when the checker exits, and its nested note still counts through the ledger", async () => {
    const item = await claimed(daemon);
    let marker = "";
    daemon.setDecide(async (_input, opts) => {
      marker = opts.env[WRITE_CHECK_RUN_ENV]!;
      await nestedNote(item.qitemId, opts);
      opts.onExit?.(); // the checker exits before the outer comparison
      return { verdict: "allow" };
    });
    expect((await post(daemon, `/${item.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA))).status).toBe(200);
    // The same token reused after the run is checked, not skipped (test 15).
    const before = daemon.calls.length;
    const other = await claimed(daemon);
    const reuse = await post(daemon, `/${other.qitemId}/update`, { actorSession: "checker@external", transitionNote: "late" }, { [WRITE_CHECK_RUN_HEADER]: marker });
    expect(reuse.status).toBe(200);
    expect(daemon.calls.length).toBe(before + 1);
    expect(daemon.calls.at(-1)!.input.nested).toEqual({ by: "host-a", depth: 1 });
  });

  it("(19c) a nested STATE or summary change by the run itself refuses the outer write", async () => {
    const item = await claimed(daemon);
    daemon.setDecide(async (_input, opts) => {
      await nestedNote(item.qitemId, opts, { actorSession: "checker@external", transitionNote: "with summary", summary: "rewritten by checker" });
      return { verdict: "allow" };
    });
    expect((await post(daemon, `/${item.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA))).status).toBe(409);

    // A nested state change by the run itself (an unclaim naming its actor in the body) refuses the outer write too.
    const second = await claimed(daemon);
    let unclaimed: Response | undefined;
    daemon.setDecide(async (_input, opts) => {
      unclaimed = await post(daemon, `/${second.qitemId}/unclaim`, { destinationSession: BETA }, nestedHeaders(opts.env));
      return { verdict: "allow" };
    });
    expect((await post(daemon, `/${second.qitemId}/update`, { transitionNote: "outer" }, as(BETA))).status).toBe(409);
    expect(unclaimed!.status).toBe(200);
  });

  it("(19e) a nested write to a different row is not recorded and doesn't affect the outer comparison", async () => {
    const item = await claimed(daemon);
    const elsewhere = await row(daemon);
    daemon.setDecide(async (_input, opts) => {
      const res = await nestedNote(elsewhere.qitemId, opts, { actorSession: "checker@external", transitionNote: "on another row", summary: "changed elsewhere" });
      expect(res.status).toBe(200);
      return { verdict: "allow" };
    });
    expect((await post(daemon, `/${item.qitemId}/update`, { state: "done", closureReason: "no-follow-on" }, as(BETA))).status).toBe(200);
    expect(daemon.calls).toHaveLength(1);
  });

  it("(test 7) a forged or unknown token runs the check; a malformed marker runs it at depth 0; depth above 3 is refused with no spawn", async () => {
    const item = await claimed(daemon);
    const note = (header: string) => post(daemon, `/${item.qitemId}/update`, { actorSession: "checker@external", transitionNote: "n" }, { [WRITE_CHECK_RUN_HEADER]: header });
    expect((await note("host-a:0123456789abcdef0123456789abcdef:0")).status).toBe(200);
    expect(daemon.calls.at(-1)!.input.nested).toEqual({ by: "host-a", depth: 1 });
    expect((await note("not-a-marker")).status).toBe(200);
    expect(daemon.calls.at(-1)!.input.nested).toBeNull();
    // The forwarded form parses as valid: a "-" hop yields depth + 1.
    expect((await note("host-b:-:2")).status).toBe(200);
    expect(daemon.calls.at(-1)!.input.nested).toEqual({ by: "host-b", depth: 3 });
    const calls = daemon.calls.length;
    const limit = await note("host-b:-:3");
    expect(limit.status).toBe(409);
    expect(await limit.json()).toMatchObject({ error: "write_check_recursion_limit", message: "write check recursion limit (3) reached; nothing was written" });
    const forged = await note("host-a:-:9");
    expect(forged.status).toBe(409);
    expect(daemon.calls.length).toBe(calls);
  });

  it("(19d) a park toward another host's blocker is refused by the kept readRow guard, even for the checker's own note", async () => {
    setSelfHostId("host-a");
    const far = makeDaemon();
    const upstream = await far.repo.create({ sourceSession: ALPHA, destinationSession: GAMMA, body: "upstream", nudge: false } as never);
    const registry: HostRegistry = { hosts: [{ id: "far", transport: "http", url: "http://far.test" }] };
    const home = makeDaemon({ registry: () => ({ ok: true, registry }),
      fetchImpl: (async (url: string | URL, init?: RequestInit) => far.app.request(new URL(String(url)).pathname, init)) as typeof fetch });
    try {
      const item = await home.repo.create({ sourceSession: ALPHA, destinationSession: BETA, body: "w", nudge: false } as never);
      home.repo.claim({ qitemId: item.qitemId, destinationSession: BETA });
      home.repo.update({ qitemId: item.qitemId, actorSession: BETA, state: "blocked", blockedOn: "external:first" });
      home.setDecide(async (_input, opts) => {
        await home.app.request(`/api/queue/${item.qitemId}/update`, { method: "POST", headers: { "Content-Type": "application/json", ...nestedHeaders(opts.env) },
          body: JSON.stringify({ actorSession: "checker@external", transitionNote: "checker note" }) });
        return { verdict: "allow" };
      });
      const res = await home.app.request(`/api/queue/${item.qitemId}/update`, { method: "POST", headers: { "Content-Type": "application/json", ...as(BETA) },
        body: JSON.stringify({ state: "blocked", blockedOn: `host:far/${upstream.qitemId}` }) });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "qitem_state_changed" });
      expect(home.repo.getById(item.qitemId)!.blockedOn).toBe("external:first");
    } finally { far.db.close(); home.db.close(); }
  });
});

describe("update re-runs classificationRefusal and previews the path (test 20)", () => {
  it("a classification binding that stops matching during the wait refuses", async () => {
    let leaseHeld = true;
    const leases = { requireActiveHolder: () => { if (!leaseHeld) throw Object.assign(new Error("lease gone"), { code: "no_active_lease" }); } };
    const bound = makeDaemon({ context: { classifierLeaseManager: leases } });
    try {
      // BETA is a running seat whose current occupant is generation g1.
      bound.db.exec(`INSERT INTO rigs(id,name) VALUES ('rig-x','example-rig');
        INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('node-b','rig-x','beta','claude-code');
        INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('bind-b','node-b','${BETA}','%1');
        INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sess-b','node-b','${BETA}','running');
        INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ten-b','node-b',1,'g1','fresh');`);
      const item = await row(bound);
      const binding = { leaseId: "lease-1", expectedOccupant: "g1" };
      // Allowed while the binding holds.
      expect((await post(bound, `/${item.qitemId}/update`, { transitionNote: "first", classificationBinding: binding }, as(BETA))).status).toBe(200);
      // The lease ends while the checker runs: the re-run refuses, and nothing is written.
      bound.setDecide(() => { leaseHeld = false; return { verdict: "allow" }; });
      const count = bound.repo.listTransitions(item.qitemId).length;
      const res = await post(bound, `/${item.qitemId}/update`, { transitionNote: "second", classificationBinding: binding }, as(BETA));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "no_active_lease" });
      expect(bound.repo.listTransitions(item.qitemId).length).toBe(count);
    } finally { bound.db.close(); }
  });

  it("a note-only update's input matches the state-preserving append path; a park's input has its wake fields", async () => {
    const item = await claimed(daemon);
    await post(daemon, `/${item.qitemId}/update`, { transitionNote: "progress", summary: "new summary" }, as(BETA));
    expect(daemon.calls.at(-1)!.input.fields).toMatchObject({ path: "append", state: "in-progress", transitionNote: "progress (summary updated)", summary: "new summary" });
    const recorded = daemon.repo.listTransitions(item.qitemId).at(-1)!;
    expect(recorded.transitionNote).toBe("progress (summary updated)");
    await post(daemon, `/${item.qitemId}/update`, { state: "blocked", blockedOn: "external:vendor", wakeAfterSeconds: 600 }, as(BETA));
    expect(daemon.calls.at(-1)!.input.fields).toMatchObject({ path: "state", wakeAfterSeconds: 600, wakeWatchdogId: null });
  });
});

describe("pull accept is the receiver's own write (tests 13, 21)", () => {
  const REGISTRY: HostRegistry = { hosts: [{ id: "team-b", hostId: "host-b", transport: "ssh", target: "team-b.local", queue_pull: true }] };
  const payload = (): StagedPullPayload => ({
    create: { qitemId: "qitem-remote-1", sourceSession: "orch@rig-b@host-b", destinationSession: BETA, body: "pulled work", tags: ["t1"],
      chainOfRecord: ["qitem-remote-0"], returnRoute: "orch@rig-b@host-b", nudge: false },
    carriedProvenance: "transport:v1",
  });
  const accept = (d: Daemon, senderHostId: string) => {
    const p = payload();
    return d.app.request("/api/queue/pull/accept", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "team-b", senderHostId, item: { qitemId: "qitem-remote-1", digest: pullPayloadDigest(p), payload: p } }) }, LOCAL);
  };

  it("refused: not accepted, stays staged on the sender; allowed: accepted, with forwardedFrom and the attributed values", async () => {
    const receiver = makeDaemon({ registry: () => ({ ok: true, registry: REGISTRY }) });
    try {
      receiver.setDecide(() => ({ verdict: "refuse", reason: "unknown sender" }));
      const no = await accept(receiver, "host-b");
      expect(no.status).toBe(409);
      expect(await no.json()).toMatchObject({ error: "write_check_refused", refusedBy: "host-a", message: expect.stringMatching(/stays staged on the sender/) });
      expect(receiver.db.prepare("SELECT COUNT(*) c FROM queue_items").get()).toEqual({ c: 0 });

      receiver.setDecide(() => ({ verdict: "allow" }));
      const ok = await accept(receiver, "host-b");
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ outcome: "accepted" });
      const input = receiver.calls.at(-1)!.input;
      expect(input.op).toBe("queue.pull_accept");
      expect(input.forwardedFrom).toEqual({ entry: "team-b", senderHostId: "host-b", hostIdMatches: true });
      // The receiver's own normalized values: attributed to the entry, lineage resolved, its own tags.
      expect(input.fields).toMatchObject({ sourceSession: "orch@rig-b@team-b", returnRoute: "orch@rig-b@team-b",
        chainOfRecord: ["pulled:team-b:qitem-remote-0"] });
      expect(input.fields.tags).toEqual(expect.arrayContaining(["t1", "pulled-from:team-b", "pull-remote-id:qitem-remote-1"]));
    } finally { receiver.db.close(); }
  });

  it("a sender whose self-reported id mismatches its entry is shown hostIdMatches: false", async () => {
    const receiver = makeDaemon({ registry: () => ({ ok: true, registry: REGISTRY }) });
    try {
      expect((await accept(receiver, "host-impostor")).status).toBe(200);
      expect(receiver.calls.at(-1)!.input.forwardedFrom).toEqual({ entry: "team-b", senderHostId: "host-impostor", hostIdMatches: false });
    } finally { receiver.db.close(); }
  });
});

describe("excluded routes never run the checker (test 8)", () => {
  it("relayed-answer, delegated-decision, fallback, answer-conversations, pull/staged/push and an in-process write", async () => {
    daemon.db.close();
    daemon = makeDaemon({ registry: () => ({ ok: true, registry: { hosts: [] } }) });
    const item = await row(daemon);
    await post(daemon, `/${item.qitemId}/relayed-answer`, { attributedTo: "person@external", text: "yes", channel: "studio" }, as(ALPHA));
    await post(daemon, `/${item.qitemId}/delegated-decision`, { decision: "yes" }, as(ALPHA));
    await post(daemon, `/${item.qitemId}/fallback`, {}, as(ALPHA));
    await post(daemon, "/answer-conversations/conv-1/wait", {}, as(ALPHA));
    await post(daemon, "/pull/staged/push", { for: "receiver" }, {}, LOCAL);
    daemon.repo.update({ qitemId: item.qitemId, actorSession: BETA, transitionNote: "in-process" });
    expect(daemon.calls).toEqual([]);
  });
});

describe("the daemon log (test 16)", () => {
  it("one line per check with route, op, verdict and time; never the payload or the run token", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
    let token = "";
    try {
      daemon.setDecide((_input, opts) => { token = opts.env[WRITE_CHECK_RUN_ENV]!.split(":")[1]!; return { verdict: "refuse", reason: "no" }; });
      await post(daemon, "/create", { destinationSession: BETA, body: "SECRET-PAYLOAD-TEXT", summary: "SECRET-SUMMARY", nudge: false }, as(ALPHA));
    } finally { console.log = original; }
    const checkLines = lines.filter((l) => l.startsWith("[write-check]"));
    expect(checkLines).toHaveLength(1);
    expect(checkLines[0]).toMatch(/^\[write-check\] route=\/api\/queue\/create op=queue\.create verdict=refuse exit=75 ms=\d+$/);
    expect(token.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain("SECRET-PAYLOAD-TEXT");
      expect(line).not.toContain("SECRET-SUMMARY");
      expect(line).not.toContain(token);
    }
  });
});

describe("input size on a route (tests 18, condition 1)", () => {
  it("an oversize body reaches the checker truncated and flagged; a checker that refuses it refuses the write", async () => {
    daemon.setDecide((input) => input.truncation ? { verdict: "refuse", reason: "truncated input" } : { verdict: "allow" });
    const res = await post(daemon, "/create", { destinationSession: BETA, body: "x".repeat(400_000), nudge: false }, as(ALPHA));
    expect(res.status).toBe(409);
    const input = daemon.calls.at(-1)!.input as Input & { truncation: { fields: { body: { originalBytes: number } } } };
    expect(input.truncation.fields.body.originalBytes).toBe(400_000);
  });

  it("a write whose fixed part can't fit is refused write_check_input_too_large before anything is written", async () => {
    const res = await post(daemon, "/create", { destinationSession: BETA, body: "b", tags: ["t".repeat(300_000)], nudge: false }, as(ALPHA));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "write_check_input_too_large", refusedBy: "host-a" });
    expect(daemon.calls).toEqual([]);
    expect(daemon.db.prepare("SELECT COUNT(*) c FROM queue_items").get()).toEqual({ c: 0 });
  });
});
