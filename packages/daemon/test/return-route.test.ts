import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { setSelfHostId, getSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { execFileSync } from "node:child_process";
import { issuedReturnAddress, relayTaskId, resolveEscalationReturnRoute } from "../src/domain/return-route.js";
import { deriveCanonicalSessionName } from "../src/domain/session-name.js";
import { QueueRepositoryError } from "../src/domain/queue-repository.js";
import { makeParkedOwnerConsumerPolicy, makeRigAnchor, PARKED_OWNER_POLICY_NAME } from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import type { WatchdogHistoryEntry } from "../src/domain/watchdog-history-log.js";
import { queueRecoveryOwnsWake } from "../src/domain/queue-wake-ladder.js";
import { makeOperatorDeliveryEngine } from "../src/domain/gateway/operator-delivery-engine.js";
import { DispatchBuffer } from "../src/domain/gateway/dispatch-buffer.js";
import { runWakeLadderTick } from "../src/domain/queue-wake-ladder.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import type { LoadResult } from "../src/domain/gateway/human-registry.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

// The first-user return route, model-free: the producer (queue create --return-route), the carry (handoffs), the resolver
// (only the work's own rows), the consumer (the operator rung's engine) and the ladder's routed blocked-row prompt trigger.
const reviewer = "dev-review@starter";
const lead = "dev-build@starter";
const nobody: LoadResult = { ok: true, entities: [] };
const slackPerson: LoadResult = { ok: true, entities: [{
  entityId: "sam", class: "human", displayName: "Sam", address: "sam@external",
  connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary", handle: "USAM" }],
  prefs: { deliveryClass: "B", availability: "available" },
}] } as LoadResult;

describe("first-user return route", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let app: Hono;
  let home: string;
  let people: LoadResult;
  const selfBefore = getSelfHostId();

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    people = nobody;
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => people });
    app = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo" as never, repo); c.set("eventBus" as never, new EventBus(db)); await next(); });
    app.route("/api/queue", queueRoutes());
    home = mkdtempSync(join(tmpdir(), "return-route-"));
  });
  afterEach(() => { setSelfHostId(selfBefore); db.close(); rmSync(home, { recursive: true, force: true }); });

  const create = (body: Record<string, unknown>, sender?: string) => app.request("/api/queue/create", {
    method: "POST", headers: { "content-type": "application/json", ...(sender ? { "x-openrig-session": sender } : {}) },
    body: JSON.stringify({ destinationSession: "operator-agent@kernel", body: "Goal: add word counts", summary: "the goal", nudge: false, ...body }),
  });
  const provenance = (id: string) => (db.prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'created'")
    .get(id) as { identity_provenance: string | null }).identity_provenance;

  describe("the producer", () => {
    it("auto with no caller identity issues one conversation address, records it as the route and as the declared actor", async () => {
      const res = await create({ qitemId: "qitem-goal-1", returnRoute: "auto" });
      expect(res.status).toBe(201);
      const row = await res.json() as Record<string, unknown>;
      const issued = issuedReturnAddress("qitem-goal-1");
      expect(issued).toMatch(/^conversation-[0-9a-f]{12}@kernel$/);
      expect(row).toMatchObject({ qitemId: "qitem-goal-1", sourceSession: issued, returnRoute: issued, returnRouteBasis: "issued-actor" });
      // Declared by the request, not established by transport.
      expect(provenance("qitem-goal-1")).toBe("claimed:v1");
    });

    it("an exact retry, and a restarted daemon, return the same address; another goal gets its own", async () => {
      const first = await (await create({ qitemId: "qitem-goal-1", returnRoute: "auto" })).json() as { returnRoute: string };
      const retry = await create({ qitemId: "qitem-goal-1", returnRoute: "auto" });
      expect(retry.status).toBe(201);
      expect((await retry.json() as { returnRoute: string }).returnRoute).toBe(first.returnRoute);
      const restarted = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      const again = new Hono();
      again.use("*", async (c, next) => { c.set("queueRepo" as never, restarted); await next(); });
      again.route("/api/queue", queueRoutes());
      const afterRestart = await again.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ qitemId: "qitem-goal-1", destinationSession: "operator-agent@kernel", body: "Goal: add word counts", summary: "the goal", nudge: false, returnRoute: "auto" }) });
      expect((await afterRestart.json() as { returnRoute: string }).returnRoute).toBe(first.returnRoute);
      expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE qitem_id = 'qitem-goal-1'").get()).toEqual({ n: 1 });
      const second = await (await create({ qitemId: "qitem-goal-2", returnRoute: "auto" })).json() as { returnRoute: string };
      expect(second.returnRoute).not.toBe(first.returnRoute);
    });

    it("a known caller keeps its own identity: auto issues the route beside it, and self is the caller's address", async () => {
      const auto = await (await create({ qitemId: "qitem-joined-auto", returnRoute: "auto" }, "front@kernel")).json() as Record<string, unknown>;
      expect(auto).toMatchObject({ sourceSession: "front@kernel", returnRoute: issuedReturnAddress("qitem-joined-auto"), returnRouteBasis: "issued" });
      expect(provenance("qitem-joined-auto")).toBe("transport:v1");
      const self = await (await create({ qitemId: "qitem-joined-self", returnRoute: "self" }, "front@kernel")).json() as Record<string, unknown>;
      expect(self).toMatchObject({ sourceSession: "front@kernel", returnRoute: "front@kernel", returnRouteBasis: "caller" });
      // self with nobody to be is the existing missing-actor answer, not a new refusal.
      const nobodyHere = await create({ returnRoute: "self" });
      expect(nobodyHere.status).toBe(400);
      expect((await nobodyHere.json() as { error: string }).error).toBe("actor_required");
    });

    it("a named address is kept as named; a person's address isn't a route", async () => {
      const named = await (await create({ returnRoute: "claude-app@kernel" }, "front@kernel")).json() as Record<string, unknown>;
      expect(named).toMatchObject({ returnRoute: "claude-app@kernel", returnRouteBasis: "named" });
      for (const person of ["sam@external", "human@kernel"]) {
        const res = await create({ returnRoute: person }, "front@kernel");
        expect(res.status).toBe(400);
        expect((await res.json() as { error: string }).error).toBe("invalid_return_route");
      }
    });

    it("a registered person's address, named or the caller's own, isn't kept: the work is created without it, and the response and the row say why", async () => {
      people = slackPerson; // sam is registered, so sam@kernel is that person's address
      for (const [returnRoute, sender] of [["sam@kernel", "front@kernel"], ["self", "sam@kernel"]] as const) {
        const res = await create({ returnRoute }, sender);
        expect(res.status).toBe(201);
        const row = await res.json() as { qitemId: string; tags: string[]; advisories: Array<{ code: string; message: string }> };
        expect(row).not.toHaveProperty("returnRoute");
        expect(repo.getById(row.qitemId)).not.toHaveProperty("returnRoute");
        expect(row.tags).toContain("return-route-not-carried");
        const said = row.advisories.filter(a => a.code === "return_route_not_carried").map(a => a.message);
        expect(said).toEqual([expect.stringContaining("The return route sam@kernel wasn't kept: it's a registered person's address")]);
        expect(said[0]).not.toContain("host id");
      }
      // An unreadable registry decides nothing: the route is kept as given.
      people = { ok: false, error: "unreadable" } as unknown as LoadResult;
      const kept = await (await create({ returnRoute: "sam@kernel" }, "front@kernel")).json() as Record<string, unknown> & { tags?: string[] };
      expect(kept).toMatchObject({ returnRoute: "sam@kernel", returnRouteBasis: "named" });
      expect(kept.tags ?? []).not.toContain("return-route-not-carried");
    });

    it("a same-id retry that now reads a person returns the row it stored, route kept, with no warning that contradicts it", async () => {
      people = { ok: false, error: "unreadable" } as unknown as LoadResult; // the first create can't classify, so it keeps the route
      const first = await (await create({ qitemId: "qitem-retry-kept", returnRoute: "sam@kernel" }, "front@kernel")).json() as Record<string, unknown>;
      expect(first).toMatchObject({ returnRoute: "sam@kernel" });
      people = slackPerson; // the retry reads sam@kernel as a person
      const retry = await (await create({ qitemId: "qitem-retry-kept", returnRoute: "sam@kernel" }, "front@kernel")).json() as
        { returnRoute?: string; tags?: string[]; advisories?: Array<{ code: string }> };
      expect(retry.returnRoute).toBe("sam@kernel");
      expect((retry.advisories ?? []).map(a => a.code)).not.toContain("return_route_not_carried");
      expect(retry.tags ?? []).not.toContain("return-route-not-carried");
    });

    it("without the flag the create is unchanged and the row carries no route", async () => {
      const row = await (await create({ qitemId: "qitem-plain" }, "front@kernel")).json() as Record<string, unknown>;
      expect(row).not.toHaveProperty("returnRoute");
      expect(row).not.toHaveProperty("returnRouteBasis");
      expect((await create({})).status).toBe(400); // still actor_required with no identity at all
    });

    it("a compact listing shows a routed row's route, and an unrouted row still has none", async () => {
      const routed = await repo.create({ sourceSession: "front@kernel", destinationSession: lead, body: "goal", nudge: false,
        returnRoute: "front@kernel", returnRouteBasis: "named" });
      const plain = await repo.create({ sourceSession: "front@kernel", destinationSession: lead, body: "other", nudge: false });
      const listed = repo.list({ compact: true, limit: 100 });
      expect(listed.find(r => r.qitemId === routed.qitemId)).toMatchObject({ returnRoute: "front@kernel", returnRouteBasis: "named" });
      expect(listed.find(r => r.qitemId === plain.qitemId)).not.toHaveProperty("returnRoute");
    });
  });

  describe("the carry", () => {
    it("handoffs carry the route and its basis to the successor, both handoff forms", async () => {
      const goal = await repo.create({ sourceSession: "front@kernel", destinationSession: "operator-agent@kernel", body: "goal",
        returnRoute: "front@kernel", returnRouteBasis: "caller", nudge: false });
      const { created: atLead } = await repo.handoff({ qitemId: goal.qitemId, fromSession: "operator-agent@kernel", toSession: lead, nudge: false });
      expect(atLead).toMatchObject({ returnRoute: "front@kernel", returnRouteBasis: "caller" });
      const { created: done } = await repo.handoffAndComplete({ qitemId: atLead.qitemId, fromSession: lead, toSession: reviewer, nudge: false });
      expect(done).toMatchObject({ returnRoute: "front@kernel", returnRouteBasis: "caller" });
      // A cancel-and-replace successor keeps the route of the row it replaces.
      const replacement = await repo.create({ sourceSession: lead, destinationSession: reviewer, body: "corrected", handedOffFrom: done.qitemId, nudge: false });
      expect(replacement).toMatchObject({ returnRoute: "front@kernel", returnRouteBasis: "caller" });
      const plain = await repo.create({ sourceSession: "a@r", destinationSession: "b@r", body: "x", nudge: false });
      expect((await repo.handoff({ qitemId: plain.qitemId, fromSession: "b@r", toSession: "c@r", nudge: false })).created).not.toHaveProperty("returnRoute");
    });

    it("a create sent to another host names this host on the route; without a host id, or for a person's address, it goes without the route and says so", async () => {
      const sent: Array<Record<string, unknown>> = [];
      const remote = new Hono();
      remote.use("*", async (c, next) => {
        c.set("queueRepo" as never, repo);
        c.set("hostRegistryLoader" as never, () => ({ ok: true, registry: { hosts: [{ id: "host-b", transport: "http", url: "http://host-b.invalid" }] } }));
        c.set("hostBindingsLoader" as never, () => ({ ok: true, bindings: [] }));
        c.set("remoteFetchImpl" as never, (async (_url: string, init?: RequestInit) => {
          sent.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ qitemId: "remote" }), { status: 201, headers: { "content-type": "application/json" } });
        }) as typeof fetch);
        await next();
      });
      remote.route("/api/queue", queueRoutes());
      const post = () => remote.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ qitemId: "qitem-goal-x", destinationSession: lead, body: "goal", nudge: false, returnRoute: "auto", hostId: "host-b" }) });
      setSelfHostId(null);
      const unknown = await post();
      expect(unknown.status).toBe(201);
      expect((await unknown.json() as { advisories: Array<{ code: string }> }).advisories.map(a => a.code)).toContain("return_route_not_carried");
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toHaveProperty("returnRoute");
      expect(sent[0]).not.toHaveProperty("returnRouteBasis");
      expect(sent[0]!.tags).toContain("return-route-not-carried"); // the row there says so too
      sent.length = 0;
      setSelfHostId("host-a");
      await post();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ returnRoute: `${issuedReturnAddress("qitem-goal-x")}@host-a`, returnRouteBasis: "issued-actor",
        sourceSession: `${issuedReturnAddress("qitem-goal-x")}@host-a` });
      // A registered person's address isn't sent as a route, even with this host's id known.
      sent.length = 0;
      people = slackPerson;
      const person = await remote.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": "front@kernel" },
        body: JSON.stringify({ destinationSession: lead, body: "goal", nudge: false, returnRoute: "sam@kernel", hostId: "host-b" }) });
      expect(person.status).toBe(201);
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toHaveProperty("returnRoute");
      expect(sent[0]!.tags).toContain("return-route-not-carried");
      expect((await person.json() as { advisories: Array<{ code: string; message: string }> }).advisories
        .find(a => a.code === "return_route_not_carried")?.message).toContain("sam@kernel wasn't kept: it's a registered person's address");
    });

    it("a forwarded same-id retry whose receiver kept the route isn't told it wasn't carried, for a person or with no host id", async () => {
      const sent: Array<Record<string, unknown>> = [];
      let stored: Record<string, unknown> = {};
      const remote = new Hono();
      remote.use("*", async (c, next) => {
        c.set("queueRepo" as never, repo);
        c.set("hostRegistryLoader" as never, () => ({ ok: true, registry: { hosts: [{ id: "host-b", transport: "http", url: "http://host-b.invalid" }] } }));
        c.set("hostBindingsLoader" as never, () => ({ ok: true, bindings: [] }));
        c.set("remoteFetchImpl" as never, (async (_url: string, init?: RequestInit) => {
          sent.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify(stored), { status: 201, headers: { "content-type": "application/json" } });
        }) as typeof fetch);
        await next();
      });
      remote.route("/api/queue", queueRoutes());
      const post = async () => (await (await remote.request("/api/queue/create", { method: "POST",
        headers: { "content-type": "application/json", "x-openrig-session": "front@kernel" },
        body: JSON.stringify({ qitemId: "qitem-fwd-retry", destinationSession: lead, body: "goal", nudge: false, returnRoute: "sam@kernel", hostId: "host-b" }) }))
        .json() as { advisories?: Array<{ code: string }> }).advisories?.map(a => a.code) ?? [];
      // The receiver returns the row the first forward stored, with the route it carried.
      stored = { qitemId: "qitem-fwd-retry", returnRoute: "sam@kernel@host-a", returnRouteBasis: "named" };
      setSelfHostId("host-a");
      people = slackPerson; // this retry reads a person, so it sends no route ...
      expect(await post()).not.toContain("return_route_not_carried");
      expect(sent.at(-1)).not.toHaveProperty("returnRoute");
      setSelfHostId(null);
      people = nobody; // ... nor does one without this host's id
      expect(await post()).not.toContain("return_route_not_carried");
      expect(sent.at(-1)).not.toHaveProperty("returnRoute");
      // A receiver row without the route still gets the warning.
      stored = { qitemId: "qitem-fwd-retry" };
      expect(await post()).toContain("return_route_not_carried");
    });

    it.each(["handoff", "handoff-and-complete"] as const)("a %s to another host carries the route naming this host; without a host id it goes without the route and says so", async verb => {
      const sent: Array<Record<string, unknown>> = [];
      const remote = new Hono();
      remote.use("*", async (c, next) => {
        c.set("queueRepo" as never, repo);
        c.set("hostRegistryLoader" as never, () => ({ ok: true, registry: { hosts: [{ id: "host-b", transport: "http", url: "http://host-b.invalid" }] } }));
        c.set("hostBindingsLoader" as never, () => ({ ok: true, bindings: [] }));
        c.set("remoteFetchImpl" as never, (async (_url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body));
          sent.push(body);
          return new Response(JSON.stringify({ qitemId: body.qitemId, destinationSession: body.destinationSession, state: "pending" }), { status: 201, headers: { "content-type": "application/json" } });
        }) as typeof fetch);
        await next();
      });
      remote.route("/api/queue", queueRoutes());
      const handOver = async () => {
        const goal = await repo.create({ sourceSession: "front@kernel", destinationSession: lead, body: "goal", returnRoute: "front@kernel", returnRouteBasis: "caller", nudge: false });
        repo.claim({ qitemId: goal.qitemId, destinationSession: lead });
        const res = await remote.request(`/api/queue/${goal.qitemId}/${verb}`, { method: "POST",
          headers: { "content-type": "application/json", "x-openrig-session": lead }, body: JSON.stringify({ toSession: reviewer, hostId: "host-b", nudge: false }) });
        return { goal, res };
      };
      setSelfHostId(null);
      const unknown = await handOver();
      expect(unknown.res.status).toBe(201);
      expect((await unknown.res.json() as { advisories: Array<{ code: string }> }).advisories.map(a => a.code)).toEqual(["return_route_not_carried"]);
      expect(sent[0]).not.toHaveProperty("returnRoute");
      expect(sent[0]!.tags).toContain("return-route-not-carried");
      expect(repo.listTransitions(unknown.goal.qitemId).some(t => t.transitionNote?.startsWith("return-route not-carried: The return route front@kernel wasn't carried"))).toBe(true);
      expect(repo.getById(unknown.goal.qitemId)!.state).not.toMatch(/pending|in-progress/); // the work went on
      sent.length = 0;
      setSelfHostId("host-a");
      const known = await handOver();
      expect(known.res.status).toBe(201);
      expect(await known.res.json()).not.toHaveProperty("advisories");
      expect(sent[0]).toMatchObject({ returnRoute: "front@kernel@host-a", returnRouteBasis: "caller" });
      expect(sent[0]!.tags).not.toContain("return-route-not-carried");
    });

    it("the receiving host keeps a carried route's host and basis; one naming this host is local", async () => {
      setSelfHostId("host-b");
      const foreign = await (await create({ returnRoute: "conversation-abc@kernel@host-a", returnRouteBasis: "issued-actor", sourceSession: "conversation-abc@kernel@host-a" })).json() as Record<string, unknown>;
      expect(foreign).toMatchObject({ returnRoute: "conversation-abc@kernel@host-a", returnRouteBasis: "issued-actor" });
      const home = await (await create({ returnRoute: "front@kernel@host-b", sourceSession: "front@kernel" })).json() as Record<string, unknown>;
      expect(home).toMatchObject({ returnRoute: "front@kernel", returnRouteBasis: "named" });
    });
  });

  describe("work a seat gives out as a new row", () => {
    // The first-user check's run2 and control: the operator gave the builder a fresh row rather than handing the routed
    // goal on, so the builder's prompts had no route and ended undeliverable or unread.
    const operator = deriveCanonicalSessionName("operator", "agent", "kernel");
    const route = issuedReturnAddress("qitem-goal-1");
    const goalAt = async (holder: string, address: string) => {
      const goal = await repo.create({ sourceSession: address, destinationSession: holder, body: "goal", nudge: false,
        returnRoute: address, returnRouteBasis: "issued-actor" });
      repo.claim({ qitemId: goal.qitemId, destinationSession: holder });
      return goal;
    };
    const give = async (body: Record<string, unknown>) => {
      const res = await create(body, operator);
      expect(res.status).toBe(201);
      return await res.json() as { qitemId: string; returnRoute?: string; returnRouteBasis?: string };
    };

    it.each(["pending", "blocked"] as const)("current work: a %s goal supplies no ambient route, but an explicit delegation keeps it", async (state) => {
      const goal = await goalAt(operator, route);
      const wait = await repo.create({ sourceSession: operator, destinationSession: reviewer, body: "wait", nudge: false });
      await repo.update({ qitemId: goal.qitemId, actorSession: operator, state, ...(state === "blocked" ? { blockedOn: wait.qitemId } : {}) });
      const unrelated = await give({ destinationSession: lead, body: "unrelated work" });
      expect(unrelated).not.toHaveProperty("returnRoute");
      expect(repo.getById(unrelated.qitemId)).toMatchObject({ state: "pending", destinationSession: lead });
      const part = await give({ destinationSession: lead, body: "part of the parked goal", returnRoute: repo.getById(goal.qitemId)!.returnRoute });
      expect(part).toMatchObject({ returnRoute: route, returnRouteBasis: "named" });
      // This is advisory only, including when the goal was parked before a mistaken self route.
      expect(ownAddressNote(await give({ destinationSession: lead, body: "review", returnRoute: "self" }))?.message).toContain(route);
    });

    it.each([null, operator, `${operator}@host-a`])("current work: an active unrouted or own-address row (%s) is not discarded", async (otherRoute) => {
      setSelfHostId("host-a");
      await goalAt(operator, route);
      const other = await repo.create({ sourceSession: reviewer, destinationSession: operator, body: "other work", nudge: false,
        ...(otherRoute ? { returnRoute: otherRoute, returnRouteBasis: "named" as const } : {}) });
      repo.claim({ qitemId: other.qitemId, destinationSession: operator });
      const part = await give({ destinationSession: lead, body: "ambiguous work" });
      expect(part).not.toHaveProperty("returnRoute");
      expect(repo.getById(part.qitemId)?.state).toBe("pending");
      expect(await give({ destinationSession: lead, body: "explicit goal part", returnRoute: route })).toMatchObject({ returnRoute: route });
    });

    it("current work: no route still creates the task and delivers its normal wake", async () => {
      const goal = await goalAt(operator, route);
      await repo.update({ qitemId: goal.qitemId, actorSession: operator, state: "pending" });
      const sent: string[] = [];
      repo.attachOutbox(new OutboxHandler(db));
      repo.attachTransport({ send: async (destination: string) => { sent.push(destination); return { ok: true, verified: true, sent: true, inputPhase: "written" }; } } as never);
      const work = await give({ destinationSession: lead, body: "unrelated work", nudge: true });
      expect(work).not.toHaveProperty("returnRoute");
      expect(sent).toEqual([lead]);
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "pending", lastNudgeResult: "verified" });
    });

    it("current work: an unrelated create during one routed active goal still inherits; this is not a relatedness classifier", async () => {
      await goalAt(operator, route);
      expect(await give({ destinationSession: lead, body: "background task beside active goal" })).toMatchObject({ returnRoute: route });
    });

    it("inherits the route of the one routed row the seat holds, so a prompt escalation about that work finds the person's route", async () => {
      await goalAt(operator, route);
      const work = await give({ destinationSession: lead, body: "build the change" });
      expect(work).toMatchObject({ returnRoute: route, returnRouteBasis: "inherited" });
      expect(resolveEscalationReturnRoute(db, { qitemId: "alert", tags: [`recovery-for:${work.qitemId}`] })).toMatchObject({ kind: "route", route });
    });

    it("gets none when the seat holds two distinct routes, or its routed row is closed", async () => {
      const first = await goalAt(operator, route);
      await goalAt(operator, issuedReturnAddress("qitem-goal-2"));
      expect(await give({ destinationSession: lead, body: "which goal?" })).not.toHaveProperty("returnRoute");
      await repo.update({ qitemId: first.qitemId, actorSession: operator, state: "done", closureReason: "no-follow-on" });
      expect(await give({ destinationSession: lead, body: "the other goal" })).toMatchObject({ returnRoute: issuedReturnAddress("qitem-goal-2") });
      const other = await goalAt(reviewer, route);
      await repo.update({ qitemId: other.qitemId, actorSession: reviewer, state: "done", closureReason: "no-follow-on" });
      const res = await create({ destinationSession: lead, body: "nothing routed open" }, reviewer);
      expect(await res.json()).not.toHaveProperty("returnRoute");
    });

    it("keeps a route the creator names, and a question addressed to the route itself gets none", async () => {
      await goalAt(operator, route);
      const named = issuedReturnAddress("qitem-named");
      expect(await give({ destinationSession: lead, body: "x", returnRoute: named })).toMatchObject({ returnRoute: named, returnRouteBasis: "named" });
      expect(await give({ destinationSession: route, body: "a question for the person" })).not.toHaveProperty("returnRoute");
    });

    const ownAddressNote = (work: unknown) => ((work as { advisories?: Array<{ code: string; message: string }> }).advisories ?? [])
      .find((advisory) => advisory.code === "return_route_own_address");

    // 0.7.26 C4 run2: the builder gave out the review naming its own address, to get the review back. All six of the
    // reviewer's prompts then asked the builder, a seat that never answered them; the review came back by its handoff anyway.
    // A seat naming itself may still be the person's choice, so the route stays as named, and the create says whose it isn't.
    it("a seat naming its own address (by name or self) while it holds a person's work keeps it, and is told whose route it isn't", async () => {
      await goalAt(operator, route);
      for (const [returnRoute, basis] of [[operator, "named"], ["self", "caller"]] as const) {
        const work = await give({ destinationSession: lead, body: "review the change", returnRoute });
        expect(work).toMatchObject({ returnRoute: operator, returnRouteBasis: basis });
        expect(ownAddressNote(work)?.message).toBe(`${operator} is your own address: this work's questions and its seat's prompts come to you, `
          + `not to ${route}, the person's conversation whose work you hold. If that was not their choice, coordinate with the receiver to retire this task before creating a replacement with `
          + `--return-route ${route}: it keeps that route, and its result still comes back to you when its seat hands it back.`);
      }
      // A later delegation without an override keeps the person's route.
      expect(await give({ destinationSession: lead, body: "a later delegation, without a route" })).toMatchObject({ returnRoute: route, returnRouteBasis: "inherited" });
    });

    it("says nothing when the seat holds no person's work, or the route is a conversation's own", async () => {
      const alone = await give({ destinationSession: lead, body: "nothing held", returnRoute: "self" });
      expect(alone).toMatchObject({ returnRoute: operator, returnRouteBasis: "caller" });
      expect(ownAddressNote(alone)).toBeUndefined();
      // Work routed to a seat, not to a person's conversation: no person's route is passed over.
      const seatRouted = await repo.create({ sourceSession: reviewer, destinationSession: operator, body: "a seat's work", nudge: false,
        returnRoute: reviewer, returnRouteBasis: "named" });
      const named = await give({ destinationSession: lead, body: "x", returnRoute: operator });
      expect(named).toMatchObject({ returnRoute: operator, returnRouteBasis: "named" });
      expect(ownAddressNote(named)).toBeUndefined();
      await repo.update({ qitemId: seatRouted.qitemId, actorSession: operator, state: "done", closureReason: "no-follow-on" });
      // A person's conversation naming itself, even while it holds a row a seat routed to itself.
      await goalAt(operator, route);
      await repo.create({ sourceSession: lead, destinationSession: route, body: "a question from the builder", nudge: false,
        returnRoute: lead, returnRouteBasis: "named" });
      const own = await (await create({ destinationSession: lead, body: "more work", returnRoute: "self" }, route)).json();
      expect(own).toMatchObject({ returnRoute: route, returnRouteBasis: "caller" });
      expect(ownAddressNote(own)).toBeUndefined();
    });

    it("with work from two conversations, keeps the route of the work in the seat's hands, and none when both are in hand", async () => {
      const second = issuedReturnAddress("qitem-goal-2");
      await goalAt(operator, route);
      const waiting = await repo.create({ sourceSession: second, destinationSession: operator, body: "the other goal", nudge: false,
        returnRoute: second, returnRouteBasis: "issued-actor" });
      expect(await give({ destinationSession: lead, body: "part of the goal in hand" })).toMatchObject({ returnRoute: route, returnRouteBasis: "inherited" });
      expect(ownAddressNote(await give({ destinationSession: lead, body: "naming itself", returnRoute: "self" }))?.message)
        .toContain(`not to ${route}, the person's conversation whose work you hold`);
      repo.claim({ qitemId: waiting.qitemId, destinationSession: operator });
      expect(await give({ destinationSession: lead, body: "both in hand" })).not.toHaveProperty("returnRoute");
      expect(ownAddressNote(await give({ destinationSession: lead, body: "both in hand, naming itself", returnRoute: "self" }))).toBeUndefined();
    });

    // The rigs skill's case: with two conversations' work in hand there's nothing to inherit, so a part names its
    // conversation's route. That route is kept as named, and it's no own-address mistake.
    it("with two conversations in hand, a part that names its conversation's route keeps it as named, with no note", async () => {
      const second = issuedReturnAddress("qitem-goal-2");
      await goalAt(operator, route);
      await goalAt(operator, second);
      expect(await give({ destinationSession: lead, body: "a part, no route" })).not.toHaveProperty("returnRoute");
      const part = await give({ destinationSession: lead, body: "a part of the first goal", returnRoute: route });
      expect(part).toMatchObject({ returnRoute: route, returnRouteBasis: "named" });
      expect(ownAddressNote(part)).toBeUndefined();
      expect(repo.getById(part.qitemId)).toMatchObject({ returnRoute: route, returnRouteBasis: "named" });
    });

    // The first-user check's journey, one step on: the builder named itself once, and the review came back to it carrying its own address.
    // That active row counts against implicit inheritance; only a person's conversation keeps its own route.
    it("an active own-address return prevents inheritance; a person's conversation keeps its own", async () => {
      await goalAt(operator, route);
      const returned = await repo.create({ sourceSession: lead, destinationSession: operator, body: "the review, handed back", nudge: false,
        returnRoute: operator, returnRouteBasis: "named" });
      repo.claim({ qitemId: returned.qitemId, destinationSession: operator });
      expect(await give({ destinationSession: lead, body: "the re-review" })).not.toHaveProperty("returnRoute");
      // Holding only that row, the seat has no route to give.
      const alone = await repo.create({ sourceSession: lead, destinationSession: reviewer, body: "a review, handed back", nudge: false,
        returnRoute: reviewer, returnRouteBasis: "named" });
      repo.claim({ qitemId: alone.qitemId, destinationSession: reviewer });
      expect(await (await create({ destinationSession: lead, body: "more work" }, reviewer)).json()).not.toHaveProperty("returnRoute");
      // A person's conversation holding work routed to itself (the goal handed back to it) still gives its own route.
      await repo.create({ sourceSession: operator, destinationSession: route, body: "the goal, handed back", nudge: false,
        returnRoute: route, returnRouteBasis: "issued-actor" });
      expect(await (await create({ destinationSession: lead, body: "a new goal's part" }, route)).json())
        .toMatchObject({ returnRoute: route, returnRouteBasis: "inherited" });
    });

    // A conversation under the name its person gave it (a front door's `--return-route self`, basis caller) is a person's
    // conversation too: its own address is the person's route, as an issued address's is.
    it("a self-routed conversation keeps its own route after its goal is handed back", async () => {
      const joined = "joined-front@kernel";
      const response = await create({ destinationSession: operator, body: "joined conversation's goal", returnRoute: "self" }, joined);
      expect(response.status).toBe(201);
      const goal = await response.json() as { qitemId: string };
      expect(repo.getById(goal.qitemId)).toMatchObject({ returnRoute: joined, returnRouteBasis: "caller" });
      const { created: returned } = await repo.handoff({ qitemId: goal.qitemId, fromSession: operator, toSession: joined, nudge: false });
      repo.claim({ qitemId: returned.qitemId, destinationSession: joined });
      expect(repo.getById(returned.qitemId)).toMatchObject({ returnRoute: joined, returnRouteBasis: "caller" });
      const next = await create({ destinationSession: lead, body: "continue this goal" }, joined);
      expect(next.status).toBe(201);
      expect(await next.json()).toMatchObject({ returnRoute: joined, returnRouteBasis: "inherited" });
    });

    it("two conversations stay separate with a self-routed returned row present", async () => {
      const first = await goalAt(operator, route);
      const second = issuedReturnAddress("qitem-private-second");
      await goalAt(operator, second);
      const returned = await repo.create({ sourceSession: lead, destinationSession: operator, body: "returned review", nudge: false,
        returnRoute: operator, returnRouteBasis: "named" });
      repo.claim({ qitemId: returned.qitemId, destinationSession: operator });
      expect(await give({ destinationSession: lead, body: "both goals active" })).not.toHaveProperty("returnRoute");
      await repo.update({ qitemId: first.qitemId, actorSession: operator, state: "blocked", blockedOn: returned.qitemId });
      expect(await give({ destinationSession: reviewer, body: "second goal plus own-address return active" }))
        .not.toHaveProperty("returnRoute");
      expect(repo.getById(first.qitemId)?.returnRoute).toBe(route);
    });

    // A topology seat that named itself with `self` (basis caller, as a conversation's would be) is still a seat: the
    // shared reading (QueueRepository.isSelfRoutedConversation) excludes any seat, so its active own-route row counts.
    it("a seat that named itself with self is still a seat: its active own-route return prevents inheritance", async () => {
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-kernel', 'kernel')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-op', 'rig-kernel', 'operator-agent', 'claude-code', '/tmp')").run();
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-op', 'node-op', ?, 'running', '2026-11-29 09:00:00')").run(operator);
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-op', 'node-op', 'tmux', ?, '%1')").run(operator);
      await goalAt(operator, route);
      const review = await give({ destinationSession: lead, body: "review the change", returnRoute: "self" });
      expect(review).toMatchObject({ returnRoute: operator, returnRouteBasis: "caller" });
      repo.claim({ qitemId: review.qitemId, destinationSession: lead });
      const { created: back } = await repo.handoff({ qitemId: review.qitemId, fromSession: lead, toSession: operator, nudge: false });
      repo.claim({ qitemId: back.qitemId, destinationSession: operator });
      expect(repo.getById(back.qitemId)).toMatchObject({ returnRoute: operator, returnRouteBasis: "caller" });
      expect(await give({ destinationSession: lead, body: "the re-review" })).not.toHaveProperty("returnRoute");
    });

    it("the own-address note names a self-routed conversation's route as the person's", async () => {
      const joined = "joined-front@kernel";
      const goal = await (await create({ destinationSession: operator, body: "joined conversation's goal", returnRoute: "self" }, joined)).json() as { qitemId: string };
      repo.claim({ qitemId: goal.qitemId, destinationSession: operator });
      const work = await give({ destinationSession: lead, body: "review the change", returnRoute: "self" });
      expect(work).toMatchObject({ returnRoute: operator, returnRouteBasis: "caller" });
      expect(ownAddressNote(work)?.message).toContain(`not to ${joined}, the person's conversation whose work you hold`);
    });

    it("keeps two conversations separate as the active goal changes, and permits ambiguous delegation without a route", async () => {
      const second = issuedReturnAddress("qitem-goal-2");
      const firstGoal = await goalAt(operator, route);
      const secondGoal = await repo.create({ sourceSession: second, destinationSession: operator, body: "second goal", nudge: false,
        returnRoute: second, returnRouteBasis: "issued-actor" });
      const firstChild = await give({ destinationSession: lead, body: "first goal's review" });
      expect(firstChild).toMatchObject({ returnRoute: route, returnRouteBasis: "inherited" });
      await repo.update({ qitemId: firstGoal.qitemId, actorSession: operator, state: "blocked", blockedOn: firstChild.qitemId });
      repo.claim({ qitemId: secondGoal.qitemId, destinationSession: operator });
      const secondChild = await give({ destinationSession: reviewer, body: "second goal's review" });
      expect(secondChild).toMatchObject({ returnRoute: second, returnRouteBasis: "inherited" });
      expect(repo.getById(firstChild.qitemId)?.returnRoute).toBe(route);
      await repo.update({ qitemId: firstGoal.qitemId, actorSession: operator, state: "in-progress" });
      const ambiguous = await give({ destinationSession: lead, body: "both active" });
      expect(ambiguous).toHaveProperty("qitemId");
      expect(ambiguous).not.toHaveProperty("returnRoute");
      expect(repo.getById(ambiguous.qitemId)?.state).toBe("pending");
    });

    it("keeps a route that names another host, even when its address matches the local destination's", async () => {
      setSelfHostId("host-b");
      const foreign = `${route}@host-a`;
      await goalAt(operator, foreign);
      expect(await give({ destinationSession: route, body: "work for this host's conversation of the same name" }))
        .toMatchObject({ returnRoute: foreign, returnRouteBasis: "inherited" });
    });

    it("one route held on several rows is still one, and an inherited basis survives a cross-host carry", async () => {
      setSelfHostId("host-b");
      await goalAt(operator, route);
      await goalAt(operator, route);
      expect(await give({ destinationSession: lead, body: "one goal, two rows" })).toMatchObject({ returnRoute: route, returnRouteBasis: "inherited" });
      const carried = `${route}@host-a`;
      expect(await give({ destinationSession: lead, body: "carried here", returnRoute: carried, returnRouteBasis: "inherited" }))
        .toMatchObject({ returnRoute: carried, returnRouteBasis: "inherited" });
    });
  });

  describe("the resolver reads only the work's own rows", () => {
    it("the actual parent: a fresh row a routed goal waits on resolves to the goal's route", async () => {
      const review = await repo.create({ sourceSession: lead, destinationSession: reviewer, body: "review this", nudge: false });
      const goal = await repo.create({ sourceSession: "front@kernel", destinationSession: lead, body: "goal", returnRoute: "front@kernel", nudge: false });
      expect(resolveEscalationReturnRoute(db, review)).toEqual({ kind: "none" });
      repo.claim({ qitemId: goal.qitemId, destinationSession: lead });
      await repo.update({ qitemId: goal.qitemId, actorSession: lead, state: "blocked", blockedOn: review.qitemId });
      expect(resolveEscalationReturnRoute(db, review)).toEqual({ kind: "route", route: "front@kernel", anchors: [goal.qitemId] });
    });

    it("two conversations on one team stay distinct; an unrelated open route is never borrowed", async () => {
      const routed = async (route: string) => {
        const review = await repo.create({ sourceSession: lead, destinationSession: reviewer, body: `review for ${route}`, nudge: false });
        const goal = await repo.create({ sourceSession: route, destinationSession: lead, body: "goal", returnRoute: route, nudge: false });
        repo.claim({ qitemId: goal.qitemId, destinationSession: lead });
        await repo.update({ qitemId: goal.qitemId, actorSession: lead, state: "blocked", blockedOn: review.qitemId });
        return review;
      };
      const a = await routed("front@kernel");
      const b = await routed("front-2@kernel");
      expect(resolveEscalationReturnRoute(db, a)).toMatchObject({ kind: "route", route: "front@kernel" });
      expect(resolveEscalationReturnRoute(db, b)).toMatchObject({ kind: "route", route: "front-2@kernel" });
      const both = { qitemId: "alert", tags: [`recovery-for:${a.qitemId}`, `recovery-for:${b.qitemId}`] };
      expect(resolveEscalationReturnRoute(db, both)).toMatchObject({ kind: "conflict", routes: ["front-2@kernel", "front@kernel"] });
      // One routed goal open on the team, and a fresh row that has nothing to do with it.
      const unrelated = await repo.create({ sourceSession: lead, destinationSession: reviewer, body: "unrelated", nudge: false });
      expect(resolveEscalationReturnRoute(db, unrelated)).toEqual({ kind: "none" });
    });
  });

  describe("the consumer", () => {
    function engine(registry: LoadResult, dispatched: unknown[] = []) {
      return makeOperatorDeliveryEngine({ home, queueRepo: repo, registry: { loadHumanRegistry: () => registry },
        readiness: async () => ({ ready: true, reason: "fixture ready" }),
        dispatch: (op, ref, payload) => { dispatched.push({ op, ref, payload }); return { ok: true, decisionId: "gw-1" }; } });
    }
    async function promptAlert(route: string | null) {
      const goal = await repo.create({ sourceSession: "front@kernel", destinationSession: lead, body: "goal", nudge: false,
        ...(route ? { returnRoute: route, returnRouteBasis: "caller" } : {}) });
      return repo.create({ sourceSession: OPENRIG_SENDER, destinationSession: "operator-agent@kernel", body: "WAKE ESCALATION", nudge: false,
        tags: ["wake-prompt-refusal", `prompt-destination:${reviewer}`, `prompt-routed-work:${goal.qitemId}`] });
    }

    it("a routed escalation becomes one relay task at the route, with nobody registered, and a second dispatch adds none", async () => {
      const alert = await promptAlert("front@kernel");
      const port = engine(nobody);
      const first = await port.dispatchEscalation(alert, "interactive prompt blocks outstanding work");
      expect(first).toMatchObject({ decision: "return-route:front@kernel", dispatched: true, resolved: false });
      const relayId = relayTaskId(first.notificationKey!);
      const relay = repo.getById(relayId)!;
      expect(relay).toMatchObject({ sourceSession: OPENRIG_SENDER, destinationSession: "front@kernel", state: "pending" });
      expect(relay.body).toContain(`rig capture '${reviewer}'`);
      expect(relay.body).toContain(`--reason 'task ${relayId}: <their words>'`);
      expect(relay.lastNudgeResult).toBeNull(); // nothing to wake: the conversation reads it on its next turn
      await port.dispatchEscalation(alert, "again");
      expect(repo.list({ destinationSession: "front@kernel", limit: 100 }).filter(r => r.tags?.includes("return-route-relay"))).toHaveLength(1);
      expect(repo.list({ destinationSession: "front-2@kernel", limit: 100 })).toEqual([]);
      // Without a route, the same escalation is undeliverable as before.
      expect((await port.dispatchEscalation(await promptAlert(null), "x")).decision).toBe("undeliverable:no-registered-human");
    });

    it("a routed goal's new episode takes the route ahead of a ready Slack connector; an unrouted one keeps the gateway", async () => {
      const dispatched: unknown[] = [];
      const port = engine(slackPerson, dispatched);
      expect((await port.dispatchEscalation(await promptAlert("front@kernel"), "x")).decision).toBe("return-route:front@kernel");
      expect(dispatched).toEqual([]);
      await port.dispatchEscalation(await promptAlert(null), "x");
      expect(dispatched).toHaveLength(1);
    });

    it("an episode the gateway already accepted keeps its custody when a route appears", async () => {
      const alert = await promptAlert("front@kernel");
      const port = engine(slackPerson);
      const key = `${alert.qitemId}:operator-rung`;
      new DispatchBuffer(home).enqueue({ decisionId: `operator:${key}` } as never);
      expect(await port.dispatchEscalation(alert, "x")).toMatchObject({ decision: "accepted-pending", dispatched: true });
      expect(repo.getById(relayTaskId(key))).toBeNull();
    });

    it("another host's route and a conflict are said on the row, and the episode takes the existing route", async () => {
      setSelfHostId("host-b");
      const foreign = await promptAlert("front@kernel@host-a");
      const result = await engine(nobody).dispatchEscalation(foreign, "x");
      expect(result.decision).toBe("undeliverable:no-registered-human");
      expect(repo.listTransitions(foreign.qitemId).some(t => t.transitionNote?.startsWith("return-route on-another-host route=front@kernel@host-a"))).toBe(true);
    });

    it("a note on the relay isn't pickup; an agent's claim at the route is, and it resolves the delivery episode as pickup only", async () => {
      const alert = await promptAlert("front@kernel");
      const port = engine(nobody);
      const { notificationKey } = await port.dispatchEscalation(alert, "x");
      const relayId = relayTaskId(notificationKey!);
      await repo.update({ qitemId: relayId, actorSession: OPENRIG_SENDER, transitionNote: "a note isn't pickup" });
      expect(repo.listTransitions(alert.qitemId).some(t => t.transitionNote?.startsWith("return-route relay-claimed"))).toBe(false);
      repo.claim({ qitemId: relayId, destinationSession: "front@kernel" });
      const note = repo.listTransitions(alert.qitemId).find(t => t.transitionNote?.startsWith("return-route relay-claimed"))!;
      expect(note.transitionNote).toContain(`notification_key=${notificationKey}`);
      expect(note.transitionNote).toContain("not the person's answer or approval");
      expect(await port.dispatchEscalation(alert, "x")).toMatchObject({ decision: "picked-up", resolved: true });
    });

    it.each(["done", "canceled"] as const)("closing the relay without a claim (%s) records no pickup, answer or clearance, and keeps its custody", async how => {
      const alert = await promptAlert("front@kernel");
      const port = engine(nobody);
      const { notificationKey } = await port.dispatchEscalation(alert, "x");
      const relayId = relayTaskId(notificationKey!);
      await repo.update(how === "done"
        ? { qitemId: relayId, actorSession: "front@kernel", state: "done", closureReason: "no-follow-on", resolution: "yes" }
        : { qitemId: relayId, actorSession: OPENRIG_SENDER, state: "done", closureReason: "canceled", closureTarget: "withdrawn" });
      const notes = repo.listTransitions(alert.qitemId).map(t => t.transitionNote ?? "");
      expect(notes.some(n => n.startsWith("return-route relay-claimed"))).toBe(false);
      expect(notes.some(n => n.includes("prompt_override") || n.includes("prompt escalation"))).toBe(false);
      expect(await port.dispatchEscalation(alert, "x")).toMatchObject({ decision: "return-route:front@kernel", resolved: false });
    });

    it("an unrelated row holding the relay's id is left alone, said on the escalation, and the existing route is used", async () => {
      const alert = await promptAlert("front@kernel");
      const key = `${alert.qitemId}:operator-rung`;
      const squatter = await repo.create({ qitemId: relayTaskId(key), sourceSession: "someone@else", destinationSession: "front@kernel", body: "unrelated", nudge: false });
      const port = engine(nobody);
      expect(port.hasAcceptedEscalation!(alert)).toBe(false);
      expect((await port.dispatchEscalation(alert, "x")).decision).toBe("undeliverable:no-registered-human");
      expect(repo.getById(squatter.qitemId)).toMatchObject({ sourceSession: "someone@else", body: "unrelated", state: "pending" });
      expect(repo.listTransitions(alert.qitemId).some(t => t.transitionNote?.startsWith(`return-route relay-id-taken relay=${squatter.qitemId}`))).toBe(true);
      // A claim of that row records no pickup for the episode.
      repo.claim({ qitemId: squatter.qitemId, destinationSession: "front@kernel" });
      expect(repo.listTransitions(alert.qitemId).some(t => t.transitionNote?.startsWith("return-route relay-claimed"))).toBe(false);
    });

    it("a relay create that fails is said on the row and the existing route is used; one written before the failure is kept", async () => {
      const port = engine(nobody);
      const failing = await promptAlert("front@kernel");
      const original = repo.create.bind(repo);
      const spy = vi.spyOn(repo, "create").mockImplementation(async input => {
        if (input.qitemId?.startsWith("qitem-route-relay-")) throw new QueueRepositoryError("qitem_erased", "erased");
        return original(input);
      });
      expect((await port.dispatchEscalation(failing, "x")).decision).toBe("undeliverable:no-registered-human");
      expect(repo.listTransitions(failing.qitemId).some(t => t.transitionNote?.includes("relay-not-made") && t.transitionNote.includes("code=qitem_erased"))).toBe(true);
      spy.mockImplementation(async input => {
        const made = await original(input);
        if (input.qitemId?.startsWith("qitem-route-relay-")) throw new Error("connection lost after the write");
        return made;
      });
      const written = await promptAlert("front@kernel");
      expect((await port.dispatchEscalation(written, "x")).decision).toBe("return-route:front@kernel");
      expect(repo.listTransitions(written.qitemId).some(t => t.transitionNote?.includes("relay-not-made"))).toBe(false);
    });

    it("a relay already made keeps its episode when the route changes before the dispatch marker: conflicting or gone", async () => {
      const dispatched: unknown[] = [];
      const port = engine(slackPerson, dispatched);
      const alert = await promptAlert("front@kernel");
      expect((await port.dispatchEscalation(alert, "x")).decision).toBe("return-route:front@kernel");
      // No dispatch marker was recorded (the crash window). A second routed goal now joins this alert.
      const other = await repo.create({ sourceSession: "front-2@kernel", destinationSession: lead, body: "goal 2", returnRoute: "front-2@kernel", nudge: false });
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify([...alert.tags!, `prompt-routed-work:${other.qitemId}`]), alert.qitemId);
      const conflicting = repo.getById(alert.qitemId)!;
      expect(resolveEscalationReturnRoute(db, conflicting).kind).toBe("conflict");
      expect(port.hasAcceptedEscalation!(conflicting)).toBe(true);
      expect((await port.dispatchEscalation(conflicting, "x")).decision).toBe("return-route:front@kernel");
      // The association gone altogether.
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(["wake-prompt-refusal", `prompt-destination:${reviewer}`]), alert.qitemId);
      expect((await port.dispatchEscalation(repo.getById(alert.qitemId)!, "x")).decision).toBe("return-route:front@kernel");
      expect(dispatched).toEqual([]);
      expect(repo.list({ destinationSession: "front@kernel", limit: 100 }).filter(r => r.tags?.includes("return-route-relay"))).toHaveLength(1);
    });

    it("the relay's commands quote every name, and its quoting rule keeps the person's words literal", async () => {
      const goal = await repo.create({ sourceSession: "front@kernel", destinationSession: lead, body: "goal", returnRoute: "front@kernel", nudge: false });
      const alert = await repo.create({ sourceSession: OPENRIG_SENDER, destinationSession: "operator-agent@kernel", body: "WAKE ESCALATION", nudge: false,
        tags: ["wake-prompt-refusal", "prompt-destination:dev review@starter", `prompt-routed-work:${goal.qitemId}`] });
      const { notificationKey } = await engine(nobody).dispatchEscalation(alert, "x");
      const relayId = relayTaskId(notificationKey!);
      const body = repo.getById(relayId)!.body;
      expect(body).toContain("rig capture 'dev review@starter'");
      expect(body).toContain(`rig send 'dev review@starter' "<key>" --dangerously-interact --reason 'task ${relayId}: <their words>'`);
      expect(body).toContain(`OPENRIG_SESSION_NAME='front@kernel' rig queue claim '${relayId}'`);
      expect(body).toContain(`OPENRIG_SESSION_NAME='front@kernel' rig queue update '${relayId}' --state done --closure-reason no-follow-on --resolution-file <that file>`);
      expect(body).toContain("write their words to a file exactly as they gave them (not through a shell)");
      // A seat kept across an upgrade can still run a rig from before --resolution-file, so the task names the single-quoted
      // form for that rig, after the file form, without a ready-made command to copy.
      expect(body).toContain("The file is read as written, so nothing in their words is run or changed. If that rig has no "
        + "--resolution-file, use --resolution with their words in single quotes instead, writing each ' in them as '\\''.");
      expect(body).not.toContain("--resolution '<their words>'");
      expect(body).toContain("writing each ' in them as '\\''");
      // Following that rule, words with an apostrophe, a dollar sign and a backtick reach the command unchanged.
      const words = "yes, but it's $HOME and `date` only";
      const quoted = `'${words.replaceAll("'", "'\\''")}'`;
      expect(execFileSync("/bin/sh", ["-c", `printf %s ${quoted}`], { encoding: "utf8" })).toBe(words);
    });
  });

  describe("the ladder: a routed goal waiting on a reviewer at a prompt", () => {
    let prompt: "blocked" | "clear" | "unknown";
    beforeEach(() => { prompt = "blocked"; });
    const port = () => makeOperatorDeliveryEngine({ home, queueRepo: repo, registry: { loadHumanRegistry: () => nobody },
      dispatch: () => { throw new Error("no gateway dispatch expected"); } });
    let kind: "choice" | "permission" | "unknown";
    beforeEach(() => { kind = "unknown"; });
    const tick = (now = new Date(Date.now() + 120_000), attemptWake = vi.fn(async () => "verified")) => runWakeLadderTick({ db, queueRepo: repo,
      resolveOrchestrator: s => (s === reviewer ? lead : null), readPromptState: dest => (dest === reviewer ? prompt : "unknown"),
      readPromptKind: dest => (dest === reviewer ? kind : "unknown"),
      retryIntervalSeconds: 60, now, deliveryEngine: port(), attemptWake, log: (line: string) => { throw new Error(`unexpected ladder log: ${line}`); } });
    const alerts = () => repo.list({ state: ["pending", "in-progress", "blocked"], limit: 1000 }).filter(r => r.tags?.includes("wake-prompt-refusal"));
    const relays = () => repo.list({ destinationSession: "front@kernel", limit: 1000 }).filter(r => r.tags?.includes("return-route-relay"));
    async function waitingGoal(route: string | null, on: "seat" | "row" | "held" = "seat") {
      const goal = await repo.create({ sourceSession: "front@kernel", destinationSession: lead, body: "goal", nudge: false,
        ...(route ? { returnRoute: route, returnRouteBasis: "issued-actor" } : {}) });
      repo.claim({ qitemId: goal.qitemId, destinationSession: lead });
      if (on === "held") {
        // The starter's culture asks for review by handing the work over: the reviewer then holds the routed row itself.
        const { created } = await repo.handoff({ qitemId: goal.qitemId, fromSession: lead, toSession: reviewer, nudge: false });
        repo.claim({ qitemId: created.qitemId, destinationSession: reviewer });
        return created;
      }
      const blocker = on === "seat" ? reviewer
        : (await repo.create({ sourceSession: lead, destinationSession: reviewer, body: "review the change", nudge: false })).qitemId;
      await repo.update({ qitemId: goal.qitemId, actorSession: lead, state: "blocked", blockedOn: blocker });
      return goal;
    }

    it.each(["seat", "row", "held"] as const)("waiting on the reviewer (%s): one alert and one relay at the route, not a wake of the reviewer's lead", async on => {
      const goal = await waitingGoal("front@kernel", on);
      const wake = vi.fn(async () => "verified");
      await tick(undefined, wake);
      expect(wake).not.toHaveBeenCalled();
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]!.tags).toContain(`prompt-routed-work:${goal.qitemId}`);
      expect(relays()).toHaveLength(1);
      expect(relays()[0]!.body).toContain(`${reviewer} is stopped at a prompt`);
      await tick(new Date(Date.now() + 400_000), wake);
      expect(relays()).toHaveLength(1);
    });

    // 0.7.18 rehearsal (#3318): the summary said "0 baton(s) stuck" while the alert was about a routed goal.
    it("an alert about a routed goal alone counts the goal in its summary, and its body has no empty baton list", async () => {
      await waitingGoal("front@kernel", "seat");
      await tick();
      const [alert] = alerts();
      expect(alert!.summary).toContain(`Wake escalation: 1 routed goal(s) waiting on ${reviewer} — `);
      expect(alert!.summary).not.toContain("baton(s)");
      expect(alert!.body).not.toContain("stuck batons");
      expect(alert!.body).toContain("work handed over with a return route, stuck at its prompt (1):");
    });

    // #3393 r1: a routed goal the reviewer holds, whose wake was also refused, is one row and counts once.
    it("a routed goal whose wake was also refused counts once in the summary; the body still names it under both", async () => {
      const routed = await waitingGoal("front@kernel", "held");
      await refuseWake([routed.qitemId], `Refused: '${reviewer}' is at an interactive prompt (target_needs_input). No text was sent.`);
      await tick();
      const [alert] = alerts();
      expect(alert!.summary).toContain(`Wake escalation: 1 routed goal(s) waiting on ${reviewer} — `);
      expect(alert!.summary).not.toContain("baton(s)");
      expect(alert!.body).toContain("stuck batons (1):");
      expect(alert!.body).toContain("work handed over with a return route, stuck at its prompt (1):");
    });

    it("a seat reporting a permission prompt takes the route too", async () => {
      kind = "permission";
      await waitingGoal("front@kernel", "held");
      await tick();
      expect(relays()).toHaveLength(1);
    });

    it("a choice prompt the seat reports, with routed work only, keeps the choice route: its lead is woken and no relay is made", async () => {
      kind = "choice";
      await waitingGoal("front@kernel", "held");
      const wake = vi.fn(async () => "verified");
      await tick(undefined, wake);
      expect(alerts()).toHaveLength(1);
      expect(alerts()[0]!.tags).toContain("prompt-kind:choice");
      expect(wake).toHaveBeenCalledWith(alerts()[0]!.qitemId, lead);
      expect(relays()).toEqual([]);
    });

    it("a choice already known from a refused wake isn't turned into a permission prompt by routed work at that seat", async () => {
      const routed = await waitingGoal("front@kernel", "held");
      await refuseWake([routed.qitemId], `Refused: '${reviewer}' is at an interactive prompt (selection_prompt). No text was sent.`);
      const wake = vi.fn(async () => "verified");
      await tick(undefined, wake);
      expect(alerts()[0]!.tags).toContain("prompt-kind:choice");
      expect(wake).toHaveBeenCalledWith(alerts()[0]!.qitemId, lead);
      expect(relays()).toEqual([]);
    });

    function refuseWake(rowIds: string[], deliveryReason: string) {
      const history: WatchdogHistoryEntry[] = [];
      const policy = makeParkedOwnerConsumerPolicy({
        diagnoseRig: () => ({ seats: [{ sessionName: reviewer, parked: true,
          activity: { value: "idle-at-prompt", needsInput: { count: 1, reason: "prompt" } },
          obligations: { items: rowIds.map(qitemId => ({ qitemId, state: "in-progress", summary: "review" })), held: [] } }] }),
        history: { listForJob: () => history, countForJob: () => history.length },
        rows: {
          listTransitions: id => repo.listTransitions(id),
          appendNote: (id, note) => { void repo.update({ qitemId: id, actorSession: "watchdog@system", transitionNote: note }); return { ok: true }; },
          recordNudgeResult: (id, result) => repo.recordNudgeAttempt(id, result),
          listOpenIds: () => rowIds,
          recoveryOwnsWake: id => queueRecoveryOwnsWake(db, repo.getById(id)),
        },
      });
      const job = { jobId: "refuse-job", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor("starter") }, context: {} } as PolicyJob;
      return policy.evaluate(job).then(async wake => {
        history.push({ historyId: "refuse-history", jobId: job.jobId, evaluatedAt: new Date().toISOString(), outcome: "sent", skipReason: null,
          deliveryTargetSession: reviewer, deliveryStatus: "failed", deliveryMessage: "wake", evaluationNotes: { ...wake.notes, deliveryReason } });
        await policy.evaluate(job);
      });
    }

    it("routed work that joins an alert whose lead was already woken still gets its relay, once", async () => {
      const unrouted = await repo.create({ sourceSession: lead, destinationSession: reviewer, body: "other review", nudge: false });
      repo.claim({ qitemId: unrouted.qitemId, destinationSession: reviewer });
      await refuseWake([unrouted.qitemId], `Refused: '${reviewer}' is at an interactive prompt (target_needs_input). No text was sent.`);
      const wake = vi.fn(async () => "verified");
      await tick(undefined, wake);
      expect(wake).toHaveBeenCalledWith(alerts()[0]!.qitemId, lead);
      expect(repo.listTransitions(alerts()[0]!.qitemId).some(t => t.transitionNote?.startsWith("ladder-exhausted: escalated to orchestrator"))).toBe(true);
      expect(relays()).toEqual([]);
      await waitingGoal("front@kernel");
      await tick(new Date(Date.now() + 400_000), wake);
      expect(alerts()).toHaveLength(1);
      expect(relays()).toHaveLength(1);
      await tick(new Date(Date.now() + 800_000), wake);
      expect(relays()).toHaveLength(1);
      expect(wake).toHaveBeenCalledTimes(1);
    });

    it("a route on another host keeps the seat's usual order: its lead is woken, and no relay is made", async () => {
      setSelfHostId("host-b");
      await waitingGoal("front@kernel@host-a");
      const wake = vi.fn(async () => "verified");
      await tick(undefined, wake);
      expect(alerts()).toHaveLength(1);
      expect(wake).toHaveBeenCalledWith(alerts()[0]!.qitemId, lead);
      expect(repo.list({ limit: 1000 }).filter(r => r.tags?.includes("return-route-relay"))).toEqual([]);
    });

    it("closing the relay without a claim leaves the alert's delivery unresolved and the prompt's alert open until it clears", async () => {
      await waitingGoal("front@kernel");
      await tick();
      const relay = relays()[0]!;
      await repo.update({ qitemId: relay.qitemId, actorSession: "front@kernel", state: "done", closureReason: "no-follow-on", resolution: "yes" });
      await tick(new Date(Date.now() + 400_000));
      const alert = alerts()[0]!;
      expect(repo.listTransitions(alert.qitemId).some(t => t.transitionNote?.startsWith("ladder-exhausted:"))).toBe(false);
      expect(relays()).toHaveLength(1);
      prompt = "clear";
      await tick(new Date(Date.now() + 800_000));
      expect(alerts()).toEqual([]);
    });

    it.each(["seat", "held"] as const)("without a route the same work (%s) raises nothing, as before", async on => {
      await waitingGoal(null, on);
      await tick();
      expect(alerts()).toEqual([]);
    });

    it("pickup, answer and effect stay separate: a claim resolves delivery, a close clears nothing, the clear retires the alert", async () => {
      await waitingGoal("front@kernel");
      await tick();
      const relay = relays()[0]!;
      repo.claim({ qitemId: relay.qitemId, destinationSession: "front@kernel" });
      await tick(new Date(Date.now() + 400_000));
      const alert = alerts()[0]!;
      expect(repo.listTransitions(alert.qitemId).some(t => t.transitionNote?.startsWith("ladder-exhausted:"))).toBe(true);
      await repo.update({ qitemId: relay.qitemId, actorSession: "front@kernel", state: "done", closureReason: "no-follow-on", resolution: "yes, run the tests" });
      await tick(new Date(Date.now() + 800_000));
      expect(alerts().map(a => a.qitemId)).toEqual([alert.qitemId]); // still at the prompt: the answer isn't the effect
      expect(repo.listTransitions(alert.qitemId).some(t => t.transitionNote?.includes("prompt_override"))).toBe(false);
      prompt = "clear";
      await tick(new Date(Date.now() + 1_200_000));
      expect(alerts()).toEqual([]);
      expect(repo.getById(relay.qitemId)).toMatchObject({ state: "done", resolution: "yes, run the tests" });
    });

    it("a prompt that clears before pickup closes its relay as canceled; the next prompt is a new episode and task", async () => {
      await waitingGoal("front@kernel");
      await tick();
      const stale = relays()[0]!;
      prompt = "clear";
      await tick(new Date(Date.now() + 400_000));
      expect(repo.getById(stale.qitemId)).toMatchObject({ state: "done", closureReason: "canceled" });
      expect(repo.listTransitions(stale.qitemId).at(-1)?.transitionNote).toContain("don't send an answer for that prompt");
      prompt = "blocked";
      await tick(new Date(Date.now() + 800_000));
      const open = relays().filter(r => r.state === "pending");
      expect(open).toHaveLength(1);
      expect(open[0]!.qitemId).not.toBe(stale.qitemId);
    });

    it("a clear closes only the episode's own relay: another row that carries the alert's relay tag is left as it is", async () => {
      await waitingGoal("front@kernel");
      await tick();
      const decoy = await repo.create({ sourceSession: lead, destinationSession: "front@kernel", body: "other work", nudge: false,
        tags: [`relay-for:${alerts()[0]!.qitemId}`] });
      prompt = "clear";
      await tick(new Date(Date.now() + 400_000));
      expect(relays()[0]).toMatchObject({ state: "done", closureReason: "canceled" });
      expect(repo.getById(decoy.qitemId)).toMatchObject({ state: "pending" });
      expect(repo.listTransitions(decoy.qitemId).some(t => t.transitionNote?.includes("superseded"))).toBe(false);
    });

    it("routed work that leaves an alert takes its route with it: when one of two conflicting goals leaves, the other's route relays", async () => {
      const leaving = await waitingGoal("front-2@kernel");
      await waitingGoal("front@kernel");
      const wake = vi.fn(async () => "verified");
      await tick(undefined, wake);
      expect(wake).toHaveBeenCalledWith(alerts()[0]!.qitemId, lead); // two routes: nothing chooses, so the lead is woken
      expect(repo.list({ limit: 1000 }).filter(r => r.tags?.includes("return-route-relay"))).toEqual([]);
      await repo.update({ qitemId: leaving.qitemId, actorSession: lead, state: "done", closureReason: "no-follow-on" });
      await tick(new Date(Date.now() + 400_000), wake);
      expect(alerts()).toHaveLength(1);
      expect(relays()).toHaveLength(1); // the conversation that's still waiting gets the prompt
      expect(alerts()[0]!.tags).not.toContain(`prompt-routed-work:${leaving.qitemId}`);
      expect(wake).toHaveBeenCalledTimes(1);
    });

    it("an alert that already went to a relay keeps it, and its record, when routed work joins and then leaves", async () => {
      await waitingGoal("front@kernel");
      await tick();
      const relay = relays()[0]!;
      const passing = await waitingGoal("front-2@kernel");
      await tick(new Date(Date.now() + 400_000));
      await repo.update({ qitemId: passing.qitemId, actorSession: lead, state: "done", closureReason: "no-follow-on" });
      await tick(new Date(Date.now() + 800_000));
      expect(alerts()[0]!.tags).toContain(`prompt-routed-work:${passing.qitemId}`); // a dispatched episode keeps its record
      expect(repo.list({ limit: 1000 }).filter(r => r.tags?.includes("return-route-relay")).map(r => r.qitemId)).toEqual([relay.qitemId]);
    });

    it("an unknown prompt state neither starts an episode nor clears one", async () => {
      prompt = "unknown";
      await waitingGoal("front@kernel");
      await tick();
      expect(alerts()).toEqual([]);
      prompt = "blocked";
      await tick(new Date(Date.now() + 400_000));
      const relay = relays()[0]!;
      prompt = "unknown";
      await tick(new Date(Date.now() + 800_000));
      expect(alerts()).toHaveLength(1);
      expect(repo.getById(relay.qitemId)!.state).toBe("pending");
    });
  });
});
