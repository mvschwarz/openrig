// OPR.0.4.6.MH3 C2 — cross-host queue HANDOFF choreography (message-passing,
// arch Q-c order) + the D-1 deterministic successor id. The load-bearing pins:
//   - no-host / "local" handoff = today's LOCAL transactional close+create,
//     byte-identical (FR-6);
//   - cross-host: successor-create is forwarded FIRST (D-1 derived id, chain
//     continued, provenance tags, nudge forwarded, hostId stripped), the
//     LOCAL source closes SECOND (closure_target = host-qualified successor id,
//     handed_off_to stays 2-part — BR-1/R1);
//   - NEVER-DROP: a failed forward (unreachable/unknown/ssh) leaves the
//     source UNTOUCHED — the potato stays live;
//   - re-drive: a source already closed toward the MATCHING closure_target
//     absorbs idempotently (forward re-fires with the SAME derived id and
//     absorbs on the target PK); a re-drive naming a DIFFERENT destination
//     conflicts BEFORE any forward (never manufactures a target-side orphan
//     for an un-completable re-drive);
//   - /handoff closes the source `handed-off`; /handoff-and-complete closes
//     it `done` — same choreography, one mechanism.

import { afterAll, beforeAll, describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { EventBus } from "../src/domain/event-bus.js";
import {
  QueueRepository,
  deriveCrossHostSuccessorId,
  stampSelfHostSuffix,
} from "../src/domain/queue-repository.js";
import { queueRoutes, CROSS_HOST_TAG, crossHostProvenanceTags } from "../src/routes/queue.js";
import { ORIGIN_UNKNOWN_HEADER } from "../src/routes/require-sender-identity.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { archiveAgedTerminalTransitions } from "../src/domain/queue-retention.js";
import { formatReplyToChoice, REPLY_TO_CHOICE_ACTOR } from "../src/domain/reply-to-choice.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const REGISTRY: HostRegistry = {
  hosts: [
    { id: "vps-b", transport: "http", url: "http://vps-b:7433", bearer_env: "MH3B" },
    { id: "ssh-1", transport: "ssh", target: "x.local" },
  ],
};
beforeAll(() => { vi.stubEnv("MH3B", "remote-token"); });
afterAll(() => { vi.unstubAllEnvs(); });

function jsonResponse(payload: unknown, status = 201): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeHarness(opts?: { fetchImpl?: typeof fetch; registry?: HostRegistry; destinationAdvisory?: QueueRepository["destinationAdvisory"] }) {
  const db = createDb();
  migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, queueTargetRepoSchema]);
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, destinationAdvisory: opts?.destinationAdvisory });
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("eventBus", bus);
    set("queueRepo", repo);
    set("hostRegistryLoader", () => ({ ok: true, registry: opts?.registry ?? REGISTRY }));
    if (opts?.fetchImpl) set("remoteFetchImpl", opts.fetchImpl);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return { db, bus, repo, app };
}

function post(app: Hono, path: string, body: Record<string, unknown>) {
  // P21 I3: handoff/create derive the sender from the transport header; header==body claim ⇒ tolerated.
  const sender = body["fromSession"] ?? body["sourceSession"] ?? body["actorSession"];
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(sender ? { "X-OpenRig-Session": String(sender) } : {}) },
    body: JSON.stringify(body),
  });
}

function rowCount(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c;
}

async function seedSource(repo: QueueRepository, over?: Partial<{ qitemId: string; tags: string[]; chainOfRecord: string[] }>) {
  return repo.create({
    qitemId: over?.qitemId ?? "qitem-source-1",
    sourceSession: "orch@rig-a",
    destinationSession: "worker@rig-a",
    body: "carry the potato",
    tags: over?.tags,
    chainOfRecord: over?.chainOfRecord,
    nudge: false,
  });
}

const HANDOFF = { fromSession: "worker@rig-a", toSession: "dev@rig-b" };

describe("MH-3 C2 — cross-host handoff (route choreography)", () => {
  let h: ReturnType<typeof makeHarness>;
  afterEach(() => { setSelfHostId(null); h?.db.close(); });

  it.each(["handoff", "handoff-and-complete"])("cross-host %s closes the source when the receiving advisory throws", async (verb) => {
    const remote = makeHarness({ destinationAdvisory: () => { throw new Error("unexpected stored snapshot shape"); } });
    try {
      h = makeHarness({ fetchImpl: (async (url, init) => remote.app.request(new URL(String(url)).pathname, init)) as typeof fetch });
      await seedSource(h.repo);
      const response = await post(h.app, `/api/queue/qitem-source-1/${verb}`, { ...HANDOFF, hostId: "vps-b", nudge: false });
      expect(response.status).toBe(201);
      const result = await response.json();
      expect(result.created.advisories).toBeUndefined();
      expect(remote.repo.getById(result.created.qitemId)?.destinationSession).toBe(HANDOFF.toSession);
      expect(h.repo.getById("qitem-source-1")?.state).toBe(verb === "handoff" ? "handed-off" : "done");
      expect(rowCount(remote.db)).toBe(1);
      expect(rowCount(h.db)).toBe(1);
    } finally { remote.db.close(); }
  });

  it("no-host handoff: today's LOCAL transactional path — closed+created both local, no forward (FR-6 zero-regression)", async () => {
    let forwarded = false;
    h = makeHarness({ fetchImpl: (async () => { forwarded = true; return jsonResponse({}); }) as unknown as typeof fetch });
    await seedSource(h.repo);
    const res = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, nudge: false });
    expect(res.status).toBe(201);
    const out = (await res.json()) as { closed: { state: string; closureTarget: string }; created: { qitemId: string } };
    expect(out.closed.state).toBe("handed-off");
    // Local close keeps the 2-part closure_target (unchanged local semantics).
    expect(out.closed.closureTarget).toBe("dev@rig-b");
    // Local successor row exists — two rows total, organic id (not xh-derived).
    expect(rowCount(h.db)).toBe(2);
    expect(out.created.qitemId).not.toMatch(/^qitem-xh-/);
    expect(forwarded).toBe(false);
  });

  it('hostId "local": same local path, no forward', async () => {
    let forwarded = false;
    h = makeHarness({ fetchImpl: (async () => { forwarded = true; return jsonResponse({}); }) as unknown as typeof fetch });
    await seedSource(h.repo);
    const res = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "local", nudge: false });
    expect(res.status).toBe(201);
    expect(rowCount(h.db)).toBe(2);
    expect(forwarded).toBe(false);
  });

  it("cross-host handoff: successor forwarded FIRST; source closes SECOND with a host-qualified successor key and 2-part handed_off_to", async () => {
    const capture: { url?: string; body?: Record<string, unknown> } = {};
    h = makeHarness({
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capture.url = String(url);
        capture.body = JSON.parse(String(init?.body));
        return jsonResponse({ qitemId: String(capture.body?.["qitemId"]), destinationSession: "dev@rig-b", state: "pending" }, 201);
      }) as unknown as typeof fetch,
    });
    await seedSource(h.repo, { tags: ["keep"], chainOfRecord: ["qitem-root"] });

    const res = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: true });
    expect(res.status).toBe(201);

    // Forwarded to the origin's CREATE route (the one shared mechanism).
    expect(capture.url).toContain("/api/queue/create");
    // D-1: the derived, namespaced successor id — deterministic and equal to
    // the exported derivation.
    const expectedId = deriveCrossHostSuccessorId("qitem-source-1", "dev@rig-b", "vps-b");
    expect(capture.body?.["qitemId"]).toBe(expectedId);
    expect(String(capture.body?.["qitemId"])).toMatch(/^qitem-xh-[0-9a-f]{16}$/);
    // Chain continued through the forwarded body (R2b — opaque lineage ids).
    expect(capture.body?.["chainOfRecord"]).toEqual(["qitem-root", "qitem-source-1"]);
    // D-4 provenance appended; existing tag preserved.
    expect(capture.body?.["tags"]).toContain(CROSS_HOST_TAG);
    expect(capture.body?.["tags"]).toContain("keep");
    // Whole-body semantics: nudge forwarded; hostId stripped (BR-1).
    expect(capture.body?.["nudge"]).toBe(true);
    expect("hostId" in (capture.body ?? {})).toBe(false);
    // Source/destination on the forwarded body stay 2-part session strings.
    expect(capture.body?.["sourceSession"]).toBe("worker@rig-a");
    expect(capture.body?.["destinationSession"]).toBe("dev@rig-b");

    // Response pairs the LOCAL close with the origin's VERBATIM successor.
    const out = (await res.json()) as {
      closed: { qitemId: string; state: string; closureReason: string; closureTarget: string; handedOffTo: string };
      created: { qitemId: string };
    };
    expect(out.created.qitemId).toBe(expectedId);
    expect(out.closed.qitemId).toBe("qitem-source-1");
    expect(out.closed.state).toBe("handed-off");
    expect(out.closed.closureReason).toBe("handed_off_to");
    // Closure target carries the host-qualified successor identity.
    expect(out.closed.closureTarget).toBe(`${expectedId}@vps-b`);
    // ...while the session-string carrier stays 2-part (BR-1).
    expect(out.closed.handedOffTo).toBe("dev@rig-b");

    // Origin-owns-the-record: NO local successor row — only the closed source.
    expect(rowCount(h.db)).toBe(1);
    // BR-1 negative at the persisted layer: no @host in any session carrier.
    const row = h.db
      .prepare("SELECT source_session s, destination_session d, blocked_on b, handed_off_to ho FROM queue_items WHERE qitem_id = 'qitem-source-1'")
      .get() as { s: string; d: string; b: string | null; ho: string };
    for (const v of [row.s, row.d, row.b, row.ho]) {
      if (v) expect(v.split("@").length).toBeLessThanOrEqual(2);
    }
  });

  it("handoff-and-complete cross-host: same choreography, source closes `done`", async () => {
    // #3269: a re-drive relays this host's proven sender, so the target can match it to the successor already there.
    setSelfHostId("host-origin");
    h = makeHarness({
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(b).not.toHaveProperty("resolution");
        return jsonResponse({ qitemId: b["qitemId"] }, 201);
      }) as unknown as typeof fetch,
    });
    const source = await seedSource(h.repo);
    h.db.prepare("UPDATE queue_items SET resolution = ? WHERE qitem_id = ?").run("Earlier outcome", source.qitemId);
    const path = `/api/queue/${source.qitemId}/handoff-and-complete`;
    const request = { ...HANDOFF, hostId: "vps-b", nudge: false };
    const res = await post(h.app, path, { ...request, resolution: "Accepted" });
    expect(res.status).toBe(201);
    const out = (await res.json()) as { closed: { state: string; closureTarget: string } };
    expect(out.closed.state).toBe("done");
    expect(out.closed.closureTarget).toBe(`${deriveCrossHostSuccessorId("qitem-source-1", "dev@rig-b", "vps-b")}@vps-b`);
    expect(rowCount(h.db)).toBe(1);
    expect(h.repo.getById(source.qitemId)?.resolution).toBe("Earlier outcome\nAccepted");
    const retry = await post(h.app, path, { ...request, resolution: "Changed verdict" });
    expect(retry.status).toBe(201);
    expect(h.repo.getById(source.qitemId)?.resolution).toBe("Earlier outcome\nAccepted");
  });

  it("NEVER-DROP: forward fails (unreachable) → 502 structured, source UNTOUCHED (still pending, no close transition)", async () => {
    h = makeHarness({ fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch });
    await seedSource(h.repo);
    const res = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b" });
    expect(res.status).toBe(502);
    expect((await res.json()) as { failureClass: string }).toMatchObject({ error: "remote_queue_write_failed", failureClass: "unreachable" });
    const source = h.repo.getById("qitem-source-1")!;
    expect(source.state).toBe("pending");
    expect(source.closureTarget).toBeNull();
    expect(rowCount(h.db)).toBe(1);
  });

  it("unknown host / ssh host: structured 502, source untouched", async () => {
    h = makeHarness();
    await seedSource(h.repo);
    const unknown = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "nope" });
    expect(unknown.status).toBe(502);
    expect((await unknown.json()) as { failureClass: string }).toMatchObject({ failureClass: "unknown-host" });
    const ssh = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "ssh-1" });
    expect(ssh.status).toBe(502);
    expect((await ssh.json()) as { failureClass: string }).toMatchObject({ failureClass: "unsupported-transport" });
    expect(h.repo.getById("qitem-source-1")!.state).toBe("pending");
  });

  it("re-drive absorb (FR-5, the interrupted-close case): second run re-forwards the SAME derived id and absorbs the already-closed source — one close, 201 converged", async () => {
    // #3269: a re-drive relays this host's proven sender, so the target can match it to the successor already there.
    setSelfHostId("host-origin");
    const forwardedIds: unknown[] = [];
    h = makeHarness({
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        forwardedIds.push(b["qitemId"]);
        return jsonResponse({ qitemId: b["qitemId"] }, 201);
      }) as unknown as typeof fetch,
    });
    await seedSource(h.repo);
    const first = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b" });
    expect(first.status).toBe(201);
    const tsAfterFirst = h.repo.getById("qitem-source-1")!.tsUpdated;

    const redrive = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b" });
    expect(redrive.status).toBe(201);
    // Same operation identity on both drives — the target-side PK absorbs.
    expect(forwardedIds).toHaveLength(2);
    expect(forwardedIds[0]).toBe(forwardedIds[1]);
    // The local source closed exactly once (absorb = no second write).
    const source = h.repo.getById("qitem-source-1")!;
    expect(source.state).toBe("handed-off");
    expect(source.tsUpdated).toBe(tsAfterFirst);
    const closeTransitions = h.repo.transitionLog
      .listForQitem("qitem-source-1")
      .filter((t) => t.state === "handed-off");
    expect(closeTransitions).toHaveLength(1);
  });

  it("prospective key grandfather: a pre-convention terminal source re-drives against its stored member@rig@host target without rewriting history", async () => {
    // #3269: a re-drive relays this host's proven sender, so the target can match it to the successor already there.
    setSelfHostId("host-origin");
    h = makeHarness({
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({ qitemId: b["qitemId"] }, 201);
      }) as unknown as typeof fetch,
    });
    await seedSource(h.repo);
    h.repo.closeCrossHostHandoffSource({
      qitemId: "qitem-source-1",
      fromSession: "worker@rig-a",
      toSession: "dev@rig-b",
      closureTarget: "dev@rig-b@vps-b",
      terminalState: "handed-off",
    });

    const redrive = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b" });
    expect(redrive.status).toBe(201);
    expect(h.repo.getById("qitem-source-1")!.closureTarget).toBe("dev@rig-b@vps-b");
  });

  it("re-drive naming a DIFFERENT destination: 409 cross_host_close_conflict BEFORE any forward (no target-side orphan minted)", async () => {
    // #3269: a re-drive relays this host's proven sender, so the target can match it to the successor already there.
    setSelfHostId("host-origin");
    let forwardCount = 0;
    h = makeHarness({
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        forwardCount += 1;
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({ qitemId: b["qitemId"] }, 201);
      }) as unknown as typeof fetch,
    });
    await seedSource(h.repo);
    const first = await post(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b" });
    expect(first.status).toBe(201);
    expect(forwardCount).toBe(1);

    const conflicted = await post(h.app, "/api/queue/qitem-source-1/handoff", { fromSession: "worker@rig-a", toSession: "SOMEONE@rig-z", hostId: "vps-b" });
    expect(conflicted.status).toBe(409);
    expect((await conflicted.json()) as { error: string }).toMatchObject({ error: "cross_host_close_conflict" });
    // The pre-flight fired BEFORE the forward — no orphan successor minted.
    expect(forwardCount).toBe(1);
    // The recorded closure is untouched.
    expect(h.repo.getById("qitem-source-1")!.closureTarget).toBe(
      `${deriveCrossHostSuccessorId("qitem-source-1", "dev@rig-b", "vps-b")}@vps-b`,
    );
  });

  it("unknown source qitem: 404, nothing forwarded", async () => {
    let forwarded = false;
    h = makeHarness({ fetchImpl: (async () => { forwarded = true; return jsonResponse({}); }) as unknown as typeof fetch });
    const res = await post(h.app, "/api/queue/qitem-ghost/handoff", { ...HANDOFF, hostId: "vps-b" });
    expect(res.status).toBe(404);
    expect(forwarded).toBe(false);
  });
});

describe("MH-3 C2 — deriveCrossHostSuccessorId (D-1)", () => {
  it("deterministic + namespaced: same (source,dest,host) → same id; any argument change → different id", () => {
    const a = deriveCrossHostSuccessorId("qitem-s", "dev@rig-b", "vps-b");
    expect(a).toBe(deriveCrossHostSuccessorId("qitem-s", "dev@rig-b", "vps-b"));
    expect(a).toMatch(/^qitem-xh-[0-9a-f]{16}$/);
    expect(a).not.toBe(deriveCrossHostSuccessorId("qitem-s2", "dev@rig-b", "vps-b"));
    expect(a).not.toBe(deriveCrossHostSuccessorId("qitem-s", "dev2@rig-b", "vps-b"));
    expect(a).not.toBe(deriveCrossHostSuccessorId("qitem-s", "dev@rig-b", "vps-c"));
  });
});

describe("MH-3 C2 — closeCrossHostHandoffSource (repo, re-drive semantics)", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => { h = makeHarness(); });
  afterEach(() => h.db.close());

  it("non-terminal source: closes with handed_off_to=2-part, closure_target=host-qualified successor, closure_reason=handed_off_to", async () => {
    await seedSource(h.repo);
    const closureTarget = `${deriveCrossHostSuccessorId("qitem-source-1", "dev@rig-b", "vps-b")}@vps-b`;
    const out = h.repo.closeCrossHostHandoffSource({
      qitemId: "qitem-source-1",
      fromSession: "worker@rig-a",
      toSession: "dev@rig-b",
      closureTarget,
      terminalState: "handed-off",
    });
    expect(out.absorbed).toBe(false);
    expect(out.item.state).toBe("handed-off");
    expect(out.item.closureReason).toBe("handed_off_to");
    expect(out.item.closureTarget).toBe(closureTarget);
    expect(out.item.handedOffTo).toBe("dev@rig-b");
  });

  it("already-terminal + MATCHING closure_target: idempotent absorb — stored row returned, no mutation", async () => {
    await seedSource(h.repo);
    const closureTarget = `${deriveCrossHostSuccessorId("qitem-source-1", "dev@rig-b", "vps-b")}@vps-b`;
    h.repo.closeCrossHostHandoffSource({
      qitemId: "qitem-source-1", fromSession: "worker@rig-a", toSession: "dev@rig-b",
      closureTarget, terminalState: "done",
    });
    const ts = h.repo.getById("qitem-source-1")!.tsUpdated;
    const out = h.repo.closeCrossHostHandoffSource({
      qitemId: "qitem-source-1", fromSession: "worker@rig-a", toSession: "dev@rig-b",
      closureTarget, terminalState: "done",
    });
    expect(out.absorbed).toBe(true);
    expect(out.item.tsUpdated).toBe(ts);
  });

  it("already-terminal + MISMATCHED closure_target: structured cross_host_close_conflict, never overwritten", async () => {
    await seedSource(h.repo);
    const closureTarget = `${deriveCrossHostSuccessorId("qitem-source-1", "dev@rig-b", "vps-b")}@vps-b`;
    h.repo.closeCrossHostHandoffSource({
      qitemId: "qitem-source-1", fromSession: "worker@rig-a", toSession: "dev@rig-b",
      closureTarget, terminalState: "handed-off",
    });
    expect(() =>
      h.repo.closeCrossHostHandoffSource({
        qitemId: "qitem-source-1", fromSession: "worker@rig-a", toSession: "other@rig-c",
        closureTarget: `${deriveCrossHostSuccessorId("qitem-source-1", "other@rig-c", "vps-b")}@vps-b`, terminalState: "handed-off",
      }),
    ).toThrowError(expect.objectContaining({ code: "cross_host_close_conflict" }));
    expect(h.repo.getById("qitem-source-1")!.closureTarget).toBe(closureTarget);
  });
});


it("reconciles a verified foreign successor after interrupted transport without duplicate work", async () => {
  setSelfHostId("host-origin");
  const foreign = makeHarness();
  let interrupt = true;
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      // #3269: the foreign daemon is another host, with its own id while it answers.
      setSelfHostId("host-foreign");
      const response = await foreign.app.fetch(new Request(`http://localhost${req.url}`, {
        method: req.method, headers,
        ...(req.method === "GET" ? {} : { body: Buffer.concat(chunks).toString("utf8") }),
      })).finally(() => setSelfHostId("host-origin"));
      // Commit the actual foreign queue create, then lose only its response.
      if (interrupt) { interrupt = false; req.socket.destroy(); return; }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  let local: ReturnType<typeof makeHarness> | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    local = makeHarness({ registry: { hosts: [{ id: "remote", transport: "http", url }] } });
    const source = await seedSource(local.repo);
    const body = { fromSession: "worker@rig-a", toSession: "dev@rig-b", hostId: "remote", nudge: false };
    const path = `/api/queue/${source.qitemId}/handoff-and-complete`;
    expect((await post(local.app, path, body)).status).toBe(502);
    expect(local.repo.getById(source.qitemId)?.state).toBe("pending");
    expect(rowCount(foreign.db)).toBe(1);
    const successor = foreign.repo.list({ limit: 100 })[0]!;
    const confirmation = await fetch(`${url}/api/queue/${successor.qitemId}`);
    expect(confirmation.status).toBe(200);
    expect(await confirmation.json()).toMatchObject({ state: "pending", chainOfRecord: [source.qitemId] });

    const repaired = await post(local.app, `/api/queue/${source.qitemId}/update`, {
      actorSession: "worker@rig-a", state: "done", closureReason: "handed_off_to",
      closureTarget: `${successor.qitemId}@remote`, transitionNote: "foreign successor confirmed by ID",
    });
    expect(repaired.status).toBe(200);
    expect(await repaired.json()).toMatchObject({ state: "done",
      handoffAdvisory: { status: "unverified", reason: "no-live-local-successor" } });
    // A verified create response establishes that attempt's outcome, not an
    // ongoing local read of remote custody. Existing re-drive remains idempotent.
    for (let attempt = 0; attempt < 2; attempt++) {
      const retry = await post(local.app, path, body);
      expect(retry.status).toBe(201);
      expect(await retry.json()).toMatchObject({ created: { qitemId: successor.qitemId },
        closed: { handoffAdvisory: { status: "unverified" } } });
    }
    expect(rowCount(local.db)).toBe(1);
    expect(rowCount(foreign.db)).toBe(1);
    expect(local.repo.getById(source.qitemId)?.closureTarget).toBe(`${successor.qitemId}@remote`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    local?.db.close(); foreign.db.close();
    setSelfHostId(null);
  }
});

// A handoff whose host envelope names the RECEIVING daemon's own resolved id is a local handoff:
// the same atomic close+create record as a no-host handoff, with no forward, extra write or nudge.
describe("cross-host handoff addressed to the receiving daemon's own host id", () => {
  let h: ReturnType<typeof makeHarness>;
  beforeEach(() => setSelfHostId("host-self"));
  afterEach(() => {
    setSelfHostId(null);
    h?.db.close();
  });

  async function runLocal(verb: string, hostId?: string) {
    let forwarded = false;
    const local = makeHarness({ fetchImpl: (async () => { forwarded = true; return jsonResponse({}); }) as unknown as typeof fetch });
    try {
      await seedSource(local.repo, { tags: ["origin-tag"] });
      const res = await post(local.app, `/api/queue/qitem-source-1/${verb}`, { ...HANDOFF, ...(hostId ? { hostId } : {}), nudge: false });
      const out = (await res.json()) as { created?: { qitemId: string }; failureClass?: string };
      const source = local.repo.getById("qitem-source-1")!;
      const successor = out.created ? local.repo.getById(out.created.qitemId) : null;
      const count = (sql: string) => (local.db.prepare(sql).get() as { c: number }).c;
      return {
        status: res.status, failureClass: out.failureClass, forwarded, rows: rowCount(local.db),
        transitions: count("SELECT COUNT(*) c FROM queue_transitions"),
        nudges: count("SELECT COUNT(*) c FROM queue_items WHERE last_nudge_attempt IS NOT NULL OR last_nudge_result IS NOT NULL"),
        source: { state: source.state, closureReason: source.closureReason, closureTarget: source.closureTarget, handedOffTo: source.handedOffTo },
        successor: successor && {
          organicId: !successor.qitemId.startsWith("qitem-xh-"), sourceSession: successor.sourceSession,
          destinationSession: successor.destinationSession, tags: successor.tags, chainOfRecord: successor.chainOfRecord,
        },
      };
    } finally { local.db.close(); }
  }

  it.each(["handoff", "handoff-and-complete"])("%s with the exact self id keeps the no-host local record", async (verb) => {
    const baseline = await runLocal(verb);
    const self = await runLocal(verb, "host-self");
    expect(self).toEqual(baseline);
    expect(self.status).toBe(201);
    expect(self.forwarded).toBe(false);
    expect(self.source.closureTarget).toBe("dev@rig-b");
    expect(self.successor?.tags ?? []).not.toContain(CROSS_HOST_TAG);
  });

  it.each([
    ["handoff", "Host-Self", "host-self"],
    ["handoff-and-complete", "Host-Self", "host-self"],
    ["handoff", "host-self", null],
    ["handoff-and-complete", "host-self", null],
  ] as const)("%s to %s with self id %s: unknown-host as today, source untouched", async (verb, hostId, self) => {
    setSelfHostId(self);
    h = makeHarness();
    await seedSource(h.repo);
    const res = await post(h.app, `/api/queue/qitem-source-1/${verb}`, { ...HANDOFF, hostId, nudge: false });
    expect(res.status).toBe(502);
    expect((await res.json()) as { failureClass: string }).toMatchObject({ failureClass: "unknown-host" });
    expect(h.repo.getById("qitem-source-1")!.state).toBe("pending");
    expect(rowCount(h.db)).toBe(1);
  });
});

// Upgrade path: before this daemon treated its own host id as local, a registry entry naming
// itself sent a self-addressed handoff out over HTTP and back into the SAME database: the receiving
// /create stored the deterministic cross-host successor, then the source closed. A retry after the
// upgrade must behave as that route's retry did: absorb the same successor (or refuse a different
// sender with qitem_id_reuse, refuse input the receiving create refused, or warn that a changed
// body was not saved), close once, nudge once.
// Full schema, outbox and a recording transport, so nudges are real sends.
describe("self-addressed handoff retried after a pre-upgrade self-forward", () => {
  const SELF_REGISTRY: HostRegistry = { hosts: [{ id: "self", transport: "http", url: "http://self.invalid" }] };
  const successorId = deriveCrossHostSuccessorId("source", "next@rig", "self");
  beforeEach(() => setSelfHostId("self"));
  afterEach(() => setSelfHostId(null));

  function fullHarness() {
    const db = createAllMigrationsTestDb();
    const bus = new EventBus(db);
    const sends: string[] = [];
    const repo = new QueueRepository(db, bus, {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
      transport: { send: async (destination: string) => { sends.push(destination); return { ok: true, verified: true }; } } as never,
    });
    repo.attachOutbox(new OutboxHandler(db));
    // The PL-007 authority: rig "rig" declares these repos (mutable, to model a workspace edit).
    const workspaceRepos = ["repo-ok"];
    const app = new Hono();
    app.use("*", async (c, next) => {
      const set = c.set.bind(c) as (k: string, v: unknown) => void;
      set("eventBus", bus);
      set("queueRepo", repo);
      set("rigRepo", {
        findRigsByName: (name: string) => (name === "rig" ? [{ id: "rig-id" }] : []),
        getRigWorkspace: () => ({ repos: workspaceRepos.map((name) => ({ name })) }),
      });
      set("hostRegistryLoader", () => ({ ok: true, registry: SELF_REGISTRY }));
      set("remoteFetchImpl", (async () => { throw new Error("a self-addressed write must not forward"); }) as typeof fetch);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    const rows = () => (db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c;
    return { db, repo, sends, app, rows, workspaceRepos };
  }

  // The pre-upgrade route's committed state: the receiving /create got the forward body (stamped
  // sender, deterministic id, provenance tags, inherited target repo, nudge) with no transport
  // header, as a forward does; an origin-unknown forward kept the sender bare and carried that
  // marker. `close` also applies that route's source close; otherwise its response was lost first.
  async function preUpgradeSelfForward(
    h: ReturnType<typeof fullHarness>,
    verb: string,
    opts: { close?: "current" | "legacy"; targetRepo?: string; originUnknown?: boolean } = {},
  ) {
    const { close, targetRepo, originUnknown } = opts;
    const source = await h.repo.create({ qitemId: "source", sourceSession: "lead@rig", destinationSession: "worker@rig", body: "retained work", tags: ["keep"], nudge: false, ...(targetRepo ? { targetRepo } : {}) });
    const forwarded = await h.app.request("/api/queue/create", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(originUnknown ? { [ORIGIN_UNKNOWN_HEADER]: "true" } : {}) },
      body: JSON.stringify({
        qitemId: successorId, sourceSession: originUnknown ? "worker@rig" : stampSelfHostSuffix("worker@rig"), destinationSession: "next@rig",
        body: source.body, priority: source.priority, tags: crossHostProvenanceTags(["keep"]), chainOfRecord: ["source"], nudge: true,
        ...(targetRepo ? { targetRepo } : {}),
      }),
    });
    expect(forwarded.status).toBe(201);
    if (close) {
      h.repo.closeCrossHostHandoffSource({
        qitemId: "source", fromSession: "worker@rig", toSession: "next@rig",
        closureTarget: close === "legacy" ? "next@rig@self" : `${successorId}@self`,
        terminalState: verb === "handoff" ? "handed-off" : "done",
      });
    }
    expect({ rows: h.rows(), sends: h.sends }).toEqual({ rows: 2, sends: ["next@rig"] });
  }

  const retry = (h: ReturnType<typeof fullHarness>, verb: string, over: Record<string, unknown> = {}) =>
    post(h.app, `/api/queue/source/${verb}`, { fromSession: "worker@rig", toSession: "next@rig", hostId: "self", nudge: true, ...over });

  type Out = { closed: { state: string; closureTarget: string }; created: { qitemId: string; body: string; createWarning?: { code: string } }; error?: string };
  const verbs = [["handoff", "handed-off"], ["handoff-and-complete", "done"]] as const;

  it.each(verbs)("%s: an interrupted self-forward closes toward its committed successor; no second successor or nudge", async (verb, terminalState) => {
    const h = fullHarness();
    try {
      await preUpgradeSelfForward(h, verb);
      const res = await retry(h, verb);
      expect(res.status).toBe(201);
      expect({ rows: h.rows(), sends: h.sends }).toEqual({ rows: 2, sends: ["next@rig"] });
      const out = (await res.json()) as Out;
      expect(out.created.qitemId).toBe(successorId);
      expect(out.closed).toMatchObject({ state: terminalState, closureTarget: `${successorId}@self` });
    } finally { h.db.close(); }
  });

  it.each(verbs)("%s: a completed self-forward converges, including under the pre-convention close key", async (verb) => {
    for (const close of ["current", "legacy"] as const) {
      const h = fullHarness();
      try {
        await preUpgradeSelfForward(h, verb, { close });
        const res = await retry(h, verb);
        expect(res.status).toBe(201);
        expect(((await res.json()) as Out).closed.closureTarget).toBe(close === "legacy" ? "next@rig@self" : `${successorId}@self`);
        expect({ rows: h.rows(), sends: h.sends }).toEqual({ rows: 2, sends: ["next@rig"] });
      } finally { h.db.close(); }
    }
  });

  it.each(verbs)("%s: a retry with a changed body closes but says the body was not saved", async (verb, terminalState) => {
    const h = fullHarness();
    try {
      await preUpgradeSelfForward(h, verb);
      const res = await retry(h, verb, { body: "amended instructions" });
      expect(res.status).toBe(201);
      const out = (await res.json()) as Out;
      expect(out.created.createWarning?.code).toBe("qitem_body_not_saved");
      expect(out.created.body).toBe("retained work");
      expect(out.closed.state).toBe(terminalState);
      expect({ rows: h.rows(), sends: h.sends }).toEqual({ rows: 2, sends: ["next@rig"] });
    } finally { h.db.close(); }
  });

  it.each(verbs)("%s: a retry from a different sender is refused as qitem_id_reuse and the source stays open", async (verb) => {
    const h = fullHarness();
    try {
      await preUpgradeSelfForward(h, verb);
      const res = await retry(h, verb, { fromSession: "other@rig" });
      expect(res.status).toBe(409);
      expect(((await res.json()) as Out).error).toBe("qitem_id_reuse");
      expect(h.repo.getById("source")!.state).toBe("pending");
      expect({ rows: h.rows(), sends: h.sends }).toEqual({ rows: 2, sends: ["next@rig"] });
    } finally { h.db.close(); }
  });

  it.each(verbs)("%s: a retry with an empty body is refused as the receiving create refused it and the source stays open", async (verb) => {
    const h = fullHarness();
    try {
      await preUpgradeSelfForward(h, verb);
      const res = await retry(h, verb, { body: "" });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Out).error).toBe("body is required");
      expect(h.repo.getById("source")!.state).toBe("pending");
      expect({ rows: h.rows(), sends: h.sends }).toEqual({ rows: 2, sends: ["next@rig"] });
    } finally { h.db.close(); }
  });

  // The receiving create checked an inherited target repo against the rig its sender names. A
  // forwarded sender is host-stamped (worker@rig@self): its rig leg "rig@self" names no rig, so that
  // check passed the repo through. An origin-unknown forward kept the sender bare, so it applied.
  it.each(verbs)("%s: an origin-unknown retry whose inherited target repo left the workspace is refused and the source stays open", async (verb) => {
    const h = fullHarness();
    try {
      await preUpgradeSelfForward(h, verb, { targetRepo: "repo-ok", originUnknown: true });
      h.workspaceRepos.splice(0, h.workspaceRepos.length, "repo-other");
      const res = await h.app.request(`/api/queue/source/${verb}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "worker@rig", [ORIGIN_UNKNOWN_HEADER]: "true" },
        body: JSON.stringify({ fromSession: "worker@rig", toSession: "next@rig", hostId: "self", nudge: true }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Out).error).toBe("unknown_target_repo");
      expect(h.repo.getById("source")!.state).toBe("pending");
      expect({ rows: h.rows(), sends: h.sends }).toEqual({ rows: 2, sends: ["next@rig"] });
    } finally { h.db.close(); }
  });

  it.each(verbs)("%s: a host-stamped retry passes the inherited target repo through as the receiving create did", async (verb, terminalState) => {
    const h = fullHarness();
    try {
      await preUpgradeSelfForward(h, verb, { targetRepo: "repo-ok" });
      h.workspaceRepos.splice(0, h.workspaceRepos.length, "repo-other");
      const res = await retry(h, verb);
      expect(res.status).toBe(201);
      expect(((await res.json()) as Out).closed.state).toBe(terminalState);
      expect({ rows: h.rows(), sends: h.sends }).toEqual({ rows: 2, sends: ["next@rig"] });
    } finally { h.db.close(); }
  });

  it.each(["handoff", "handoff-and-complete"])("%s with nudge on: the exact self id records and sends exactly what a no-host handoff does", async (verb) => {
    const run = async (named: boolean) => {
      const h = fullHarness();
      try {
        await h.repo.create({ qitemId: "source", sourceSession: "lead@rig", destinationSession: "worker@rig", body: "retained work", tags: ["keep"], nudge: false });
        const res = await post(h.app, `/api/queue/source/${verb}`, { fromSession: "worker@rig", toSession: "next@rig", nudge: true, ...(named ? { hostId: "self" } : {}) });
        const out = (await res.json()) as { created: { qitemId: string } };
        const normalize = (list: unknown[]) => list.map((row) => Object.fromEntries(Object.entries(row as Record<string, unknown>).map(([k, v]) => [k,
          ["ts_created", "ts_updated", "ts", "last_nudge_attempt", "claimed_at"].includes(k) && v !== null ? "<time>"
            : typeof v === "string" ? v.split(out.created.qitemId).join("<successor>") : v])));
        return {
          status: res.status, sends: h.sends,
          rows: normalize(h.db.prepare("SELECT * FROM queue_items ORDER BY rowid").all()),
          transitions: normalize(h.db.prepare("SELECT * FROM queue_transitions ORDER BY transition_id").all()),
        };
      } finally { h.db.close(); }
    };
    const baseline = await run(false);
    const self = await run(true);
    expect(self).toEqual(baseline);
    expect(self.status).toBe(201);
    expect(self.sends).toEqual(["next@rig"]);
  });
});

// The source close is written from the request (its actor and note), so it records the sender's
// provenance as the local handoff close does. Readers that take an unstamped transition as one the
// daemon wrote in process (the fallback reroute, the Slack reply-to choice) then can't be fed one.
describe("cross-host source close records the sender's provenance", () => {
  const dbs: Database.Database[] = [];
  afterEach(() => { setSelfHostId(null); dbs.splice(0).forEach((db) => db.close()); });

  function fullSchemaHarness(fetchImpl?: typeof fetch) {
    const db = createDb();
    dbs.push(db);
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    const app = new Hono();
    app.use("*", async (c, next) => {
      const set = c.set.bind(c) as (k: string, v: unknown) => void;
      set("eventBus", bus);
      set("queueRepo", repo);
      set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
      if (fetchImpl) set("remoteFetchImpl", fetchImpl);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    return { db, repo, app, bus };
  }
  // #3269: the origin and the remote are two hosts, each with its own id while it runs, so a re-drive relays a proven
  // sender the remote can match.
  function origin() {
    setSelfHostId("host-origin");
    const remote = fullSchemaHarness();
    return fullSchemaHarness((async (url, init) => {
      setSelfHostId("host-remote");
      try {
        return await remote.app.request(new URL(String(url)).pathname, init);
      } finally {
        setSelfHostId("host-origin");
      }
    }) as typeof fetch);
  }
  // `header` sends the identity as the transport header; without it the body's fromSession is the claim.
  const send = (app: Hono, path: string, body: Record<string, unknown>, header?: string) => app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(header ? { "X-OpenRig-Session": header } : {}) },
    body: JSON.stringify(body),
  });
  const closes = (db: Database.Database, qitemId: string, table = "queue_transitions") => db.prepare(
    `SELECT actor_session AS actor, identity_provenance AS provenance, transition_note AS note FROM ${table}
      WHERE qitem_id = ? AND closure_reason = 'handed_off_to' ORDER BY transition_id`,
  ).all(qitemId) as Array<{ actor: string; provenance: string | null; note: string | null }>;
  const transitionCount = (db: Database.Database, qitemId: string) =>
    (db.prepare("SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id = ?").get(qitemId) as { c: number }).c;

  it.each([
    ["handoff", "header", "transport:v1"],
    ["handoff", "body claim", "claimed:v1"],
    ["handoff-and-complete", "header", "transport:v1"],
    ["handoff-and-complete", "body claim", "claimed:v1"],
  ])("%s with a %s identity stamps the source close as the local handoff does (%s)", async (verb, mode, expected) => {
    const header = mode === "header" ? HANDOFF.fromSession : undefined;
    const local = fullSchemaHarness();
    await seedSource(local.repo);
    expect((await send(local.app, `/api/queue/qitem-source-1/${verb}`, { ...HANDOFF, nudge: false }, header)).status).toBe(201);

    const h = origin();
    await seedSource(h.repo);
    expect((await send(h.app, `/api/queue/qitem-source-1/${verb}`, { ...HANDOFF, hostId: "vps-b", nudge: false }, header)).status).toBe(201);
    expect(closes(h.db, "qitem-source-1")).toEqual([{ actor: HANDOFF.fromSession, provenance: expected, note: `cross-host handoff to ${HANDOFF.toSession}` }]);
    expect(closes(h.db, "qitem-source-1")[0]?.provenance).toBe(closes(local.db, "qitem-source-1")[0]?.provenance);
    // The accepted handoff itself is unchanged.
    expect(h.repo.getById("qitem-source-1")).toMatchObject({
      state: verb === "handoff" ? "handed-off" : "done",
      handedOffTo: HANDOFF.toSession,
      closureReason: "handed_off_to",
      closureTarget: `${deriveCrossHostSuccessorId("qitem-source-1", HANDOFF.toSession, "vps-b")}@vps-b`,
    });
  });

  it("an idempotent re-drive keeps the first close and its stamp, and writes nothing", async () => {
    const h = origin();
    await seedSource(h.repo);
    expect((await send(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession)).status).toBe(201);
    const count = transitionCount(h.db, "qitem-source-1");
    // #3269 (maintainer review 7331158220, item 3): a re-drive that arrives as a body claim has no proven sender to relay,
    // but the target records this daemon, which minted the successor's id, as its sender: the re-drive finds that successor.
    const unproven = await send(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
    expect(unproven.status).toBe(201);
    expect(await unproven.json()).toMatchObject({ created: { qitemId: deriveCrossHostSuccessorId("qitem-source-1", HANDOFF.toSession, "vps-b") } });
    expect((await send(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession)).status).toBe(201);
    expect(transitionCount(h.db, "qitem-source-1")).toBe(count);
    expect(closes(h.db, "qitem-source-1")).toEqual([{ actor: HANDOFF.fromSession, provenance: "transport:v1", note: `cross-host handoff to ${HANDOFF.toSession}` }]);
  });

  it.each(["header", "body claim"])("a %s request naming the reroute's actor and note can't make the next fallback remove a saved outcome", async (mode) => {
    const h = origin();
    const row = await seedSource(h.repo);
    h.repo.claim({ qitemId: row.qitemId, destinationSession: "worker@rig-a" });
    h.repo.update({ qitemId: row.qitemId, actorSession: "worker@rig-a", state: "done", closureReason: "no-follow-on", resolution: "Shipped.\nfallback: none needed" });
    h.repo.update({ qitemId: row.qitemId, actorSession: "worker@rig-a", state: "in-progress", reopen: true, transitionNote: "more to do" });
    // The actor and the note the daemon's own reroute writes, carried by a request.
    const actor = "system:queue-fallback";
    const forged = { fromSession: actor, toSession: HANDOFF.toSession, hostId: "vps-b", nudge: false,
      transitionNote: `fallback-routed: worker@rig-a → ${HANDOFF.toSession} (none needed)` };
    expect((await send(h.app, `/api/queue/${row.qitemId}/handoff`, forged, mode === "header" ? actor : undefined)).status).toBe(201);
    h.repo.update({ qitemId: row.qitemId, actorSession: "worker@rig-a", state: "in-progress", reopen: true, transitionNote: "back again" });

    h.repo.routeToFallback(row.qitemId, "backup@rig-a", "worker@rig-a unreachable");
    expect(h.repo.getById(row.qitemId)?.resolution).toBe("Shipped.\nfallback: none needed\nfallback: worker@rig-a unreachable");
    expect(closes(h.db, row.qitemId)[0]?.provenance).toBe(mode === "header" ? "transport:v1" : "claimed:v1");
  });

  it("a request naming the reply-to choice's actor and note no longer counts as the daemon's choice; the daemon's own still does", async () => {
    const h = origin();
    const row = await seedSource(h.repo);
    const forgedNote = formatReplyToChoice({ kind: "thread", threadTs: "1700000000.000100" });
    expect((await send(h.app, `/api/queue/${row.qitemId}/handoff`,
      { fromSession: REPLY_TO_CHOICE_ACTOR, toSession: HANDOFF.toSession, hostId: "vps-b", nudge: false, transitionNote: forgedNote },
      REPLY_TO_CHOICE_ACTOR)).status).toBe(201);
    expect(h.repo.replyToChoiceFor(row.qitemId)).toBeNull();
    expect(h.repo.isReplyToThread("1700000000.000100")).toBe(false);

    // The daemon's in-process record (no provenance) is unchanged.
    const other = await seedSource(h.repo, { qitemId: "qitem-source-2" });
    h.repo.update({ qitemId: other.qitemId, actorSession: REPLY_TO_CHOICE_ACTOR, transitionNote: formatReplyToChoice({ kind: "thread", threadTs: "1700000000.000200" }) });
    expect(h.repo.replyToChoiceFor(other.qitemId)).toEqual({ kind: "thread", threadTs: "1700000000.000200" });
    expect(h.repo.isReplyToThread("1700000000.000200")).toBe(true);
  });

  // #3269 (maintainer item 1): a successor id the target already holds for other work moves to the target's own id.
  describe("a successor whose id the target already holds for other work", () => {
    // `oldTarget`: a target from before the minted-by header, which ignores it. `beforeAnswer` runs once the target has
    // committed, before the source reads its answer.
    function hosts(loseAnswer = false, opts: { oldTarget?: boolean; headers?: Record<string, string>; beforeAnswer?: () => void } = {}) {
      setSelfHostId("host-origin");
      const remote = fullSchemaHarness();
      let forwards = 0;
      const origin = fullSchemaHarness((async (url, init) => {
        forwards += 1;
        const headers = new Headers(init?.headers);
        if (opts.oldTarget) headers.delete("x-openrig-minted-by");
        for (const [name, value] of Object.entries(opts.headers ?? {})) headers.set(name, value);
        setSelfHostId("host-remote");
        let response: Response;
        try {
          response = await remote.app.request(new URL(String(url)).pathname, { ...init, headers });
        } finally {
          setSelfHostId("host-origin");
        }
        opts.beforeAnswer?.();
        // The target committed; only its answer is lost.
        if (loseAnswer) throw new Error("connection lost after commit");
        return response;
      }) as typeof fetch);
      return { remote, origin, forwards: () => forwards };
    }
    const remoteRowCount = (remote: { db: Database.Database }) => (remote.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c;
    const successorId = () => deriveCrossHostSuccessorId("qitem-source-1", HANDOFF.toSession, "vps-b");

    it("the source closes toward the successor's own id there, the close is custody-verified, and a re-drive finds it again", async () => {
      const { remote, origin } = hosts();
      await seedSource(origin.repo);
      // Other work under the deterministic successor id, from another sender.
      await remote.repo.create({ qitemId: successorId(), sourceSession: "x@y@host-other", destinationSession: "dev@rig-b", body: "other work", nudge: false });
      remote.db.prepare("INSERT INTO queue_item_origins (qitem_id, sender_host_id, digest, recorded_at) VALUES (?, 'host-other', NULL, '2026-12-01T00:00:00Z')").run(successorId());
      const first = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession);
      expect(first.status).toBe(201);
      const out = await first.json() as { created: { qitemId: string; senderQitemId?: string }; closed: { closureTarget: string } };
      expect(out.created.qitemId).not.toBe(successorId());
      expect(out.created.senderQitemId).toBe(successorId());
      expect(out.closed.closureTarget).toBe(`${out.created.qitemId}@vps-b`);
      expect(origin.repo.listTransitions("qitem-source-1").map((t) => t.transitionNote))
        .toContain(`custody-verified: ${out.created.qitemId}@vps-b (the successor vps-b answered with, under its own id there)`);
      expect(remote.repo.getById(successorId())!.body).toBe("other work");
      const again = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession);
      expect(again.status).toBe(201);
      expect(await again.json()).toMatchObject({ created: { qitemId: out.created.qitemId } });
      expect((remote.db.prepare("SELECT COUNT(*) c FROM queue_items").get() as { c: number }).c).toBe(2);
    });

    it("the close's events reach subscribers after it commits, with no transaction open (custody note included)", async () => {
      const { remote, origin } = hosts();
      await seedSource(origin.repo);
      await remote.repo.create({ qitemId: successorId(), sourceSession: "x@y@host-other", destinationSession: "dev@rig-b", body: "other work", nudge: false });
      remote.db.prepare("INSERT INTO queue_item_origins (qitem_id, sender_host_id, digest, recorded_at) VALUES (?, 'host-other', NULL, '2026-12-01T00:00:00Z')").run(successorId());
      const seen: Array<{ type: string; inTransaction: boolean }> = [];
      origin.bus.subscribe((event) => { seen.push({ type: event.type, inTransaction: origin.db.inTransaction }); });
      expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession)).status).toBe(201);
      const handedOff = seen.filter((e) => e.type === "queue.handed_off");
      expect(handedOff).toHaveLength(1);
      expect(seen.every((e) => !e.inTransaction)).toBe(true);
    });

    it("a moved successor's close carries no unverified-custody advisory", async () => {
      const { remote, origin } = hosts();
      await seedSource(origin.repo);
      await remote.repo.create({ qitemId: successorId(), sourceSession: "x@y@host-other", destinationSession: "dev@rig-b", body: "other work", nudge: false });
      remote.db.prepare("INSERT INTO queue_item_origins (qitem_id, sender_host_id, digest, recorded_at) VALUES (?, 'host-other', NULL, '2026-12-01T00:00:00Z')").run(successorId());
      const out = await (await send(origin.app, "/api/queue/qitem-source-1/handoff-and-complete", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession)).json() as { closed: Record<string, unknown> };
      expect(out.closed.handoffAdvisory).toBeUndefined();
    });

    // Maintainer review 7331158220, item 3: the target records the daemon that minted the successor's id as its sender, so
    // a re-drive, proven or not, is the same sender's retry there and lands on the one successor.
    it("an unproven forward whose answer is lost, then a proven retry: one successor, and the source closes toward it", async () => {
      let lose = true;
      const lossy = hosts(false, { beforeAnswer: () => { if (lose) { lose = false; throw new Error("connection lost after commit"); } } });
      await seedSource(lossy.origin.repo);
      expect((await send(lossy.origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(502);
      const proven = await send(lossy.origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession);
      expect(proven.status).toBe(201);
      expect(await proven.json()).toMatchObject({ created: { qitemId: successorId() }, closed: { closureTarget: `${successorId()}@vps-b` } });
      expect(lossy.forwards()).toBe(2);
      expect(remoteRowCount(lossy.remote)).toBe(1);
      expect(lossy.remote.db.prepare("SELECT sender_host_id AS s FROM queue_item_origins WHERE qitem_id = ?").get(successorId())).toEqual({ s: "host-origin" });
    });

    it("a proven handoff, then an unproven re-drive: the re-drive finds the same successor", async () => {
      const { remote, origin } = hosts();
      await seedSource(origin.repo);
      expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession)).status).toBe(201);
      const again = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
      expect(again.status).toBe(201);
      expect(((await again.json()) as { advisories?: unknown[] }).advisories ?? []).toEqual([]);
      expect(remoteRowCount(remote)).toBe(1);
    });

    it("a caller marked origin-unknown: its re-drive after a lost answer finds the same successor", async () => {
      let lose = true;
      const { remote, origin } = hosts(false, { beforeAnswer: () => { if (lose) { lose = false; throw new Error("connection lost after commit"); } } });
      await seedSource(origin.repo);
      const unknownOrigin = () => origin.app.request("/api/queue/qitem-source-1/handoff", { method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": HANDOFF.fromSession, "X-OpenRig-Origin-Unknown": "true" },
        body: JSON.stringify({ ...HANDOFF, hostId: "vps-b", nudge: false }) });
      expect((await unknownOrigin()).status).toBe(502);
      const again = await unknownOrigin();
      expect(again.status).toBe(201);
      expect(await again.json()).toMatchObject({ created: { qitemId: successorId() } });
      expect(remoteRowCount(remote)).toBe(1);
    });

    // A minted-by header is honored only for a successor-shaped create from another daemon.
    it.each([
      ["names the target's own host id", { "x-openrig-minted-by": "host-remote" }],
      ["names another daemon than the relay", { "x-openrig-minted-by": "host-third" }],
    ])("a minted-by header that %s is ignored: no sender is recorded", async (_name, headers) => {
      const { remote, origin } = hosts(false, { headers });
      await seedSource(origin.repo);
      // Proven, so the relay names host-origin; minted-by naming another host is ignored, and the relay stays the sender.
      expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession)).status).toBe(201);
      expect(remote.db.prepare("SELECT sender_host_id AS s FROM queue_item_origins WHERE qitem_id = ?").get(successorId())).toEqual({ s: "host-origin" });
      // A body claim carries no relay: minted-by naming another host than the target is honored; the target's own is not.
      await seedSource(origin.repo, { qitemId: "qitem-source-2" });
      const second = deriveCrossHostSuccessorId("qitem-source-2", HANDOFF.toSession, "vps-b");
      expect((await send(origin.app, "/api/queue/qitem-source-2/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(201);
      const recorded = remote.db.prepare("SELECT sender_host_id AS s FROM queue_item_origins WHERE qitem_id = ?").get(second) as { s: string } | undefined;
      expect(recorded?.s).toBe(headers["x-openrig-minted-by"] === "host-remote" ? undefined : "host-third");
    });

    it("a minted-by header naming another daemon than the relay is ignored when the relay names no known sender", async () => {
      const { remote, origin } = hosts(false, { headers: { "x-openrig-minted-by": "host-third" } });
      await seedSource(origin.repo);
      // Origin-unknown: the relay (host-origin) carries origin-unknown provenance, so the sender would come from minted-by.
      const res = await origin.app.request("/api/queue/qitem-source-1/handoff", { method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": HANDOFF.fromSession, "X-OpenRig-Origin-Unknown": "true" },
        body: JSON.stringify({ ...HANDOFF, hostId: "vps-b", nudge: false }) });
      expect(res.status).toBe(201);
      expect(remote.db.prepare("SELECT 1 FROM queue_item_origins WHERE qitem_id = ?").get(successorId())).toBeUndefined();
    });

    it("a minted-by header on a create whose id isn't a successor's is ignored", async () => {
      setSelfHostId("host-remote");
      const remote = fullSchemaHarness();
      const res = await remote.app.request("/api/queue/create", { method: "POST",
        headers: { "Content-Type": "application/json", "x-openrig-minted-by": "host-origin" },
        body: JSON.stringify({ qitemId: "qitem-not-a-successor", sourceSession: "worker@rig-a@host-origin", destinationSession: "dev@rig-b",
          body: "work", tags: ["cross-host"], chainOfRecord: ["qitem-source-1"], nudge: false }) });
      expect(res.status).toBe(201);
      expect(remote.db.prepare("SELECT 1 FROM queue_item_origins WHERE qitem_id = 'qitem-not-a-successor'").get()).toBeUndefined();
    });

    it("a forward refused before it was sent leaves nothing recorded: the same unproven handoff can be tried again", async () => {
      vi.stubEnv("MH3B", "");
      const { origin, forwards } = hosts();
      await seedSource(origin.repo);
      expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(502);
      expect(forwards()).toBe(0);
      vi.stubEnv("MH3B", "remote-token");
      expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(201);
    });

    it("an answer that doesn't name the successor never closes the source: it stays open, and a retry gets the same answer", async () => {
      setSelfHostId("host-origin");
      const origin = fullSchemaHarness((async () => new Response("{}", { status: 201, headers: { "Content-Type": "application/json" } })) as typeof fetch);
      await seedSource(origin.repo);
      const res = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ error: "cross_host_successor_unconfirmed", outcome: "indeterminate" });
      expect(origin.repo.getById("qitem-source-1")!.state).toBe("pending");
      expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(502);
      expect(origin.repo.getById("qitem-source-1")!.state).toBe("pending");
    });

    it("the custody confirmation still counts after its transition is archived", async () => {
      const { remote, origin } = hosts();
      await seedSource(origin.repo);
      await remote.repo.create({ qitemId: successorId(), sourceSession: "x@y@host-other", destinationSession: "dev@rig-b", body: "other work", nudge: false });
      remote.db.prepare("INSERT INTO queue_item_origins (qitem_id, sender_host_id, digest, recorded_at) VALUES (?, 'host-other', NULL, '2026-12-01T00:00:00Z')").run(successorId());
      expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession)).status).toBe(201);
      origin.db.exec(`INSERT INTO queue_transitions_archive (transition_id, qitem_id, ts, state, transition_note, actor_session, archived_at)
          SELECT transition_id, qitem_id, ts, state, transition_note, actor_session, '2026-12-02T00:00:00Z' FROM queue_transitions WHERE transition_note LIKE 'custody-verified:%';
        DELETE FROM queue_transitions WHERE transition_note LIKE 'custody-verified:%';`);
      const shown = await (await origin.app.request("/api/queue/qitem-source-1")).json() as Record<string, unknown>;
      expect(shown.handoffAdvisory).toBeUndefined();
    });

    // #3269: every forward of a handoff sends the same successor id and names this daemon as the one that minted it, so a
    // repeat lands on the one successor, whatever happened to the first forward's answer.
    describe("a repeat of a forward with no proven sender lands on the one successor", () => {
      function planned(plan: Array<"ok" | "lose" | "504">) {
        setSelfHostId("host-origin");
        const remote = fullSchemaHarness();
        let n = 0;
        const origin = fullSchemaHarness((async (url, init) => {
          const mode = plan[n++] ?? "ok";
          setSelfHostId("host-remote");
          let response: Response;
          try {
            response = await remote.app.request(new URL(String(url)).pathname, init);
          } finally {
            setSelfHostId("host-origin");
          }
          if (mode === "lose") throw new Error("connection lost after commit");
          if (mode === "504") return new Response("gateway timeout", { status: 504 });
          return response;
        }) as typeof fetch);
        return { remote, origin };
      }
      const unproven = (app: Hono) => send(app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });

      it.each([["its answer was lost", "lose"], ["a gateway answered 504", "504"]] as const)("after %s", async (_name, mode) => {
        const { remote, origin } = planned([mode, "ok"]);
        await seedSource(origin.repo);
        expect((await unproven(origin.app)).status).toBe(502);
        const again = await unproven(origin.app);
        expect(again.status).toBe(201);
        expect(await again.json()).toMatchObject({ created: { qitemId: successorId() } });
        expect(remoteRowCount(remote)).toBe(1);
      });

      it("for two attempts at once: one successor, and both close toward it", async () => {
        // Both daemons share this process's host id, so the target runs only once both forwards are sent: nothing on the
        // source runs while it answers as the target.
        setSelfHostId("host-origin");
        const remote = fullSchemaHarness();
        const held: Array<{ url: string; init?: RequestInit; resolve: (r: Response) => void }> = [];
        const origin = fullSchemaHarness((async (url, init) => new Promise<Response>((resolve) => {
          held.push({ url: String(url), init, resolve });
          if (held.length < 2) return;
          void (async () => {
            const answers: Response[] = [];
            setSelfHostId("host-remote");
            try {
              for (const forward of held) answers.push(await remote.app.request(new URL(forward.url).pathname, forward.init));
            } finally {
              setSelfHostId("host-origin");
            }
            held.forEach((forward, i) => forward.resolve(answers[i]!));
          })();
        })) as typeof fetch);
        await seedSource(origin.repo);
        const answers = await Promise.all([unproven(origin.app), unproven(origin.app)]);
        expect(answers.map((a) => a.status)).toEqual([201, 201]);
        expect(remoteRowCount(remote)).toBe(1);
        expect(origin.repo.getById("qitem-source-1")!.closureTarget).toBe(`${successorId()}@vps-b`);
      });
    });

    // The round 3 rule where the target can't match a re-drive (a target from before the minted-by header, or a successor
    // made before senders were recorded): the re-drive is delivered as its own item and reported, naming the earlier one.
    describe("a re-drive the target delivers as a second successor is reported, never refused", () => {
      const secondNotes = (origin: { repo: QueueRepository }) => origin.repo.listTransitions("qitem-source-1")
        .map((t) => t.transitionNote ?? "").filter((note) => note.startsWith("cross-host handoff re-drive delivered as a second successor: "));

      it("an older target: 201 with successor_possible_duplicate naming both; the source stays closed toward the first", async () => {
        const { remote, origin } = hosts(false, { oldTarget: true });
        await seedSource(origin.repo);
        expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(201);
        const again = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false, }, undefined);
        expect(again.status).toBe(201);
        const out = await again.json() as { created: { qitemId: string }; closed: { closureTarget: string }; advisories: Array<{ code: string; message: string }> };
        expect(out.created.qitemId).not.toBe(successorId());
        expect(out.closed.closureTarget).toBe(`${successorId()}@vps-b`);
        const advisory = out.advisories.find((a) => a.code === "successor_possible_duplicate");
        expect(advisory?.message).toContain(successorId());
        expect(advisory?.message).toContain(out.created.qitemId);
        expect(out.advisories.filter((a) => a.code === "successor_possible_duplicate")).toHaveLength(1);
        expect(remoteRowCount(remote)).toBe(2);
        expect(secondNotes(origin)).toEqual([`cross-host handoff re-drive delivered as a second successor: ${out.created.qitemId}@vps-b; this row stays closed toward ${successorId()}@vps-b`]);
        expect(origin.repo.listTransitions("qitem-source-1").some((t) => (t.transitionNote ?? "").startsWith(`custody-verified: ${out.created.qitemId}`))).toBe(false);
      });

      // The report applies only while the source is still this handoff's close; otherwise the repository close decides, as
      // on main.
      it("a source reopened during an older-target re-drive isn't reported as still closed: the close decides, as on main", async () => {
        let onAnswer = () => {};
        const { origin } = hosts(false, { oldTarget: true, beforeAnswer: () => onAnswer() });
        await seedSource(origin.repo);
        expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(201);
        onAnswer = () => origin.repo.update({ qitemId: "qitem-source-1", actorSession: HANDOFF.fromSession, state: "in-progress", reopen: true, transitionNote: "back" });
        const res = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
        expect(res.status).toBe(201);
        const out = await res.json() as { created: { qitemId: string }; closed: { state: string; closureTarget: string } };
        expect(out.closed).toMatchObject({ state: "handed-off", closureTarget: `${out.created.qitemId}@vps-b` });
        expect(secondNotes(origin)).toEqual([]);
      });

      it("a source closed another way during an older-target re-drive is a conflict from the close, as on main", async () => {
        let onAnswer = () => {};
        const { origin } = hosts(false, { oldTarget: true, beforeAnswer: () => onAnswer() });
        await seedSource(origin.repo);
        expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(201);
        onAnswer = () => {
          origin.repo.update({ qitemId: "qitem-source-1", actorSession: HANDOFF.fromSession, state: "in-progress", reopen: true, transitionNote: "back" });
          origin.repo.update({ qitemId: "qitem-source-1", actorSession: HANDOFF.fromSession, state: "done", closureReason: "no-follow-on" });
        };
        const res = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "cross_host_close_conflict" });
        expect(origin.repo.getById("qitem-source-1")).toMatchObject({ state: "done", closureReason: "no-follow-on" });
        expect(secondNotes(origin)).toEqual([]);
      });

      // Maintainer review 7338519382, item 1: a legacy close toward the seat's address keeps that target; no note is
      // written on the source, and only the target's report names the second successor.
      it("a legacy close toward the seat's address: the target is kept, no note on the source, the target's report only", async () => {
        const { remote, origin } = hosts();
        await seedSource(origin.repo);
        expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(201);
        // As an older version closed it (toward the seat's address) and left the successor with no sender recorded.
        origin.db.prepare("UPDATE queue_items SET closure_target = ? WHERE qitem_id = 'qitem-source-1'").run(`${HANDOFF.toSession}@vps-b`);
        remote.db.prepare("DELETE FROM queue_item_origins WHERE qitem_id = ?").run(successorId());
        const notesBefore = origin.repo.listTransitions("qitem-source-1").length;
        const again = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
        expect(again.status).toBe(201);
        const out = await again.json() as { created: { qitemId: string }; closed: { closureTarget: string }; advisories: Array<{ code: string; message: string }> };
        expect(out.created.qitemId).not.toBe(successorId());
        expect(out.closed.closureTarget).toBe(`${HANDOFF.toSession}@vps-b`);
        expect(out.advisories.filter((a) => a.code === "successor_possible_duplicate")).toEqual([
          expect.objectContaining({ message: expect.stringContaining(`vps-b reports that the successor ${out.created.qitemId} may duplicate other work there`) })]);
        expect(origin.repo.listTransitions("qitem-source-1")).toHaveLength(notesBefore);
        expect(remoteRowCount(remote)).toBe(2);
      });

      it("a successor made before senders were recorded: the re-drive is delivered beside it and reported", async () => {
        const { remote, origin } = hosts();
        await seedSource(origin.repo);
        expect((await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false })).status).toBe(201);
        // As an older version left it: no sender recorded for the successor.
        remote.db.prepare("DELETE FROM queue_item_origins WHERE qitem_id = ?").run(successorId());
        const again = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
        expect(again.status).toBe(201);
        const out = await again.json() as { created: { qitemId: string }; advisories: Array<{ code: string; message: string }> };
        expect(out.created.qitemId).not.toBe(successorId());
        expect(out.advisories.find((a) => a.code === "successor_possible_duplicate")?.message).toContain(successorId());
        expect(remoteRowCount(remote)).toBe(2);
        expect(secondNotes(origin)).toHaveLength(1);
      });

      // Another attempt's close lands while this one forwards (the source's close then refuses this one's).
      const closedByAnother = (origin: { repo: QueueRepository }, toSession: string, host = "vps-b") => () => {
        origin.repo.closeCrossHostHandoffSource({ qitemId: "qitem-source-1", fromSession: HANDOFF.fromSession, toSession,
          closureTarget: `qitem-other-successor@${host}`, terminalState: "handed-off", transitionNote: undefined, resolution: undefined,
          identityProvenance: null, claimedAtBeforeForward: null, successorQitemId: "qitem-other-successor" });
      };
      const custodyNotes = (origin: { repo: QueueRepository }) => origin.repo.listTransitions("qitem-source-1")
        .map((t) => t.transitionNote ?? "").filter((note) => note.startsWith("custody-verified:"));

      it("another attempt closed the source toward another successor of this destination on this host: a conflict, the close kept", async () => {
        let onAnswer = () => {};
        const { remote, origin } = hosts(false, { beforeAnswer: () => onAnswer() });
        onAnswer = closedByAnother(origin, HANDOFF.toSession);
        await seedSource(origin.repo);
        const res = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "cross_host_close_conflict", existingClosureTarget: "qitem-other-successor@vps-b",
          created: { qitemId: successorId() } });
        expect(origin.repo.getById("qitem-source-1")!.closureTarget).toBe("qitem-other-successor@vps-b");
        expect(secondNotes(origin)).toEqual([]);
        expect(remoteRowCount(remote)).toBe(1);
      });

      it("a losing attempt whose successor moved records no custody note and no second-successor note", async () => {
        let onAnswer = () => {};
        const { remote, origin } = hosts(false, { beforeAnswer: () => onAnswer() });
        onAnswer = closedByAnother(origin, HANDOFF.toSession);
        await seedSource(origin.repo);
        // Other work holds the derived successor id on the target, so this attempt's successor moves to a new id there.
        await remote.repo.create({ qitemId: successorId(), sourceSession: "x@y@host-other", destinationSession: "dev@rig-b", body: "other work", nudge: false });
        remote.db.prepare("INSERT INTO queue_item_origins (qitem_id, sender_host_id, digest, recorded_at) VALUES (?, 'host-other', NULL, '2026-12-01T00:00:00Z')").run(successorId());
        const res = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession);
        expect(res.status).toBe(409);
        const out = await res.json() as { created: { qitemId: string } };
        expect(out.created.qitemId).not.toBe(successorId());
        expect(custodyNotes(origin)).toEqual([]);
        expect(secondNotes(origin)).toEqual([]);
      });

      it("another attempt closed the source toward another host: a conflict naming this attempt's successor, the close kept", async () => {
        let onAnswer = () => {};
        const { origin } = hosts(false, { beforeAnswer: () => onAnswer() });
        onAnswer = closedByAnother(origin, HANDOFF.toSession, "vps-c");
        await seedSource(origin.repo);
        const res = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "cross_host_close_conflict", existingClosureTarget: "qitem-other-successor@vps-c",
          created: { qitemId: successorId() } });
        expect(origin.repo.getById("qitem-source-1")!.closureTarget).toBe("qitem-other-successor@vps-c");
        expect(secondNotes(origin)).toEqual([]);
      });

      it("a claim during the forward is not a decision: the handoff still closes, overriding the claim", async () => {
        let onAnswer = () => {};
        const { origin } = hosts(false, { beforeAnswer: () => onAnswer() });
        onAnswer = () => { origin.repo.claim({ qitemId: "qitem-source-1", destinationSession: "worker@rig-a" }); };
        await seedSource(origin.repo);
        const res = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
        expect(res.status).toBe(201);
        expect(origin.repo.getById("qitem-source-1")!.closureTarget).toBe(`${successorId()}@vps-b`);
      });

      it("another attempt closed the source toward another destination: a conflict, naming this attempt's successor", async () => {
        let onAnswer = () => {};
        const { origin } = hosts(false, { beforeAnswer: () => onAnswer() });
        onAnswer = closedByAnother(origin, "other@rig-c");
        await seedSource(origin.repo);
        const res = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "cross_host_close_conflict", message: expect.stringContaining(successorId()) });
      });
    });

    it("a forward with no proven sender whose answer is lost: the retry is sent and lands on the same successor", async () => {
      let lose = true;
      const { remote, origin, forwards } = hosts(false, { beforeAnswer: () => { if (lose) { lose = false; throw new Error("connection lost after commit"); } } });
      await seedSource(origin.repo);
      // A body claim: no transport sender to relay.
      const first = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
      expect(first.status).toBe(502);
      expect(origin.repo.getById("qitem-source-1")!.state).not.toBe("handed-off");
      expect(remoteRowCount(remote)).toBe(1);
      const retry = await send(origin.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false });
      expect(retry.status).toBe(201);
      expect(forwards()).toBe(2);
      expect(remoteRowCount(remote)).toBe(1);
      expect(origin.repo.getById("qitem-source-1")!.closureTarget).toBe(`${successorId()}@vps-b`);
    });
  });

  it("the retention mover keeps the close's stamp in the archive", async () => {
    const h = origin();
    await seedSource(h.repo);
    expect((await send(h.app, "/api/queue/qitem-source-1/handoff", { ...HANDOFF, hostId: "vps-b", nudge: false }, HANDOFF.fromSession)).status).toBe(201);
    expect(archiveAgedTerminalTransitions(h.db, { nowIso: "2099-01-01T00:00:00.000Z" }).archivedQitems).toBe(1);
    expect(closes(h.db, "qitem-source-1")).toEqual([]);
    expect(closes(h.db, "qitem-source-1", "queue_transitions_archive"))
      .toEqual([{ actor: HANDOFF.fromSession, provenance: "transport:v1", note: `cross-host handoff to ${HANDOFF.toSession}` }]);
  });
});

// #2631 item 2: a cross-host handoff reads its source, waits for the successor's create on the other host, then closes
// the source. A claim the owner makes during that wait is overridden by the close. The close still happens, because the
// successor exists, and it says so on the transition and wakes the claimer.
describe("#2631 a claim made while a cross-host handoff is forwarded", () => {
  const dbs: Database.Database[] = [];
  afterEach(() => dbs.splice(0).forEach((db) => db.close()));

  type SendResult = { ok: boolean; verified?: boolean; error?: string };
  /** A transport that records each send and answers with the next scripted result (then verified sends). */
  function recordingTransport(results: SendResult[] = []) {
    const sends: string[] = [];
    return { sends, transport: { send: async (destination: string) => { sends.push(destination); return results.shift() ?? { ok: true, verified: true }; } } as never };
  }
  function repository(db: Database.Database, bus: EventBus, transport?: never) {
    const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }), ...(transport ? { transport } : {}) });
    repo.attachOutbox(new OutboxHandler(db));
    return repo;
  }
  function harness(fetchImpl?: typeof fetch, transport?: never) {
    const db = createDb();
    dbs.push(db);
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    const repo = repository(db, bus, transport);
    const app = new Hono();
    app.use("*", async (c, next) => {
      const set = c.set.bind(c) as (k: string, v: unknown) => void;
      set("eventBus", bus);
      set("queueRepo", repo);
      set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
      if (fetchImpl) set("remoteFetchImpl", fetchImpl);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    return { db, bus, repo, app };
  }
  /** An origin whose forward to the other host waits until released. With no transport, nothing is sent after commit. */
  function origin(transport?: never) {
    const remote = harness();
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const forwarding = new Promise<void>((resolve) => { reached = resolve; });
    const h = harness((async (url, init) => {
      reached();
      await released;
      return remote.app.request(new URL(String(url)).pathname, init);
    }) as typeof fetch, transport);
    return { ...h, forwarding, release };
  }
  const RELAY = { fromSession: "relay@rig-a", toSession: "dev@rig-b", hostId: "vps-b", nudge: false };
  const successor = deriveCrossHostSuccessorId("qitem-source-1", RELAY.toSession, "vps-b");
  const closeNote = (db: Database.Database) => (db.prepare(
    "SELECT transition_note AS note FROM queue_transitions WHERE qitem_id = 'qitem-source-1' AND closure_reason = 'handed_off_to' ORDER BY transition_id LIMIT 1",
  ).get() as { note: string }).note;
  const overrideWakes = (db: Database.Database) => db.prepare(
    "SELECT destination_session AS destination, body, delivery_state AS state, tags FROM outbox_entries WHERE outbox_id LIKE 'wake-intent-claim-overridden-%'",
  ).all() as Array<{ destination: string; body: string; state: string; tags: string | null }>;
  /** The handoff, with the owner's claim landing while it's forwarded. */
  async function handOffOverClaim(h: ReturnType<typeof origin>) {
    await seedSource(h.repo);
    const handoff = post(h.app, "/api/queue/qitem-source-1/handoff", RELAY);
    await h.forwarding;
    const claimed = h.repo.claim({ qitemId: "qitem-source-1", destinationSession: "worker@rig-a" });
    h.release();
    expect((await handoff).status).toBe(201);
    return claimed;
  }

  it("the close still happens, records the overridden claim, and wakes the claimer with the successor", async () => {
    const sent = recordingTransport();
    const h = origin(sent.transport);
    const claimed = await handOffOverClaim(h);

    expect(h.repo.getById("qitem-source-1")).toMatchObject({ state: "handed-off", handedOffTo: RELAY.toSession, closureTarget: `${successor}@vps-b` });
    expect(closeNote(h.db)).toBe(`cross-host handoff to dev@rig-b (this overrode worker@rig-a's claim made at ${claimed.claimedAt}, while the handoff was forwarded)`);
    const wakes = overrideWakes(h.db);
    expect(wakes.map((w) => w.destination)).toEqual(["worker@rig-a"]);
    expect(wakes[0]!.body).toContain(`qitem-source-1 was handed off to dev@rig-b as ${successor} while you claimed it, so your claim is superseded`);
    // BR-1: neither durable carrier gains the host-qualified successor key.
    expect(`${closeNote(h.db)} ${wakes[0]!.body}`).not.toContain(`${successor}@vps-b`);
    await vi.waitFor(() => expect(sent.sends).toEqual(["worker@rig-a"]));
  });

  it.each([
    ["stays pending", false],
    ["was claimed before the handoff read it", true],
  ])("when the source %s through the forward, the close and its note are as before and nobody is woken", async (_label, claimedFirst) => {
    const sent = recordingTransport();
    const h = origin(sent.transport);
    await seedSource(h.repo);
    if (claimedFirst) h.repo.claim({ qitemId: "qitem-source-1", destinationSession: "worker@rig-a" });
    const handoff = post(h.app, "/api/queue/qitem-source-1/handoff", RELAY);
    await h.forwarding;
    h.release();
    expect((await handoff).status).toBe(201);

    expect(h.repo.getById("qitem-source-1")).toMatchObject({ state: "handed-off", handedOffTo: RELAY.toSession });
    expect(closeNote(h.db)).toBe("cross-host handoff to dev@rig-b");
    expect(overrideWakes(h.db)).toEqual([]);
    expect(sent.sends).toEqual([]);
  });

  it("a notice committed with the close but never sent before the daemon stopped is delivered once by recovery", async () => {
    const h = origin();
    await handOffOverClaim(h);
    expect(overrideWakes(h.db).map((w) => w.state)).toEqual(["pending"]);

    const sent = recordingTransport();
    const restarted = repository(h.db, h.bus, sent.transport);
    // Counted and recorded as delivered: recovery doesn't retire a current notice as superseded first.
    expect(await restarted.drainPendingWakeIntents()).toMatchObject({ delivered: 1, failed: 0 });
    expect(sent.sends).toEqual(["worker@rig-a"]);
    expect(overrideWakes(h.db)[0]!.tags ?? "").not.toContain("queue:wake-superseded");
    // Delivered is final: a later recovery pass doesn't send it again.
    await restarted.drainPendingWakeIntents();
    expect(sent.sends).toEqual(["worker@rig-a"]);
  });

  it.each([
    ["failed", { ok: false, error: "transport error" }],
    ["indeterminate", { ok: true, verified: false }],
  ])("a notice whose first send ended %s is delivered by the next recovery", async (state, first) => {
    const firstSend = recordingTransport([first]);
    const h = origin(firstSend.transport);
    await handOffOverClaim(h);
    await vi.waitFor(() => expect(overrideWakes(h.db).map((w) => w.state)).toEqual([state]));

    const sent = recordingTransport();
    await repository(h.db, h.bus, sent.transport).drainPendingWakeIntents();
    expect(sent.sends).toEqual(["worker@rig-a"]);
  });

  it("a notice refused at a prompt is sent again when the claimer's prompt clears", async () => {
    const sent = recordingTransport([{ ok: false, error: "target_needs_input" }]);
    const h = origin(sent.transport);
    await handOffOverClaim(h);
    await vi.waitFor(() => expect(overrideWakes(h.db).map((w) => w.state)).toEqual(["failed"]));

    await h.repo.retryPromptWakesOnClear("worker@rig-a", "needs_input");
    await h.repo.retryPromptWakesOnClear("worker@rig-a", "idle");
    await vi.waitFor(() => expect(sent.sends).toEqual(["worker@rig-a", "worker@rig-a"]));
  });

  it("the prompt-clear pass reaches a closed row only through its notice, never by reading other failed history", async () => {
    const sent = recordingTransport();
    const h = origin(sent.transport);
    // Closed rows whose own wakes to this seat failed at a prompt, and no override notice among them.
    const outbox = new OutboxHandler(h.db);
    for (let i = 0; i < 200; i++) {
      await h.repo.create({ qitemId: `qitem-old-${i}`, sourceSession: "orch@rig-a", destinationSession: "worker@rig-a", body: "old work", nudge: false });
      outbox.record({ outboxId: `wake-intent-qitem-old-${i}`, senderSession: "orch@rig-a", destinationSession: "worker@rig-a", body: "old wake", auditPointer: `qitem-old-${i}` });
    }
    h.db.prepare("UPDATE outbox_entries SET delivery_state = 'failed' WHERE outbox_id LIKE 'wake-intent-qitem-old-%'").run();
    h.db.prepare("UPDATE queue_items SET state = 'done', last_nudge_result = 'failed:target_needs_input' WHERE qitem_id LIKE 'qitem-old-%'").run();
    const prepared: string[] = [];
    const prepare = h.db.prepare.bind(h.db);
    vi.spyOn(h.db, "prepare").mockImplementation(((sql: string) => { prepared.push(sql); return prepare(sql); }) as never);

    await h.repo.retryPromptWakesOnClear("worker@rig-a", "needs_input");
    await h.repo.retryPromptWakesOnClear("worker@rig-a", "idle");
    expect(sent.sends).toEqual([]);

    const sql = prepared.find((s) => s.includes("UNION") && s.includes("last_nudge_result"));
    expect(sql).toBeDefined();
    const plan = (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array<string>((sql!.match(/\?/g) ?? []).length).fill("x")) as Array<{ detail: string }>)
      .map((row) => row.detail);
    expect(plan.filter((detail) => /\bSCAN\b/.test(detail))).toEqual([]);
    expect(plan).toContainEqual(expect.stringMatching(/^SEARCH o USING INDEX sqlite_autoindex_outbox_entries_1 \(outbox_id>\? AND outbox_id<\?\)$/));
  });

  it("after a reopen and another close elsewhere, the first notice is no longer current: it names the earlier successor", async () => {
    const h = origin();
    await handOffOverClaim(h);
    const notices = h.db.prepare(`SELECT outbox_id AS outboxId, audit_pointer AS auditPointer, destination_session AS destinationSession
      FROM outbox_entries WHERE outbox_id LIKE 'wake-intent-claim-overridden-%'`).all() as Array<{ outboxId: string; auditPointer: string; destinationSession: string }>;
    // A send already under way asks this, just before it writes into the claimer's pane.
    let applicable!: (entries: typeof notices) => boolean;
    const sent = recordingTransport();
    const restarted = repository(h.db, h.bus);
    restarted.attachTransport({ ...(sent.transport as object), configureGuardedWakes: (check: typeof applicable) => { applicable = check; } } as never);
    expect(applicable(notices)).toBe(true);

    expect((await post(h.app, "/api/queue/qitem-source-1/update", { actorSession: "worker@rig-a", state: "pending", reopen: true, transitionNote: "rerouting" })).status).toBe(200);
    expect((await post(h.app, "/api/queue/qitem-source-1/handoff", { ...RELAY, toSession: "dev2@rig-b" })).status).toBe(201);
    expect(h.repo.getById("qitem-source-1")).toMatchObject({ state: "handed-off", handedOffTo: "dev2@rig-b" });
    expect(applicable(notices)).toBe(false);

    await restarted.drainPendingWakeIntents();
    expect(sent.sends).toEqual([]);
    expect(overrideWakes(h.db)).toEqual([expect.objectContaining({ state: "failed", tags: expect.stringContaining("queue:wake-superseded") })]);
  });
});
