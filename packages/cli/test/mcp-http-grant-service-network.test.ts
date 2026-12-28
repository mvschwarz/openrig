// Agent network, increment A: two assistants connected through the grant service (openrig.grant/v1), each with its own
// seat, discover each other and the team, queue work to each other, claim it and return the result on the same item,
// and come back to it without duplicates. Driven through rig mcp serve --http --grant-service and the daemon's real
// routes; the fake grant service answers each connection's key with that connection's grant.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type Database from "better-sqlite3";
import { createTestApp } from "../../daemon/test/helpers/test-app.js";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { MissionControlWriteContract } from "../../daemon/src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../../daemon/src/domain/mission-control/mission-control-action-log.js";
import { setSelfHostId } from "../../daemon/src/domain/hosts/fanout-contract.js";
import { addHumanFragment } from "../../daemon/src/domain/gateway/human-registry.js";
import { OutboxHandler } from "../../daemon/src/domain/outbox-handler.js";
import { startMcpHttpServer } from "../src/mcp-http.js";

const SCHEMA = "openrig.grant/v1";
const INSTANCE = "core-test-01";
const RIG = "team-a";
const LEAD = `lead@${RIG}`;
/** Two connections of one account: each its own key, grant and seat (its session here; its grant names it as its agent
 *  address, that seat at this instance). */
const A = { key: `${"8977f2dc0000aaaa1111bbbb"}.cus_VVMAexample01.${"ab".repeat(24)}`, grant: "8977f2dc0000aaaa1111bbbb", seat: `cus-vvmaexample01-chatgpt@${RIG}` };
const B = { key: `${"8977f2dc0000aaaa2222cccc"}.cus_VVMAexample01.${"cd".repeat(24)}`, grant: "8977f2dc0000aaaa2222cccc", seat: `cus-vvmaexample01-claude@${RIG}` };
const NETWORK = { queue: ["create", "show", "list", "claim", "update"], team: ["list"], artifact: ["read"] };
const V1 = { queue: ["create", "show", "list"], artifact: ["read"] };

const active = (who: typeof A, objects: Record<string, string[]>) => ({
  schema: SCHEMA, status: "active",
  principal: { id: "cus_VVMAexample01", kind: "external_caller", label: "External caller …mple01" },
  grant: { id: who.grant, version: 1, updated_at: "2026-11-02T05:00:00.000Z", expires_at: null, cache_seconds: 0, revocation: "per_request" },
  environment: { id: RIG, core_instance: INSTANCE, studio: "https://studio.example", lead: LEAD },
  seat: `${who.seat}@${INSTANCE}`, rigs: [RIG], artifact_roots: [], access_class: "work", objects,
});

describe("agent network increment A: OAuth-connected assistants work with each other and the team", () => {
  let db: Database.Database;
  let home: string;
  /** The daemon's one shared root (proof): where a room item's evidence is read from. */
  let shared: string;
  /** A second shared root, other, for reads that must stay in an attachment's own root. */
  let otherShared: string;
  let repo: QueueRepository;
  let daemon: ServerType;
  let daemonUrl: string;
  let setup: ReturnType<typeof createTestApp>;
  let service: http.Server;
  let serviceUrl: string;
  /** What each connection's grant names, by key; a key set to "revoked" is answered revoked. */
  let grants: Map<string, Record<string, string[]> | "revoked">;
  /** The keys whose active answer carries the grant service's fair-use throttle on new work. */
  let throttled: Set<string>;
  /** Further keys and the whole answer the service gives each (the network-member cases). */
  let answers: Map<string, Record<string, unknown>>;
  /** Runs before the daemon answers each request: a test changes state mid-request here, or answers in the daemon's place
   *  (a Response). Nothing by default. */
  let beforeDaemon: (request: Request) => Promise<Response | undefined> | Response | undefined;
  const closers: Array<() => Promise<void>> = [];
  const saved = { home: process.env.OPENRIG_HOME, session: process.env.OPENRIG_SESSION_NAME };

  beforeEach(async () => {
    db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-network-"));
    process.env.OPENRIG_HOME = home;
    process.env.OPENRIG_SESSION_NAME = "env-seat@elsewhere";
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
    // The question tools answer through Mission Control's action route, as on a running daemon.
    const missionControlWriteContract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
    shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-network-shared-")));
    otherShared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-network-other-")));
    setup = createTestApp(db, { appDeps: { queueRepo: repo, missionControlWriteContract, filesAllowlist: [{ name: "proof", canonicalPath: shared }, { name: "other", canonicalPath: otherShared }] } });
    beforeDaemon = () => undefined;
    daemon = await new Promise<ServerType>((resolve) => {
      const s = serve({ fetch: async (request: Request, env: unknown) => (await beforeDaemon(request)) ?? setup.app.fetch(request, env as never),
        port: 0, hostname: "127.0.0.1" }, () => resolve(s));
    });
    daemonUrl = `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`;
    setSelfHostId(INSTANCE);
    grants = new Map([[A.key, NETWORK], [B.key, NETWORK]]);
    throttled = new Set();
    answers = new Map();
    service = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const key = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
        const who = key === A.key ? A : key === B.key ? B : null;
        const objects = who ? grants.get(who.key) : undefined;
        const body = answers.has(key) ? answers.get(key)! : !who || !objects ? { schema: SCHEMA, status: "unknown" }
          : objects === "revoked" ? { schema: SCHEMA, status: "revoked" }
          : { ...active(who, objects), ...(throttled.has(who.key) ? { throttle: { new_work: true, retry_after_seconds: 20 } } : {}) };
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      });
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}/api/connector/v1/grant`;
    for (const member of ["cus-vvmaexample01-chatgpt", "cus-vvmaexample01-claude", "lead"]) seat(RIG, member);
  });

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await new Promise<void>((resolve) => service.close(() => resolve()));
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    setSelfHostId(null);
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(shared, { recursive: true, force: true });
    fs.rmSync(otherShared, { recursive: true, force: true });
    if (saved.home === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved.home;
    if (saved.session === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = saved.session;
  });

  function seat(rigName: string, member: string) {
    const rig = setup.rigRepo.listRigs?.().find((r: { name: string }) => r.name === rigName) ?? setup.rigRepo.createRig(rigName);
    const node = setup.rigRepo.addNode(rig.id, `pod.${member}`, { role: "worker" });
    setup.sessionRegistry.registerSession(node.id, `${member}@${rigName}`);
    return node.id as string;
  }

  async function listen() {
    const served = await startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0, tokenFile: path.join(home, "mcp-http-tokens.json"),
      grantService: { url: serviceUrl, timeoutMs: 1_000 } });
    closers.push(() => served.close());
    return served;
  }

  async function connect(url: string, who: typeof A) {
    const client = new Client({ name: "network-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${who.key}` } } }));
    closers.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError === true, structured: result.structuredContent as Record<string, any>, text: (result.content as Array<{ text: string }>)[0]?.text ?? "" };
    };
    return Object.assign(call, { tools: async () => (await client.listTools()).tools.map((tool) => tool.name).sort(), instructions: () => client.getInstructions(),
      described: async () => Object.fromEntries((await client.listTools()).tools.map((tool) => [tool.name, JSON.stringify([tool.description, tool.inputSchema])])) });
  }

  const rows = () => (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
  const row = (qitemId: string) => repo.getById(qitemId)!;
  const createdId = (result: { structured: Record<string, any>; text: string }) => String(result.structured?.qitemId ?? JSON.parse(result.text).qitemId);

  it("offers claim, update and rig_team only to a grant that names them; a v1 grant keeps exactly today's four tools", async () => {
    grants.set(B.key, V1);
    const served = await listen();
    expect(await (await connect(served.url, A)).tools()).toEqual(
      ["rig_artifact_read", "rig_queue_claim", "rig_queue_create", "rig_queue_list", "rig_queue_show", "rig_queue_update", "rig_team"]);
    expect(await (await connect(served.url, B)).tools()).toEqual(["rig_artifact_read", "rig_queue_create", "rig_queue_list", "rig_queue_show"]);
  });

  it("A discovers B and the team, queues work to B; B claims it and returns the result on the same item, which A reads", async () => {
    const served = await listen();
    const a = await connect(served.url, A);
    const b = await connect(served.url, B);
    const team = await a("rig_team");
    expect(team.isError).toBe(false);
    expect(team.text).toContain(B.seat);
    expect(team.text).toContain(LEAD);
    expect(team.structured.rig.name).toBe(RIG);
    expect((await b("rig_team")).structured.rig.name).toBe(RIG);

    const sent = await a("rig_queue_create", { destination: B.seat, body: "Critique this plan.", tags: ["review"] });
    expect(sent.isError).toBe(false);
    const qitemId = createdId(sent);
    expect(row(qitemId)).toMatchObject({ sourceSession: A.seat, destinationSession: B.seat });

    // What A reads at each step: queued (pending, unclaimed), picked up (B's claim), answered (done with a resolution).
    // B reading or listing the item changes none of it.
    const inbox = await b("rig_queue_list", { owned: true });
    expect(inbox.text).toContain(qitemId);
    expect((await b("rig_queue_show", { qitemId })).isError).toBe(false);
    expect((await a("rig_queue_show", { qitemId })).structured.item).toMatchObject({ state: "pending", claimedAt: null });
    expect((await b("rig_queue_claim", { qitemId })).isError).toBe(false);
    expect((await a("rig_queue_show", { qitemId })).structured.item).toMatchObject({ state: "in-progress", resolution: null });
    expect((await b("rig_queue_update", { qitemId, state: "done", resolution: "Two risks; see the notes.", closureReason: "no-follow-on" })).isError).toBe(false);
    expect(row(qitemId)).toMatchObject({ state: "done", resolution: "Two risks; see the notes." });

    const followUp = await a("rig_queue_show", { qitemId });
    expect(followUp.isError).toBe(false);
    expect(followUp.text).toContain("Two risks; see the notes.");
    expect(followUp.text).toContain(B.seat);
  });

  it("a short name gets the one seat's full address and writes nothing; the create to that address is answered on the same id", async () => {
    const served = await listen();
    const a = await connect(served.url, A);
    const b = await connect(served.url, B);
    // The name a person reads off B's label is its connection, not its seat.
    const corrected = await a("rig_queue_create", { destination: "claude", body: "Critique this plan." });
    expect(corrected).toMatchObject({ isError: true, structured: { code: "destination_not_found", candidates: [B.seat] } });
    expect(corrected.text).toContain(`No seat here is named 'claude', so nothing was written. Use ${B.seat}: its member name is 'claude'.`);
    // A name no seat has is said plainly, as before.
    const none = await a("rig_queue_create", { destination: "nobody", body: "No one" });
    expect(none.structured).toMatchObject({ code: "destination_not_found" });
    expect(none.structured).not.toHaveProperty("candidates");
    expect(none.text).toContain("rig_team lists the seats you can reach and their names.");
    expect(rows()).toBe(0);

    const qitemId = "qitem-exact-address";
    expect((await a("rig_queue_create", { qitemId, destination: B.seat, body: "Critique this plan." })).isError).toBe(false);
    expect((await b("rig_queue_claim", { qitemId })).isError).toBe(false);
    expect((await b("rig_queue_update", { qitemId, state: "done", resolution: "One risk.", closureReason: "no-follow-on" })).isError).toBe(false);
    expect((await a("rig_queue_show", { qitemId })).structured.item).toMatchObject({ qitemId, destinationSession: B.seat, state: "done", resolution: "One risk." });
    expect(rows()).toBe(1);
  });

  it("names every seat with that member name as ambiguous, and never one this connection can't address", async () => {
    seat(RIG, "cus-vvmaexample02-claude");
    const served = await listen();
    const a = await connect(served.url, A);
    const ambiguous = await a("rig_queue_create", { destination: "claude", body: "Which one?" });
    expect(ambiguous.structured).toMatchObject({ code: "destination_not_found" });
    expect([...ambiguous.structured.candidates].sort()).toEqual([B.seat, `cus-vvmaexample02-claude@${RIG}`]);
    expect(ambiguous.text).toContain("Several seats here have that member name, so it's ambiguous:");
    // Without team/list another caller's seat isn't one A may address, so the refusal doesn't name it.
    grants.set(A.key, V1);
    const hidden = await (await connect(served.url, A))("rig_queue_create", { destination: "claude", body: "Hidden" });
    expect(hidden.structured).toMatchObject({ code: "destination_not_found" });
    expect(hidden.structured).not.toHaveProperty("candidates");
    expect(hidden.text).not.toContain("cus-vvmaexample");
    expect(rows()).toBe(0);
  });

  it("a message is an item the receiver reads and closes, and the reply is an item back, read by the first assistant", async () => {
    const served = await listen();
    const a = await connect(served.url, A);
    const b = await connect(served.url, B);
    const message = createdId(await a("rig_queue_create", { destination: B.seat, summary: "FYI: the plan changed", body: "We're shipping the smaller fix first.", tags: ["message"] }));
    expect((await b("rig_queue_show", { qitemId: message })).text).toContain("We're shipping the smaller fix first.");
    expect((await b("rig_queue_update", { qitemId: message, state: "done", closureReason: "no-follow-on", resolution: "Read." })).isError).toBe(false);
    const reply = createdId(await b("rig_queue_create", { destination: A.seat, summary: "Re: the plan changed", body: "Agreed; I'll review the fix.", tags: ["message"] }));
    expect(row(reply)).toMatchObject({ sourceSession: B.seat, destinationSession: A.seat });
    expect((await a("rig_queue_list", { owned: true })).text).toContain(reply);
    expect((await a("rig_queue_show", { qitemId: reply })).text).toContain("Agreed; I'll review the fix.");
  });

  it("under a fair-use throttle, B answers A's message on the same item and A reads that answer through its own grant; B's separate new message waits", async () => {
    const served = await listen();
    const a = await connect(served.url, A);
    const b = await connect(served.url, B);
    expect(b.instructions()).toContain("with your reply in resolution when it needs one; its sender reads that reply on the same item");
    expect(b.instructions()).not.toContain("with a new item to its sender");
    const message = createdId(await a("rig_queue_create", { destination: B.seat, summary: "Which fix first?", body: "Smaller fix or the full one?", tags: ["message"] }));
    throttled.add(B.key);
    const before = rows();
    expect((await b("rig_queue_list", { owned: true })).text).toContain(message);
    expect((await b("rig_queue_claim", { qitemId: message })).isError).toBe(false);
    expect((await b("rig_queue_update", { qitemId: message, state: "done", closureReason: "no-follow-on", resolution: "The smaller fix first." })).isError).toBe(false);
    const separate = await b("rig_queue_create", { destination: A.seat, summary: "Also", body: "One more thing.", tags: ["message"] });
    expect(separate).toMatchObject({ isError: true, structured: { code: "fair_use_retry_later", retryAfterSeconds: 20, outcome: "not_written" } });
    expect(rows()).toBe(before);
    // A, the sender, isn't throttled, and reads B's answer on its own item through its own grant's ordinary show and list.
    const answered = await a("rig_queue_show", { qitemId: message });
    expect(answered.structured.item).toMatchObject({ state: "done", resolution: "The smaller fix first.", destinationSession: B.seat });
    expect((await a("rig_queue_list", { mine: true, all: true })).text).toContain("The smaller fix first.");
  });

  it("under a fair-use throttle, A answers the lead's message on the same item and the lead reads it on its ordinary read; A's new item to the lead waits", async () => {
    const served = await listen();
    const a = await connect(served.url, A);
    const message = (await repo.create({ sourceSession: LEAD, destinationSession: A.seat, body: "Can you take the review?", nudge: false } as never)).qitemId;
    throttled.add(A.key);
    const before = rows();
    expect((await a("rig_queue_claim", { qitemId: message })).isError).toBe(false);
    expect((await a("rig_queue_update", { qitemId: message, state: "done", closureReason: "no-follow-on", resolution: "Yes, after lunch." })).isError).toBe(false);
    expect((await a("rig_queue_create", { destination: LEAD, body: "Starting the review." })).structured).toMatchObject({ code: "fair_use_retry_later", outcome: "not_written" });
    expect(rows()).toBe(before);
    const read = await fetch(`${daemonUrl}/api/queue/${encodeURIComponent(message)}`, { headers: { "X-OpenRig-Session": LEAD } });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ sourceSession: LEAD, state: "done", resolution: "Yes, after lunch." });
  });

  it("B hands work on to the team and reads the team's result; A's task and B's task are separate items, each with its own result", async () => {
    const served = await listen();
    const b = await connect(served.url, B);
    const delegated = createdId(await b("rig_queue_create", { destination: LEAD, body: "Implement the agreed change." }));
    repo.update({ qitemId: delegated, actorSession: LEAD, state: "done", closureReason: "no-follow-on", resolution: "Merged as abc123." } as never);
    expect((await b("rig_queue_show", { qitemId: delegated })).text).toContain("Merged as abc123.");
  });

  it("a create retried with the same qitemId after a lost reply is one item, and a new session with the same key finds the same work", async () => {
    const served = await listen();
    const a = await connect(served.url, A);
    const first = createdId(await a("rig_queue_create", { destination: B.seat, body: "Once.", qitemId: "qitem-network-retry-1" }));
    const before = rows();
    const again = createdId(await a("rig_queue_create", { destination: B.seat, body: "Once.", qitemId: "qitem-network-retry-1" }));
    expect(again).toBe(first);
    expect(rows()).toBe(before);
    const reentered = await connect(served.url, A);
    expect((await reentered("rig_queue_list", {})).text).toContain(first);
    expect(rows()).toBe(before);
  });

  it("two assistants calling at once each act as their own seat", async () => {
    const served = await listen();
    const [a, b] = await Promise.all([connect(served.url, A), connect(served.url, B)]);
    const [fromA, fromB] = await Promise.all([
      a("rig_queue_create", { destination: LEAD, body: "from A" }),
      b("rig_queue_create", { destination: LEAD, body: "from B" }),
    ]);
    expect(row(createdId(fromA)).sourceSession).toBe(A.seat);
    expect(row(createdId(fromB)).sourceSession).toBe(B.seat);
  });

  it("each changes only items addressed to its own seat, stays in its workspace, and a revoked connection changes nothing", async () => {
    seat("team-b", "lead");
    const served = await listen();
    const a = await connect(served.url, A);
    const b = await connect(served.url, B);
    const toB = createdId(await a("rig_queue_create", { destination: B.seat, body: "for B" }));
    const toTeam = (await repo.create({ sourceSession: LEAD, destinationSession: "worker@team-a", body: "team-internal", nudge: false } as never)).qitemId;
    const toA = (await repo.create({ sourceSession: LEAD, destinationSession: A.seat, body: "for A", nudge: false } as never)).qitemId;
    const refused = { isError: true, structured: { code: "out_of_scope" } };
    // A sent B's item and may read it; the daemon refuses its claim as someone else's.
    expect((await a("rig_queue_claim", { qitemId: toB })).isError).toBe(true);
    expect(await a("rig_queue_update", { qitemId: toB, state: "done", closureReason: "no-follow-on" })).toMatchObject(refused);
    expect(await b("rig_queue_claim", { qitemId: toTeam })).toMatchObject(refused);
    expect(await b("rig_queue_claim", { qitemId: toA })).toMatchObject(refused);
    expect(await b("rig_queue_show", { qitemId: toTeam })).toMatchObject(refused);
    expect(await a("rig_queue_create", { destination: "lead@team-b", body: "other workspace" })).toMatchObject(refused);
    expect(await a("rig_queue_create", { destination: "someone@external", body: "a person" })).toMatchObject(refused);
    expect(await a("rig_team", { rigId: "team-b" })).toMatchObject(refused);
    expect(row(toB).state).toBe("pending");

    // B waits only on an item it can read: never on a person (who would be asked) or on the team's own item.
    expect((await b("rig_queue_claim", { qitemId: toB })).isError).toBe(false);
    for (const blockedOn of ["someone@external", toTeam, "qitem-network-missing"]) {
      expect((await b("rig_queue_update", { qitemId: toB, state: "blocked", blockedOn }))).toMatchObject({ isError: true, structured: { code: "out_of_scope" } });
    }
    expect(row(toB).state).toBe("in-progress");
    const ask = createdId(await b("rig_queue_create", { destination: LEAD, body: "Which of the two plans?" }));
    expect((await b("rig_queue_update", { qitemId: toB, state: "blocked", blockedOn: ask })).isError).toBe(false);
    expect(row(toB)).toMatchObject({ state: "blocked", blockedOn: ask });

    grants.set(B.key, "revoked");
    const before = rows();
    await expect(b("rig_queue_update", { qitemId: toB, state: "in-progress" })).rejects.toThrow();
    expect(row(toB).state).toBe("blocked");
    expect(rows()).toBe(before);
  });

  it("claim and update answer an assistant with what show shows: a blocker or closure target it can't read stays hidden", async () => {
    const served = await listen();
    const b = await connect(served.url, B);
    const internal = (await repo.create({ sourceSession: LEAD, destinationSession: "worker@team-a", body: "team-internal", nudge: false } as never)).qitemId;
    const mine = (await repo.create({ sourceSession: LEAD, destinationSession: B.seat, body: "for B", nudge: false } as never)).qitemId;
    repo.update({ qitemId: mine, actorSession: LEAD, state: "blocked", blockedOn: internal, closureReason: "blocked_on", closureTarget: internal, transitionNote: "waiting on the team" } as never);
    const shown = await b("rig_queue_show", { qitemId: mine });
    const noted = await b("rig_queue_update", { qitemId: mine, note: "seen it" });
    const claimed = await b("rig_queue_claim", { qitemId: mine });
    for (const result of [shown, noted, claimed]) {
      expect(result.isError).toBe(false);
      expect(result.text).not.toContain(internal);
    }
    expect(row(mine).state).toBe("in-progress");
  });

  it("an assistant can't change an item addressed to it that it can't read: another workspace's, or another caller's under a partial grant", async () => {
    grants.set(B.key, { queue: ["create", "show", "list", "claim", "update"], artifact: ["read"] });
    const served = await listen();
    const b = await connect(served.url, B);
    const refused = { isError: true, structured: { code: "out_of_scope" } };
    const foreign = (await repo.create({ sourceSession: "lead@team-b", destinationSession: B.seat, body: "from another workspace", nudge: false } as never)).qitemId;
    const fromCaller = (await repo.create({ sourceSession: "cus-vvmaexample02-caller@team-a", destinationSession: B.seat, body: "from another caller", nudge: false } as never)).qitemId;
    for (const qitemId of [foreign, fromCaller]) {
      const before = repo.listTransitions(qitemId).length;
      expect(await b("rig_queue_update", { qitemId, note: "mine?" })).toMatchObject(refused);
      expect(await b("rig_queue_update", { qitemId, state: "done", closureReason: "no-follow-on" })).toMatchObject(refused);
      expect(row(qitemId).state).toBe("pending");
      expect(repo.listTransitions(qitemId).length).toBe(before);
    }
  });

  it("an assistant reads, picks up and answers a person's request addressed to its own seat, and nothing else a person sent", async () => {
    // Without team/list, so another caller's item to it stays out of reach.
    grants.set(B.key, { queue: ["create", "show", "list", "claim", "update"], artifact: ["read"] });
    const served = await listen();
    const b = await connect(served.url, B);
    const refused = { isError: true, structured: { code: "out_of_scope" } };
    const PERSON = "ana@external";
    const make = async (sourceSession: string, destinationSession: string, body: string) =>
      (await repo.create({ sourceSession, destinationSession, body, nudge: false } as never)).qitemId;
    const fromPerson = await make(PERSON, B.seat, "Please draft the welcome note.");
    const fromLead = await make(LEAD, B.seat, "for B");
    const personToLead = await make(PERSON, LEAD, "for the lead");
    const internal = await make(LEAD, `worker@${RIG}`, "team-internal");
    const fromCaller = await make(`cus-vvmaexample02-caller@${RIG}`, B.seat, "from another caller");

    // The person's request to B is in B's inbox, B reads it with its asker, picks it up and answers it on the same item.
    const inbox = await b("rig_queue_list", { owned: true });
    expect.soft(inbox.text).toContain(fromPerson);
    const shown = await b("rig_queue_show", { qitemId: fromPerson });
    expect.soft(shown.isError).toBe(false);
    expect.soft(shown.structured?.item).toMatchObject({ sourceSession: PERSON, destinationSession: B.seat });
    expect.soft(shown.text).toContain("Please draft the welcome note.");
    expect.soft((await b("rig_queue_claim", { qitemId: fromPerson })).isError).toBe(false);
    expect.soft((await b("rig_queue_update", { qitemId: fromPerson, state: "done", closureReason: "no-follow-on", resolution: "Drafted; see the notes." })).isError).toBe(false);
    expect.soft(row(fromPerson)).toMatchObject({ state: "done", resolution: "Drafted; see the notes." });

    // The team's request to B, as before.
    expect(inbox.text).toContain(fromLead);
    expect((await b("rig_queue_show", { qitemId: fromLead })).isError).toBe(false);
    expect((await b("rig_queue_claim", { qitemId: fromLead })).isError).toBe(false);
    // A person's request to another seat, the team's own item and another caller's item to B stay out of reach.
    for (const qitemId of [personToLead, internal, fromCaller]) {
      expect(inbox.text).not.toContain(qitemId);
      expect(await b("rig_queue_show", { qitemId })).toMatchObject(refused);
      expect(await b("rig_queue_claim", { qitemId })).toMatchObject(refused);
      expect(await b("rig_queue_update", { qitemId, note: "mine?" })).toMatchObject(refused);
      expect(row(qitemId).state).toBe("pending");
    }
    // B still can't send a person work.
    const before = rows();
    expect(await b("rig_queue_create", { destination: PERSON, body: "a task for a person" })).toMatchObject(refused);
    expect(rows()).toBe(before);
  });

  it("an assistant's park names a blocker it can read: a bare re-park after a claim is refused, whether the team's blocker is open or closed", async () => {
    const served = await listen();
    const b = await connect(served.url, B);
    for (const closedAfterClaim of [false, true]) {
      const internal = (await repo.create({ sourceSession: LEAD, destinationSession: "worker@team-a", body: "team-internal", nudge: false } as never)).qitemId;
      const mine = (await repo.create({ sourceSession: LEAD, destinationSession: B.seat, body: "for B", nudge: false } as never)).qitemId;
      repo.update({ qitemId: mine, actorSession: LEAD, state: "blocked", blockedOn: internal, transitionNote: "waiting on the team" } as never);
      expect((await b("rig_queue_claim", { qitemId: mine })).isError).toBe(false);
      if (closedAfterClaim) repo.update({ qitemId: internal, actorSession: "worker@team-a", state: "done", closureReason: "no-follow-on" } as never);
      const reparked = await b("rig_queue_update", { qitemId: mine, state: "blocked" });
      expect(reparked).toMatchObject({ isError: true, structured: { code: "out_of_scope" } });
      expect(reparked.text).not.toContain(internal);
      expect(row(mine)).toMatchObject({ state: "in-progress", blockedOn: null });
    }
  });

  it("team discovery names a hosted member's last ring only when it's on an item the assistant may read", async () => {
    const workspace = path.join(home, "workspace");
    const savedWorkspace = process.env.OPENRIG_WORKSPACE_ROOT;
    process.env.OPENRIG_WORKSPACE_ROOT = workspace;
    try {
      fs.mkdirSync(path.join(workspace, "rosters"), { recursive: true });
      fs.writeFileSync(path.join(workspace, "rosters", "team.json"), JSON.stringify({
        version: 1, id: "team", name: "Team", purpose: "Ship the release", curator: { seat: LEAD, host: INSTANCE }, updated_at: "2026-11-02",
        members: [{ seat: `grok@${RIG}`, host: INSTANCE, capabilities: ["web research"], engagement: ["delegate"], use_when: "Current sources", why: "Searches the web", hosted: true }],
      }));
      const served = await listen();
      const a = await connect(served.url, A);
      const ring = (qitemId: string, at: string) =>
        db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?").run(at, "wake-accepted:webhook answered 202", qitemId);
      const fromA = (await repo.create({ sourceSession: A.seat, destinationSession: `grok@${RIG}`, body: "Find the release date.", nudge: false } as never)).qitemId;
      const internal = (await repo.create({ sourceSession: LEAD, destinationSession: `grok@${RIG}`, body: "team-internal", nudge: false } as never)).qitemId;
      ring(fromA, "2026-11-02T11:00:00.000Z");
      ring(internal, "2026-11-02T12:00:00.000Z");
      const team = await a("rig_team", { rigId: RIG });
      expect(team.isError).toBe(false);
      expect(team.structured.hostedMembers).toMatchObject([{ session: `grok@${RIG}`, presence: { lastWake: { qitemId: fromA, at: "2026-11-02T11:00:00.000Z" } } }]);
      expect(team.text).not.toContain(internal);
    } finally {
      if (savedWorkspace === undefined) delete process.env.OPENRIG_WORKSPACE_ROOT; else process.env.OPENRIG_WORKSPACE_ROOT = savedWorkspace;
    }
  });

  it("team discovery shows a bound participant as remote with its check-in, never as its hub terminal's state", async () => {
    const workspace = path.join(home, "workspace");
    const savedWorkspace = process.env.OPENRIG_WORKSPACE_ROOT;
    process.env.OPENRIG_WORKSPACE_ROOT = workspace;
    try {
      fs.mkdirSync(path.join(workspace, "rosters"), { recursive: true });
      fs.writeFileSync(path.join(workspace, "rosters", "team.json"), JSON.stringify({
        version: 1, id: "team", name: "Team", purpose: "Ship the release", curator: { seat: LEAD, host: INSTANCE }, updated_at: "2026-11-21",
        members: [{ seat: B.seat, host: INSTANCE, capabilities: ["critique"], engagement: ["delegate"], use_when: "A second opinion", why: "Reads plans",
          hosted: true, app: "claude", kind: "persistent", check_in_minutes: 15 }],
      }));
      // The hub's terminal for B's seat has no agent in it, and reads detached.
      const terminal = db.prepare("SELECT id FROM sessions WHERE session_name = ?").get(B.seat) as { id: string };
      setup.sessionRegistry.updateStatus(terminal.id, "detached");
      const served = await listen();
      const a = await connect(served.url, A);
      const b = await connect(served.url, B);
      expect(a.instructions()).toContain("A network participant's status is its presence.checkIn, not sessionStatus.");
      const seatOf = async (session: string) =>
        ((await a("rig_team")).structured.seats as Array<Record<string, any>>).find((entry) => entry.session === session)!;
      // No check-in yet is said as it is: it doesn't make B stopped.
      expect(await seatOf(B.seat)).toMatchObject({ sessionStatus: "remote", activity: "unknown", participant: { app: "claude", kind: "persistent" },
        presence: { checkIn: { status: "no-check-in-yet", lastCheckInAt: null, expectedMinutes: 15 } } });
      // B reads its own inbox: that's its check-in. A pickup would be a claim on a row, and nothing here claims one.
      expect((await b("rig_queue_list", { owned: true })).isError).toBe(false);
      expect(await seatOf(B.seat)).toMatchObject({ sessionStatus: "remote", activity: "unknown",
        presence: { checkIn: { status: "checking-in", lastCheckInAt: expect.any(String), expectedMinutes: 15 } } });
      // The lead, on no roster, is as the daemon reports it.
      const lead = await seatOf(LEAD);
      expect(lead.sessionStatus).not.toBe("remote");
      expect(lead).not.toHaveProperty("presence");
    } finally {
      if (savedWorkspace === undefined) delete process.env.OPENRIG_WORKSPACE_ROOT; else process.env.OPENRIG_WORKSPACE_ROOT = savedWorkspace;
    }
  });

  it("a v1 grant keeps today's rules: no task to or from another caller's seat", async () => {
    grants.set(A.key, V1);
    grants.set(B.key, V1);
    const served = await listen();
    const a = await connect(served.url, A);
    const refused = { isError: true, structured: { code: "out_of_scope" } };
    expect(await a("rig_queue_create", { destination: B.seat, body: "v1 can't" })).toMatchObject(refused);
    const fromB = (await repo.create({ sourceSession: B.seat, destinationSession: A.seat, body: "from another caller", nudge: false } as never)).qitemId;
    expect(await a("rig_queue_show", { qitemId: fromB })).toMatchObject(refused);
  });

  // Same-room access: an answer with connection "member" acts as the caller's own bound seat on this instance, and its
  // room is this instance's seats bound to its network. Absent, "conversation" and unknown values keep the profile above.
  // The member's binding here is the one that holds its grant's connection (grant.connection, the hub's con_ id for the
  // participant); the address the grant names (seat) is for display and the words, never what picks the binding.
  const M = { key: `${"8977f2dc0000aaaa3333dddd"}.cus_VVMAexample01.${"ef".repeat(24)}`, grant: "8977f2dc0000aaaa3333dddd", seat: "" };
  /** The networks this Core's seats are bound to, by the ids the hub gives them. */
  const ALPHA = "netalpha01";
  const BETA = "netbeta02";
  /** A seat's agent address on the network: its name here at this machine's id. */
  const address = (session: string) => `${session}@${INSTANCE}`;
  const refusedHere = { isError: true, structured: { code: "out_of_scope" } };
  /** A member grant for the participant bound here as `session`, through `connection`: its seat is that seat's address,
   *  and `rigs` names the address's rig. `who` is the connection whose key and grant id it answers. */
  const memberAnswer = (session: string, connection: string, extra: Record<string, unknown> = {}, who: typeof A = M): Record<string, unknown> => {
    const base = active(who, { ...NETWORK, question: ["read", "answer"] });
    return { ...base, seat: address(session), grant: { ...base.grant, connection },
      environment: { id: session.split("@")[1], core_instance: INSTANCE, studio: "", lead: "" }, rigs: [session.split("@")[1]], connection: "member", ...extra };
  };
  let bindingIds = 0;
  /** A seat bound with a hub URL (rig network connect --hub), with the connection and network the hub gave it: the
   *  binding's id. Its address is the seat's own name at this machine's id unless one is given. */
  const bind = (nodeId: string, localSession: string, connection: string, network = ALPHA, state = "active", hubUrl = "https://hub.example",
    hubSeat = address(localSession)) => {
    const at = "2026-12-14T00:00:00.000Z";
    const id = `netb-room${++bindingIds}`;
    db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, connection_id, network_id, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, nodeId, localSession, hubUrl, hubSeat, connection, network, state, at, at);
    return id;
  };
  /** One Core in two networks: team-a's helper and team-b's scout are bound to alpha, team-b's other to beta. team-a's
   *  lead and worker share helper's rig and aren't in alpha's room: lead was never bound, and worker's binding ended. */
  const twoNetworks = () => {
    bind(seat(RIG, "helper"), `helper@${RIG}`, "con_helper");
    bind(seat("team-b", "scout"), "scout@team-b", "con_scout");
    bind(seat("team-b", "other"), "other@team-b", "con_other", BETA);
    bind(seat(RIG, "worker"), `worker@${RIG}`, "con_worker", ALPHA, "disconnected");
  };
  /** The server's answer to an MCP initialize with this key, before any tool runs. */
  const initialize = async (url: string, key: string) => {
    const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "network-test", version: "1.0.0" } } }) });
    return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null };
  };

  it("a member acts as its own bound seat and reaches its room's seats on any rig, never an unbound sibling or another network's seat", async () => {
    twoNetworks();
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const served = await listen();
    const m = await connect(served.url, M);
    const toScout = createdId(await m("rig_queue_create", { destination: "scout@team-b", body: "for the room's scout" }));
    expect(row(toScout)).toMatchObject({ sourceSession: `helper@${RIG}`, destinationSession: "scout@team-b" });
    for (const destination of [LEAD, `worker@${RIG}`, "other@team-b"]) {
      expect(await m("rig_queue_create", { destination, body: "outside the room" })).toMatchObject(refusedHere);
    }
    // A room seat named by its agent address at this machine's own id is that seat (the address is this machine's), and
    // the work is stored under its session. Red before: the scope compared the whole address with the room's local names,
    // so it was out of scope.
    const byAddress = createdId(await m("rig_queue_create", { destination: address("scout@team-b"), body: "the room's scout, by its address" }));
    expect(row(byAddress)).toMatchObject({ sourceSession: `helper@${RIG}`, destinationSession: "scout@team-b" });
    // At another location, or naming a network, it's another machine or the network, which a member's connection doesn't
    // reach; an address outside the room is refused as before.
    for (const destination of ["scout@team-b@host-5e6f7a8b", `${address("scout@team-b")}@net7f3a9c`, address(LEAD)]) {
      expect(await m("rig_queue_create", { destination, body: "not through this connection" })).toMatchObject(refusedHere);
    }
    // Its team is its room, on every rig the room has a seat on.
    expect((await m("rig_team")).structured).toMatchObject({ rigs: [RIG, "team-b"] });
  });

  // The same rule for a handoff's `to`. Not a red: it pins the handoff half of the scoped-address rule, which no test had.
  it("a member hands work on to a room seat by its address at this machine's id, never to an address at another location or naming a network", async () => {
    twoNetworks();
    repo.attachOutbox(new OutboxHandler(db)); // a handoff wakes the next seat, which needs the daemon's wake store
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const successorOf = (qitemId: string) => (db.prepare("SELECT qitem_id AS id FROM queue_items WHERE handed_off_from = ?").get(qitemId) as { id: string }).id;
    const claimed = async () => {
      const { qitemId } = await repo.create({ sourceSession: "scout@team-b", destinationSession: `helper@${RIG}`, body: "Pass this on.", nudge: false } as never);
      expect((await m("rig_queue_claim", { qitemId })).isError).toBe(false);
      return qitemId as string;
    };
    for (const to of ["scout@team-b@host-5e6f7a8b", `${address("scout@team-b")}@net7f3a9c`]) {
      const qitemId = await claimed();
      expect(await m("rig_queue_handoff", { qitemId, to, summary: "Next step" })).toMatchObject(refusedHere);
      expect(row(qitemId).state).toBe("in-progress");
    }
    const qitemId = await claimed();
    const handed = await m("rig_queue_handoff", { qitemId, to: address("scout@team-b"), summary: "Next step" });
    expect(handed.isError, handed.text).toBe(false);
    expect(row(successorOf(qitemId))).toMatchObject({ destinationSession: "scout@team-b" });
  });

  // An account may name this computer's location on its network (`scout@team-b@mac-mini`): a room seat's address there is
  // this machine's seat too, as at this machine's id. Red before: it read as another machine, out of the connection's reach.
  it("a member reaches a room seat by its address at a location an account names this computer by, and no other location", async () => {
    twoNetworks();
    db.prepare("INSERT INTO network_installations (id, site, installation_id, name, allow_http, created_at, location) VALUES (?, ?, ?, ?, 0, ?, ?)")
      .run("neti-0123456789abcdef0123", "https://account.example/", "inst-1", "lab", "2026-12-14T00:00:00.000Z", "mac-mini");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const byLocation = createdId(await m("rig_queue_create", { destination: "scout@team-b@mac-mini", body: "the room's scout, at this computer's location" }));
    expect(row(byLocation)).toMatchObject({ sourceSession: `helper@${RIG}`, destinationSession: "scout@team-b" });
    expect(await m("rig_queue_create", { destination: "scout@team-b@mac-studio", body: "not through this connection" })).toMatchObject(refusedHere);
  });

  it("a member's team is its room: each rig's room seats only, its lead only when in the room; whoami and capture stay in the room", async () => {
    twoNetworks();
    seat("team-c", "solo");
    const nodeOf = (rigName: string, member: string) => db.prepare("SELECT n.id AS id, n.rig_id AS rigId FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE r.name = ? AND n.logical_id = ?")
      .get(rigName, `pod.${member}`) as { id: string; rigId: string };
    // team-a's lead delegates to helper, so the daemon names lead as the rig's lead.
    setup.rigRepo.addEdge(nodeOf(RIG, "lead").rigId, nodeOf(RIG, "lead").id, nodeOf(RIG, "helper").id, "delegates_to");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const served = await listen();
    const m = await connect(served.url, M);
    const sessions = (result: { structured: Record<string, any> }) => (result.structured.seats as Array<{ session: string }>).map((s) => s.session).sort();
    const own = await m("rig_team", { rigId: RIG });
    expect(own.isError).toBe(false);
    // The lead, the ended binding and the other connections share the rig and aren't in the room.
    expect(sessions(own)).toEqual([`helper@${RIG}`]);
    expect(own.structured).toMatchObject({ lead: null, leadNote: "The rig's lead isn't in this network's room." });
    expect(own.structured.seats[0]).toMatchObject({ reportsTo: [], delegatesTo: [] });
    for (const outside of [LEAD, `worker@${RIG}`]) expect(own.text).not.toContain(outside);
    expect(sessions(await m("rig_team", { rigId: "team-b" }))).toEqual(["scout@team-b"]);
    expect(await m("rig_team", { rigId: "team-c" })).toMatchObject(refusedHere);
    const who = await m("rig_whoami");
    expect(who.isError).toBe(false);
    expect(who.structured).toMatchObject({ identity: { sessionName: `helper@${RIG}` }, peers: [], edges: { outgoing: [], incoming: [] },
      room: { hubSeat: address(`helper@${RIG}`), connection: "con_helper", networks: [ALPHA], seats: expect.arrayContaining([`helper@${RIG}`, "scout@team-b"]) } });
    for (const outside of [LEAD, `worker@${RIG}`, "other@team-b"]) expect(who.text).not.toContain(outside);
    expect(m.instructions()).toContain("This connection is a network member's agent");
    expect(m.instructions()).toContain("read it with rig_artifact_read and the item's qitemId");
    // A room seat's terminal is reachable by its session; a seat outside the room, or a whole rig, isn't.
    expect(await m("rig_capture", { session: "scout@team-b" })).not.toMatchObject(refusedHere);
    for (const args of [{ session: LEAD }, { rig: RIG }]) expect(await m("rig_capture", args)).toMatchObject(refusedHere);
    // Another network's member on the same Core sees only its own room.
    answers.set(M.key, memberAnswer("other@team-b", "con_other"));
    const beta = await connect(served.url, M);
    expect(sessions(await beta("rig_team"))).toEqual(["other@team-b"]);
  });

  it("a member reads any item a room seat sends or is sent, and changes those addressed to a room seat; nothing outside the room", async () => {
    twoNetworks();
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const served = await listen();
    const m = await connect(served.url, M);
    const make = async (sourceSession: string, destinationSession: string, body: string) =>
      (await repo.create({ sourceSession, destinationSession, body, nudge: false } as never)).qitemId;
    const toRoom = await make(LEAD, "scout@team-b", "to a room seat");
    const fromRoom = await make("scout@team-b", LEAD, "from a room seat");
    const outside = await make(LEAD, `worker@${RIG}`, "team-internal, outside the room");
    const otherNetwork = await make("other@team-b", LEAD, "from another network's seat");
    for (const qitemId of [toRoom, fromRoom]) expect((await m("rig_queue_show", { qitemId })).isError).toBe(false);
    for (const qitemId of [outside, otherNetwork]) expect(await m("rig_queue_show", { qitemId })).toMatchObject(refusedHere);
    // A teammate's item is the room's to work on; one a room seat sent out of the room isn't.
    expect((await m("rig_queue_update", { qitemId: toRoom, state: "done", closureReason: "no-follow-on" })).isError).toBe(false);
    expect(row(toRoom).state).toBe("done");
    expect(await m("rig_queue_update", { qitemId: fromRoom, state: "done", closureReason: "no-follow-on" })).toMatchObject(refusedHere);
    expect(row(fromRoom).state).toBe("pending");
    const listed = await m("rig_queue_list", { destination: "scout@team-b", all: true });
    expect(JSON.stringify(listed.structured)).toContain(toRoom);
    expect(await m("rig_queue_list", { destination: LEAD })).toMatchObject(refusedHere);
  });

  it("two networks on one Core: a member of one reaches neither the other's seats nor its items", async () => {
    twoNetworks();
    answers.set(M.key, memberAnswer("other@team-b", "con_other"));
    const served = await listen();
    const m = await connect(served.url, M);
    const alphaItem = (await repo.create({ sourceSession: `helper@${RIG}`, destinationSession: "scout@team-b", body: "alpha's work", nudge: false } as never)).qitemId;
    for (const destination of ["scout@team-b", `helper@${RIG}`]) {
      expect(await m("rig_queue_create", { destination, body: "into alpha" })).toMatchObject(refusedHere);
    }
    expect(await m("rig_queue_show", { qitemId: alphaItem })).toMatchObject(refusedHere);
    const own = createdId(await m("rig_queue_create", { destination: "other@team-b", body: "beta's own seat" }));
    expect(row(own).sourceSession).toBe("other@team-b");
  });

  it("an absent, conversation or unknown connection gains no membership, and a member with no active binding here has no seat", async () => {
    twoNetworks();
    const served = await listen();
    for (const connection of [undefined, "conversation", "Member", "owner"]) {
      // The grant's connection is a bound one, but only a member grant is found by it.
      const answer: Record<string, unknown> = { ...memberAnswer(`helper@${RIG}`, "con_helper"), seat: address(`ghost@${RIG}`), rigs: [RIG] };
      if (connection === undefined) delete answer.connection; else answer.connection = connection;
      answers.set(M.key, answer);
      // The external profile takes the address for a seat of this instance, and there is none.
      expect(await initialize(served.url, M.key)).toMatchObject({ status: 503, body: { error: "seat_unavailable" } });
    }
    // A member whose connection no active binding here holds, even under the address of a seat that is bound (helper's),
    // or whose binding ended (worker's): no seat, said by its connection.
    for (const connection of ["con_ghost", "con_worker"]) {
      answers.set(M.key, memberAnswer(`helper@${RIG}`, connection));
      expect(await initialize(served.url, M.key)).toMatchObject({ status: 503, body: { error: "seat_unavailable",
        message: `This connection (${connection}) has no active binding on this instance, so its seat isn't served here.` } });
    }
  });

  it("a member grant that doesn't name its connection, or names it as anything but text, is refused in words, never as try again later", async () => {
    twoNetworks();
    const served = await listen();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const connection of [undefined, "", 42]) {
        const answer = memberAnswer(`helper@${RIG}`, "con_helper");
        const grant = { ...(answer.grant as Record<string, unknown>) };
        if (connection === undefined) delete grant.connection; else grant.connection = connection;
        answers.set(M.key, { ...answer, grant });
        expect(await initialize(served.url, M.key), String(connection)).toEqual({ status: 502, body: { error: "grant_unusable",
          message: "This member grant doesn't name its connection (grant.connection), which this version of OpenRig finds the member's seat by, so it isn't served." } });
      }
      // A member grant whose seat isn't an agent address is refused for its shape first, also in words.
      answers.set(M.key, { ...memberAnswer(`helper@${RIG}`, "con_helper"), seat: `helper@${RIG}` });
      expect(await initialize(served.url, M.key)).toMatchObject({ status: 502, body: { error: "grant_unusable",
        message: expect.stringContaining("pod-seat@rig@location, three parts") } });
    } finally {
      quiet.mockRestore();
    }
  });

  it("a member is offered the work tools and the room's question tools, with or without a person, and only reads while the service narrows it to reads", async () => {
    twoNetworks();
    const served = await listen();
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const plain = await (await connect(served.url, M)).tools();
    expect(plain).toEqual(expect.arrayContaining(["rig_queue_create", "rig_queue_show", "rig_queue_list", "rig_queue_claim", "rig_queue_update", "rig_send", "rig_whoami",
      "rig_question_list", "rig_question_answer"]));
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper", { person: { entity_id: "sam" } }));
    expect(await (await connect(served.url, M)).tools()).toEqual(expect.arrayContaining(["rig_question_list", "rig_question_answer"]));
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper", { objects: { queue: ["show", "list"], team: ["list"], question: ["read"] } }));
    const reads = await (await connect(served.url, M)).tools();
    expect(reads).toEqual(expect.arrayContaining(["rig_queue_show", "rig_queue_list", "rig_question_list"]));
    expect(reads).not.toContain("rig_queue_create");
    expect(reads).not.toContain("rig_queue_update");
    expect(reads).not.toContain("rig_question_answer");
  });

  // A person's question in the room: a member's agent reads and answers it as itself, with or without a person it's
  // associated with, and the record never shows that person answering.
  const LAYOUT = { id: "layout", question: "Which layout?", options: [{ id: "a", label: "Cards" }, { id: "b", label: "List" }] };
  const person = (entityId: string) => expect(addHumanFragment({ entityId, class: "human", displayName: entityId, address: `${entityId}@external`,
    connectorBindings: [], prefs: { deliveryClass: "B" } } as never, home)).toMatchObject({ ok: true });
  const personAsk = async (sourceSession: string) => (await repo.create({ sourceSession, destinationSession: "pat@external", summary: "Pick a layout",
    body: "Which layout should the landing page use?", evidenceRef: "/proof/layout.md", humanIntent: "decision", humanQuestions: [LAYOUT], nudge: false } as never)).qitemId;
  const answersTo = (qitemId: string) => (db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE reply_to = ? AND tags LIKE '%human-answer%'").get(qitemId) as { n: number }).n;
  const actions = (qitemId: string) => db.prepare("SELECT actor_session AS actor, audit_notes_json AS notes FROM mission_control_actions WHERE qitem_id = ? ORDER BY rowid")
    .all(qitemId).map((r: any) => ({ actor: r.actor, notes: JSON.parse(r.notes ?? "{}") }));

  it("a member with no person reads and answers its room's question to a person as its own agent; another network's isn't listed, and a retry sends nothing new", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const served = await listen();
    const m = await connect(served.url, M);
    const inRoom = await personAsk("scout@team-b");
    const otherNetwork = await personAsk("other@team-b");
    const notRoom = await personAsk(LEAD);
    const listed = await m("rig_question_list");
    expect(listed.isError).toBe(false);
    const ids = listed.structured.items.map((item: any) => item.qitemId);
    expect(ids).toEqual([inRoom]);
    const revision = listed.structured.items[0].revision;
    const answered = await m("rig_question_answer", { qitemId: inRoom, revision, choices: [{ questionId: "layout", optionId: "b" }] });
    expect(answered.structured).toMatchObject({ ok: true, outcome: "answered" });
    expect(answered.structured.message).toContain(`helper@${RIG}`);
    expect(row(inRoom)).toMatchObject({ state: "done", humanAnswers: { layout: "b" } });
    expect(answersTo(inRoom)).toBe(1);
    expect(actions(inRoom)).toEqual([{ actor: `helper@${RIG}`, notes: expect.objectContaining({ route: "network-member", assistantSeat: `helper@${RIG}`, asked: "pat@external", association: null }) }]);
    expect(actions(inRoom)[0].notes).not.toHaveProperty("person");
    // The same answer again is already recorded: nothing new is sent.
    const again = await m("rig_question_answer", { qitemId: inRoom, revision, choices: [{ questionId: "layout", optionId: "b" }] });
    expect(again.structured).toMatchObject({ ok: true, outcome: "already-recorded" });
    expect(answersTo(inRoom)).toBe(1);
    // Questions outside the room are neither listed nor answered.
    for (const qitemId of [otherNetwork, notRoom]) {
      expect((await m("rig_question_answer", { qitemId, revision: "dr1-0000000000000000", choices: [{ questionId: "layout", optionId: "a" }] })).isError).toBe(true);
      expect(row(qitemId).state).toBe("pending");
      expect(answersTo(qitemId)).toBe(0);
    }
  });

  it("a member associated with a person answers as its own agent, the association named beside it, never as that person", async () => {
    twoNetworks();
    person("pat");
    person("sam");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper", { person: { entity_id: "sam" } }));
    const served = await listen();
    const m = await connect(served.url, M);
    const inRoom = await personAsk("scout@team-b");
    const [item] = (await m("rig_question_list")).structured.items;
    expect(item.qitemId).toBe(inRoom);
    expect((await m("rig_question_answer", { qitemId: inRoom, revision: item.revision, words: "List, please" })).structured).toMatchObject({ ok: true, outcome: "answered" });
    expect(row(inRoom).state).toBe("done");
    expect(actions(inRoom)).toEqual([{ actor: `helper@${RIG}`, notes: expect.objectContaining({ route: "network-member", asked: "pat@external", association: "sam@external" }) }]);
    const reply = db.prepare("SELECT source_session AS source, body FROM queue_items WHERE reply_to = ? AND tags LIKE '%human-answer%'").get(inRoom) as { source: string; body: string };
    expect(reply.source).toBe(`helper@${RIG}`);
    expect(reply.body).toContain(`Answered by helper@${RIG}, a network member's agent associated with sam@external, on pat@external's ask`);
    expect(reply.body).not.toContain("Answered by sam@external");
  });

  it("a room seat's runner permission request stays the person's: a member neither lists nor answers it", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const served = await listen();
    const m = await connect(served.url, M);
    const ordinary = await personAsk("scout@team-b");
    const permission = (await repo.create({ sourceSession: "scout@team-b", destinationSession: "pat@external", summary: "Allow a command?",
      body: "Run the migration?", humanIntent: "decision", humanQuestions: [LAYOUT], nudge: false,
      tags: ["runner-permission", "permission-node:fixture-node", "permission-generation:g1"] } as never)).qitemId;
    expect((await m("rig_question_list")).structured.items.map((item: any) => item.qitemId)).toEqual([ordinary]);
    expect((await m("rig_question_answer", { qitemId: permission, revision: "dr1-0000000000000000", choices: [{ questionId: "layout", optionId: "a" }] })).isError).toBe(true);
    expect(row(permission).state).toBe("pending");
    expect(answersTo(permission)).toBe(0);
  });

  it("a member's question tools tell its agent it answers as itself; a person's grant keeps the person's wording", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    answers.set(A.key, { ...active(A, { ...NETWORK, question: ["read", "answer"] }), person: { entity_id: "pat" } });
    const served = await listen();
    const member = await (await connect(served.url, M)).described();
    expect(member.rig_question_answer).toContain("as your own agent seat");
    expect(member.rig_question_answer).not.toContain("never your own choice");
    expect(member.rig_question_answer).not.toContain("the person chose");
    expect(member.rig_question_list).toContain("your network room");
    const outside = await (await connect(served.url, A)).described();
    expect(outside.rig_question_answer).toContain("never your own choice");
    expect(outside.rig_question_list).toContain("the person who owns this connection");
  });

  it("other rooms' questions never fill a member's list: its own oldest question still shows behind 26 newer ones elsewhere", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const served = await listen();
    const m = await connect(served.url, M);
    const inRoom = await personAsk("scout@team-b");
    db.prepare("UPDATE queue_items SET ts_updated = ?, ts_created = ? WHERE qitem_id = ?").run("2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", inRoom);
    for (let i = 0; i < 26; i++) await personAsk("other@team-b");
    const listed = (await m("rig_question_list")).structured;
    expect(listed.items.map((item: any) => item.qitemId)).toEqual([inRoom]);
    expect(listed).not.toHaveProperty("more");
  });

  it("a member reads a room item's evidence through the item, and nothing else: another room's item, a root or a path of its own isn't its", async () => {
    twoNetworks();
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const withEvidence = async (sourceSession: string, ref: string) => {
      const { qitemId } = await repo.create({ sourceSession, destinationSession: LEAD, body: "Done; the result is attached.", nudge: false } as never);
      db.prepare("UPDATE queue_items SET evidence_ref = ? WHERE qitem_id = ?").run(ref, qitemId);
      return qitemId as string;
    };
    fs.writeFileSync(path.join(shared, "result.md"), "THE ROOM'S RESULT");
    fs.writeFileSync(path.join(shared, "other.md"), "ANOTHER NETWORK'S RESULT");
    const inRoom = await withEvidence("scout@team-b", path.join(shared, "result.md"));
    const otherRoom = await withEvidence("other@team-b", path.join(shared, "other.md"));
    const read = await m("rig_artifact_read", { qitemId: inRoom });
    expect(read.isError).toBe(false);
    expect(read.text).toContain("THE ROOM'S RESULT");
    // The root a relative evidenceRef is under may be named with the item.
    const relative = await withEvidence("scout@team-b", "result.md");
    expect((await m("rig_artifact_read", { qitemId: relative, root: "proof" })).text).toContain("THE ROOM'S RESULT");
    expect(await m("rig_artifact_read", { qitemId: otherRoom })).toMatchObject(refusedHere);
    expect(await m("rig_artifact_read", { root: "proof", path: "other.md" })).toMatchObject(refusedHere);
    // A room item's evidence outside every shared root isn't read, and no root is named to the member as its own.
    const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-network-outside-")));
    closers.push(async () => fs.rmSync(outsideDir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outsideDir, "private.md"), "NOT SHARED");
    const outside = await m("rig_artifact_read", { qitemId: await withEvidence("scout@team-b", path.join(outsideDir, "private.md")) });
    expect(outside.structured).toMatchObject({ available: false, roots: [] });
    expect(outside.text).not.toContain("NOT SHARED");
  });

  it("a path a member names as evidence is never read back through the item; a teammate's attached result is, and a scoped writer's only from its roots", async () => {
    twoNetworks();
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    fs.writeFileSync(path.join(shared, "other.md"), "ANOTHER NETWORK'S RESULT");
    fs.writeFileSync(path.join(shared, "result.md"), "THE TEAMMATE'S RESULT");
    // The member closes a room item addressed to its own seat, naming another network's file as its evidence.
    const { qitemId: mine } = await repo.create({ sourceSession: "scout@team-b", destinationSession: `helper@${RIG}`, body: "Check this.", nudge: false } as never);
    expect((await m("rig_queue_claim", { qitemId: mine })).isError).toBe(false);
    expect((await m("rig_queue_update", { qitemId: mine, state: "done", closureReason: "no-follow-on", resolution: "Done.",
      evidenceRef: path.join(shared, "other.md") })).isError).toBe(false);
    expect(row(mine)).toMatchObject({ evidenceRef: path.join(shared, "other.md"), evidenceRefRoots: [] });
    const named = await m("rig_artifact_read", { qitemId: mine });
    expect(named.structured).toMatchObject({ available: false });
    expect(named.text).not.toContain("ANOTHER NETWORK'S RESULT");
    // A teammate's seat here parks its own room item on a person with its result: the writer has no root limit, so the
    // member reads it.
    person("pat");
    const { qitemId: theirs } = await repo.create({ sourceSession: `helper@${RIG}`, destinationSession: "scout@team-b", body: "Run it.", nudge: false } as never);
    repo.update({ qitemId: theirs, actorSession: "scout@team-b", state: "blocked", blockedOn: "pat@external", summary: "Is this result right?",
      evidenceRef: path.join(shared, "result.md"), transitionNote: "Attaching the result." } as never);
    expect(row(theirs).evidenceRefRoots).toBeUndefined();
    expect((await m("rig_artifact_read", { qitemId: theirs })).text).toContain("THE TEAMMATE'S RESULT");
    // A scoped writer's evidence (recorded roots) is read only from those roots: here none of them is "proof".
    db.prepare("UPDATE queue_items SET evidence_ref_roots = ? WHERE qitem_id = ?").run(JSON.stringify(["acct-b"]), theirs);
    expect((await m("rig_artifact_read", { qitemId: theirs })).structured).toMatchObject({ available: false });
  });

  it("another member's identical answer under the same principal isn't reported as this member's: only its own seat's step is", async () => {
    twoNetworks();
    person("pat");
    const M2 = { key: `${"8977f2dc0000aaaa4444eeee"}.cus_VVMAexample01.${"12".repeat(24)}`, grant: "8977f2dc0000aaaa4444eeee", seat: "" };
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    answers.set(M2.key, memberAnswer("scout@team-b", "con_scout", {}, M2));
    const served = await listen();
    const helper = await connect(served.url, M);
    const scout = await connect(served.url, M2);
    const inRoom = await personAsk("scout@team-b");
    const [item] = (await helper("rig_question_list")).structured.items;
    const answer = { qitemId: inRoom, revision: item.revision, choices: [{ questionId: "layout", optionId: "b" }] };
    expect((await helper("rig_question_answer", answer)).structured).toMatchObject({ ok: true, outcome: "answered" });
    const second = await scout("rig_question_answer", answer);
    expect(second.isError).toBe(true);
    expect(second.structured?.outcome).not.toBe("already-recorded");
    expect(answersTo(inRoom)).toBe(1);
    expect(actions(inRoom).map((a) => a.actor)).toEqual([`helper@${RIG}`]);
  });

  it("the room's attachment stays readable as a member carries it on: a handoff or an update naming the same reference keeps its producer's roots, a new reference is the member's", async () => {
    twoNetworks();
    // A handoff wakes the next seat, which needs the daemon's wake store (this fixture's repository has none otherwise).
    repo.attachOutbox(new OutboxHandler(db));
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const result = path.join(shared, "result.md");
    const other = path.join(shared, "other.md");
    fs.writeFileSync(result, "THE ROOM'S RESULT");
    fs.writeFileSync(other, "ANOTHER FILE");
    const successorOf = (qitemId: string) => (db.prepare("SELECT qitem_id AS id FROM queue_items WHERE handed_off_from = ?").get(qitemId) as { id: string }).id;
    const attached = async () => {
      // A teammate's seat here attaches its result to work for the member's seat: no root limit is recorded.
      const { qitemId } = await repo.create({ sourceSession: "scout@team-b", destinationSession: `helper@${RIG}`, body: "Review the attached result.",
        evidenceRef: result, nudge: false } as never);
      expect((await m("rig_queue_claim", { qitemId })).isError).toBe(false);
      return qitemId as string;
    };
    // The original attachment reads through its item.
    const original = await attached();
    expect((await m("rig_artifact_read", { qitemId: original })).text).toContain("THE ROOM'S RESULT");
    // The member hands it on to a room seat naming the same reference: the successor keeps the producer's (absent) roots.
    const passedOn = await m("rig_queue_handoff", { qitemId: original, to: "scout@team-b", evidenceRef: result });
    expect(passedOn.isError, passedOn.text).toBe(false);
    const carried = successorOf(original);
    expect(row(carried)).toMatchObject({ evidenceRef: result });
    expect(row(carried).evidenceRefRoots).toBeUndefined();
    expect((await m("rig_artifact_read", { qitemId: carried })).text).toContain("THE ROOM'S RESULT");
    // An update naming the unchanged reference keeps those roots too.
    const kept = await attached();
    expect((await m("rig_queue_update", { qitemId: kept, state: "done", closureReason: "no-follow-on", resolution: "Checked.", evidenceRef: result })).isError).toBe(false);
    expect(row(kept).evidenceRefRoots).toBeUndefined();
    expect((await m("rig_artifact_read", { qitemId: kept })).text).toContain("THE ROOM'S RESULT");
    // A scoped producer's recorded roots stay as they are: the member adds none, and an empty list never reads as no limit.
    const scoped = await attached();
    db.prepare("UPDATE queue_items SET evidence_ref_roots = ? WHERE qitem_id = ?").run(JSON.stringify(["proof"]), scoped);
    expect((await m("rig_queue_update", { qitemId: scoped, state: "done", closureReason: "no-follow-on", resolution: "Checked.", evidenceRef: result })).isError).toBe(false);
    expect(row(scoped).evidenceRefRoots).toEqual(["proof"]);
    expect((await m("rig_artifact_read", { qitemId: scoped })).text).toContain("THE ROOM'S RESULT");
    // A different reference is the member's own: its roots are the member's ([]), so nothing is read through the item.
    const changed = await attached();
    const handedNew = await m("rig_queue_handoff", { qitemId: changed, to: "scout@team-b", evidenceRef: other });
    expect(handedNew.isError, handedNew.text).toBe(false);
    const renamed = successorOf(changed);
    expect(row(renamed)).toMatchObject({ evidenceRef: other, evidenceRefRoots: [] });
    const unread = await m("rig_artifact_read", { qitemId: renamed });
    expect(unread.structured).toMatchObject({ available: false });
    expect(unread.text).not.toContain("ANOTHER FILE");
  });

  it("a relative attachment is read only from a root its writer could attach from, and named again it stays in that root", async () => {
    twoNetworks();
    repo.attachOutbox(new OutboxHandler(db)); // the close below wakes, which needs the daemon's wake store
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    fs.writeFileSync(path.join(shared, "report.md"), "THE ATTACHED REPORT");
    fs.writeFileSync(path.join(otherShared, "report.md"), "ANOTHER ROOT'S FILE");
    // A scoped writer attached report.md from its own root, proof; the daemon also shares other, with a file of that name.
    const { qitemId } = await repo.create({ sourceSession: "scout@team-b", destinationSession: `helper@${RIG}`, body: "Check the report.",
      evidenceRef: "report.md", nudge: false } as never);
    db.prepare("UPDATE queue_items SET evidence_ref_roots = ? WHERE qitem_id = ?").run(JSON.stringify(["proof"]), qitemId);
    expect((await m("rig_artifact_read", { qitemId, root: "proof" })).text).toContain("THE ATTACHED REPORT");
    const elsewhere = await m("rig_artifact_read", { qitemId, root: "other" });
    expect(elsewhere.structured).toMatchObject({ available: false });
    expect(elsewhere.text).not.toContain("ANOTHER ROOT'S FILE");
    // Named again by a writer with no root limit, the relative name keeps its root: it can't say which root's report.md it
    // means, so other's file doesn't become this item's.
    repo.claim({ qitemId, destinationSession: `helper@${RIG}` } as never);
    repo.update({ qitemId, actorSession: `helper@${RIG}`, state: "done", closureReason: "no-follow-on", evidenceRef: "report.md",
      transitionNote: "The same report." } as never);
    expect(row(qitemId).evidenceRefRoots).toEqual(["proof"]);
    expect((await m("rig_artifact_read", { qitemId, root: "other" })).text).not.toContain("ANOTHER ROOT'S FILE");
    expect((await m("rig_artifact_read", { qitemId, root: "proof" })).text).toContain("THE ATTACHED REPORT");
  });

  it("a grant naming two rigs is its connection's room alone: list, read and answer agree, and a second admission on the same Core works its own room", async () => {
    twoNetworks();
    bind(seat("team-b", "aide"), "aide@team-b", "con_aide", BETA);
    person("pat");
    const M2 = { key: `${"8977f2dc0000aaaa5555ffff"}.cus_VVMAexample01.${"34".repeat(24)}`, grant: "8977f2dc0000aaaa5555ffff", seat: "" };
    // The producer lists both seats' rigs; each connection's binding is in one of this Core's networks.
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper", { rigs: [RIG, "team-b"] }));
    answers.set(M2.key, memberAnswer("other@team-b", "con_other", { rigs: [RIG, "team-b"] }, M2));
    const served = await listen();
    const alpha = await connect(served.url, M);
    const beta = await connect(served.url, M2);
    const alphaAsk = await personAsk("scout@team-b");
    const betaAsk = await personAsk("aide@team-b");
    const outsideAsk = await personAsk(LEAD);
    const betaItem = (await repo.create({ sourceSession: "other@team-b", destinationSession: LEAD, body: "beta's work", nudge: false } as never)).qitemId;
    // Alpha's connection: its room, listed, read and answered; beta's seat, item and ask are outside it everywhere.
    const who = await alpha("rig_whoami");
    expect(who.structured.room).toMatchObject({ hubSeat: address(`helper@${RIG}`), connection: "con_helper", networks: [ALPHA] });
    for (const outside of ["other@team-b", "aide@team-b"]) expect(who.structured.room.seats).not.toContain(outside);
    const listed = (await alpha("rig_question_list")).structured.items;
    expect(listed.map((item: any) => item.qitemId)).toEqual([alphaAsk]);
    expect(await alpha("rig_queue_show", { qitemId: betaItem })).toMatchObject(refusedHere);
    expect((await alpha("rig_question_answer", { qitemId: betaAsk, revision: "dr1-0000000000000000", choices: [{ questionId: "layout", optionId: "a" }] })).isError).toBe(true);
    expect((await alpha("rig_question_answer", { qitemId: alphaAsk, revision: listed[0].revision, choices: [{ questionId: "layout", optionId: "a" }] })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    // Beta's connection, admitted separately on the same Core: its own room works the same way.
    const betaListed = (await beta("rig_question_list")).structured.items;
    expect(betaListed.map((item: any) => item.qitemId)).toEqual([betaAsk]);
    expect((await beta("rig_queue_show", { qitemId: betaItem })).isError).toBe(false);
    expect((await beta("rig_question_answer", { qitemId: betaAsk, revision: betaListed[0].revision, choices: [{ questionId: "layout", optionId: "b" }] })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    // A seat in no network's room is in neither.
    expect(row(outsideAsk).state).toBe("pending");
    expect(answersTo(outsideAsk)).toBe(0);
    expect([row(alphaAsk).state, row(betaAsk).state]).toEqual(["done", "done"]);
  });

  /** An attached seat on team-a, bound to alpha: its session is its terminal's own name, and its queue address is its pod
   *  and member on its rig, which whoami gives as its senderAddress. */
  const attachedSeat = () => {
    const rig = (setup.rigRepo.listRigs?.() ?? []).find((r: { name: string }) => r.name === RIG)!;
    const node = setup.rigRepo.addNode(rig.id, "pod.impl", { role: "worker" });
    setup.sessionRegistry.updateBinding(node.id, { tmuxSession: "impl-seat", tmuxPane: "%9" });
    setup.sessionRegistry.registerClaimedSession(node.id, "impl-seat");
    bind(node.id, "impl-seat", "con_impl", ALPHA, "active", "https://hub.example", address(`pod-impl@${RIG}`));
    return { session: "impl-seat", address: `pod-impl@${RIG}` };
  };
  const successorOf = (qitemId: string) => (db.prepare("SELECT qitem_id AS id FROM queue_items WHERE handed_off_from = ?").get(qitemId) as { id: string }).id;
  /** A seat's item parked on pat, by the seat that holds it. */
  const parkedOnPat = async (sourceSession: string, owner: string) => {
    const { qitemId } = await repo.create({ sourceSession, destinationSession: owner, body: "Run it.", nudge: false } as never);
    repo.update({ qitemId, actorSession: owner, state: "blocked", blockedOn: "pat@external", summary: "Is this right?",
      evidenceRef: "https://example.test/run", transitionNote: "Asking Pat." } as never);
    return qitemId as string;
  };

  it("a room is one network on one hub: an equal network id and address on another hub stay outside, two seats bound in one room still work together, and the grant's connection alone picks its seat", async () => {
    const SECOND_HUB = "https://hub-two.example";
    // helper and aide are bound to alpha on the first hub; scout is bound to a network of the same id on a second hub,
    // under the same address as aide.
    bind(seat(RIG, "helper"), `helper@${RIG}`, "con_helper");
    bind(seat("team-b", "aide"), "aide@team-b", "con_aide");
    bind(seat("team-b", "scout"), "scout@team-b", "con_scout", ALPHA, "active", SECOND_HUB, address("aide@team-b"));
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const served = await listen();
    const m = await connect(served.url, M);
    // Two seats bound in one room work together.
    const toAide = createdId(await m("rig_queue_create", { destination: "aide@team-b", body: "for the room's aide" }));
    expect(row(toAide)).toMatchObject({ sourceSession: `helper@${RIG}`, destinationSession: "aide@team-b" });
    const aideAsk = await personAsk("aide@team-b");
    // The second hub's alpha is another room: its seat isn't reached, listed or answered for, in the daemon too.
    expect(await m("rig_queue_create", { destination: "scout@team-b", body: "another hub's alpha" })).toMatchObject(refusedHere);
    expect((await m("rig_whoami")).structured.room.seats).not.toContain("scout@team-b");
    const otherHub = await personAsk("scout@team-b");
    expect((await m("rig_question_list")).structured.items.map((item: any) => item.qitemId)).toEqual([aideAsk]);
    expect(repo.answersAsk(row(otherHub), `helper@${RIG}`)).toBe(false);
    expect(repo.answersAsk(row(aideAsk), `helper@${RIG}`)).toBe(true);
    // The grant's address bound from a second hub too, under another connection: the address picks nothing, so the grant
    // still acts as the seat that holds its connection.
    bind(seat("team-c", "twin"), "twin@team-c", "con_twin", ALPHA, "active", SECOND_HUB, address(`helper@${RIG}`));
    expect(await initialize(served.url, M.key)).toMatchObject({ status: 200 });
    expect((await (await connect(served.url, M))("rig_whoami")).structured.identity).toMatchObject({ sessionName: `helper@${RIG}` });
  });

  it("a room seat is known by its session and its queue address: an attached seat's work, questions and answers reach the room under either", async () => {
    twoNetworks();
    const attached = attachedSeat();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    expect((await m("rig_whoami")).structured.room.seats).toEqual(expect.arrayContaining([attached.session, attached.address]));
    // Work addressed to the attached seat's queue address is the room's to read.
    const toAddress = (await repo.create({ sourceSession: LEAD, destinationSession: attached.address, body: "for the attached seat", nudge: false } as never)).qitemId;
    expect((await m("rig_queue_show", { qitemId: toAddress })).isError).toBe(false);
    // Its ask under its queue address is listed and answered; the daemon admits the answer by the same seat.
    const ask = await personAsk(attached.address);
    const listed = (await m("rig_question_list")).structured.items;
    expect(listed.map((item: any) => item.qitemId)).toEqual([ask]);
    expect(repo.answersAsk(row(ask), `helper@${RIG}`)).toBe(true);
    expect((await m("rig_question_answer", { qitemId: ask, revision: listed[0].revision, choices: [{ questionId: "layout", optionId: "a" }] })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    expect(row(ask).state).toBe("done");
    // Under its session too, as before.
    const bySession = await personAsk(attached.session);
    expect((await m("rig_question_list")).structured.items.map((item: any) => item.qitemId)).toEqual([bySession]);
  });

  it("a member's list applies its room before the limit: a newer item outside the room never takes the one place from an older room item, under either of a seat's names", async () => {
    twoNetworks();
    const attached = attachedSeat();
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const made = async (destinationSession: string, at: string) => {
      const { qitemId } = await repo.create({ sourceSession: LEAD, destinationSession, body: "work", nudge: false } as never);
      db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ? WHERE qitem_id = ?").run(at, at, qitemId);
      return qitemId as string;
    };
    const firstPlace = async () => JSON.stringify((await m("rig_queue_list", { limit: 1 })).structured);
    const roomItem = await made(`helper@${RIG}`, "2026-12-01T00:00:00.000Z");
    const outside = await made(`worker@${RIG}`, "2026-12-02T00:00:00.000Z");
    const one = await firstPlace();
    expect(one).toContain(roomItem);
    expect(one).not.toContain(outside);
    // The same for an item addressed to the attached seat's queue address, once the first room item is closed.
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = ?").run(roomItem);
    const toAddress = await made(attached.address, "2026-12-01T00:00:00.000Z");
    const again = await firstPlace();
    expect(again).toContain(toAddress);
    expect(again).not.toContain(outside);
  });

  it("a member's room is read within the request's budget: a room seat that can't be read in time is left out and counted, and the member's own seat still answers", async () => {
    twoNetworks();
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const served = await startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0, tokenFile: path.join(home, "mcp-http-tokens.json"),
      grantService: { url: serviceUrl, timeoutMs: 1_000 }, resolverTimeoutMs: 1_000 });
    closers.push(() => served.close());
    const m = await connect(served.url, M);
    const scoutNode = (db.prepare("SELECT node_id AS id FROM sessions WHERE session_name = ?").get("scout@team-b") as { id: string }).id;
    // From here the scout's seat answers only after 3 s, well past the request's 1 s budget. A read given up on before then
    // is answered here, without the daemon.
    beforeDaemon = async (request) => {
      const url = new URL(request.url);
      if (url.pathname !== "/api/whoami" || url.searchParams.get("nodeId") !== scoutNode) return undefined;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3_000);
        request.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return request.signal.aborted ? new Response(JSON.stringify({ error: "gone" }), { status: 503 }) : undefined;
    };
    const who = await m("rig_whoami");
    expect(who.isError, who.text).toBe(false);
    expect(who.structured.identity).toMatchObject({ sessionName: `helper@${RIG}` });
    expect(who.structured.room).toMatchObject({ unreadSeats: 1 });
    expect(who.structured.room.seats).not.toContain("scout@team-b");
  });

  it("a member's whoami is its room's: its seat and room, never this instance's workspace, the seat's folder or its transcript", async () => {
    twoNetworks();
    const teamA = (setup.rigRepo.listRigs?.() ?? []).find((r: { name: string }) => r.name === RIG)!;
    setup.rigRepo.setRigWorkspace(teamA.id, { workspaceRoot: "/work/team-a", repos: [{ name: "app", path: "/work/team-a/app", kind: "project" }],
      knowledgeRoot: "/work/knowledge" });
    db.prepare("UPDATE nodes SET cwd = ? WHERE rig_id = ?").run("/work/team-a/app", teamA.id);
    // The daemon's own whoami for the seat carries all of it, so this fixture shows what the room leaves out.
    const raw = await (await fetch(`${daemonUrl}/api/whoami?${new URLSearchParams({ sessionName: `helper@${RIG}`, compact: "1" }).toString()}`)).json() as Record<string, any>;
    expect(raw.workspace).toMatchObject({ workspaceRoot: "/work/team-a", knowledgeRoot: "/work/knowledge" });
    expect(raw.identity.cwd).toBe("/work/team-a/app");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const who = await (await connect((await listen()).url, M))("rig_whoami");
    expect(who.isError).toBe(false);
    expect(who.structured.identity).toMatchObject({ sessionName: `helper@${RIG}`, senderAddress: `helper@${RIG}`, rigName: RIG });
    expect(who.structured.room).toMatchObject({ hubSeat: address(`helper@${RIG}`), connection: "con_helper", networks: [ALPHA] });
    for (const key of ["workspace", "transcript"]) expect(who.structured).not.toHaveProperty(key);
    for (const key of ["cwd", "agentRef", "profile"]) expect(who.structured.identity).not.toHaveProperty(key);
    expect(who.text).not.toContain("/work/");
  });

  it("a member's connection neither lists nor runs the permission decision tool; its room's ordinary questions still work", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const tools = await m.tools();
    expect(tools).not.toContain("rig_seat_decide_permission");
    expect(tools).toEqual(expect.arrayContaining(["rig_question_list", "rig_question_answer"]));
    const permission = (await repo.create({ sourceSession: "scout@team-b", destinationSession: "pat@external", summary: "Allow a command?",
      body: "Run the migration?", humanIntent: "decision", humanQuestions: [LAYOUT], nudge: false,
      tags: ["runner-permission", "permission-node:fixture-node", "permission-generation:g1"] } as never)).qitemId;
    // Called by name anyway, it isn't there to run, and nothing is decided.
    const direct = await m("rig_seat_decide_permission", { askId: permission, option: "a" })
      .catch((err: Error) => ({ isError: true, structured: {} as Record<string, any>, text: err.message }));
    expect(direct.isError).toBe(true);
    expect(row(permission)).toMatchObject({ state: "pending" });
    expect(row(permission).humanAnswers ?? {}).toEqual({});
    const ordinary = await personAsk("scout@team-b");
    const [item] = (await m("rig_question_list")).structured.items;
    expect(item.qitemId).toBe(ordinary);
    expect((await m("rig_question_answer", { qitemId: ordinary, revision: item.revision, choices: [{ questionId: "layout", optionId: "b" }] })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
  });

  it("a member sends and hands work to a registered person under either spelling the daemon accepts, never to a seat outside the room, and answers that person's questions under either", async () => {
    twoNetworks();
    repo.attachOutbox(new OutboxHandler(db)); // a handoff wakes the next seat, which needs the daemon's wake store
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    // A registered person may be addressed as their seat: pat@team-a is pat to the daemon. lead@team-a is a seat outside the
    // room that no registered person is.
    const asSeat = `pat@${RIG}`;
    for (const destination of ["pat@external", asSeat]) {
      const sent = await m("rig_queue_create", { destination, body: "Please review the plan.", summary: "Review the plan" });
      expect(sent.isError, sent.text).toBe(false);
      expect(row(createdId(sent))).toMatchObject({ sourceSession: `helper@${RIG}`, destinationSession: destination });
      const { qitemId } = await repo.create({ sourceSession: "scout@team-b", destinationSession: `helper@${RIG}`, body: "Pass this to Pat.", nudge: false } as never);
      expect((await m("rig_queue_claim", { qitemId })).isError).toBe(false);
      const handed = await m("rig_queue_handoff", { qitemId, to: destination, summary: "For Pat", evidenceRef: "https://example.test/plan" });
      expect(handed.isError, handed.text).toBe(false);
      expect(row(successorOf(qitemId))).toMatchObject({ destinationSession: destination });
    }
    expect(await m("rig_queue_create", { destination: LEAD, body: "outside the room" })).toMatchObject(refusedHere);
    const mine = (await repo.create({ sourceSession: "scout@team-b", destinationSession: `helper@${RIG}`, body: "Not for a seat outside.", nudge: false } as never)).qitemId;
    expect(await m("rig_queue_handoff", { qitemId: mine, to: LEAD })).toMatchObject(refusedHere);
    expect(row(mine).state).toBe("pending");
    // An item a seat outside the room owns isn't the member's to hand on, even to a person.
    const notMine = (await repo.create({ sourceSession: "scout@team-b", destinationSession: LEAD, body: "The lead's.", nudge: false } as never)).qitemId;
    expect(await m("rig_queue_handoff", { qitemId: notMine, to: "pat@external" })).toMatchObject(refusedHere);
    expect(row(notMine).state).toBe("pending");
    // A room seat's ask to pat under the seat spelling is the room's question, kept under the address it was sent to. Under
    // that spelling it's a plain ask: the daemon takes a human intent or options only for an <id>@external address, while
    // its registry still makes the row pat's ask.
    const ask = (await repo.create({ sourceSession: "scout@team-b", destinationSession: asSeat, summary: "Pick a layout",
      body: "Which layout should the landing page use?", nudge: false } as never)).qitemId;
    const item = (await m("rig_question_list")).structured.items.find((entry: any) => entry.qitemId === ask);
    expect(item).toMatchObject({ kind: "ask", from: "scout@team-b", answerWith: "words" });
    expect((await m("rig_question_answer", { qitemId: ask, revision: item.revision, words: "Cards, please." })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    expect(row(ask)).toMatchObject({ state: "done", destinationSession: asSeat });
    expect(answersTo(ask)).toBe(1);
  });

  it("other rooms' questions never hide the room's own: an older room question behind a thousand newer ones elsewhere is listed and answered", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const dated = (qitemId: string, at: string) => db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ? WHERE qitem_id = ?").run(at, at, qitemId);
    const inRoom = await personAsk("scout@team-b");
    dated(inRoom, "2026-11-01T00:00:00.000Z");
    // A thousand newer open asks to the same person from another network's seat, copied from one.
    const template = await personAsk("other@team-b");
    dated(template, "2026-11-15T00:00:00.000Z");
    const columns = (db.prepare("PRAGMA table_info(queue_items)").all() as Array<{ name: string }>).map((column) => column.name);
    const varied = new Set(["qitem_id", "ts_created", "ts_updated"]);
    const copy = db.prepare(`INSERT INTO queue_items (${columns.join(", ")}) SELECT ${columns.map((column) => varied.has(column) ? "?" : column).join(", ")} FROM queue_items WHERE qitem_id = ?`);
    db.transaction(() => {
      for (let i = 0; i < 1_000; i++) {
        const at = new Date(Date.UTC(2026, 11, 2, 0, 0, i)).toISOString();
        copy.run(...columns.flatMap((column) => column === "qitem_id" ? [`${template}-copy-${i}`] : varied.has(column) ? [at] : []), template);
      }
    })();
    const listed = (await m("rig_question_list")).structured;
    expect(listed.items.map((item: any) => item.qitemId)).toEqual([inRoom]);
    expect(listed).not.toHaveProperty("incomplete");
    expect((await m("rig_question_answer", { qitemId: inRoom, revision: listed.items[0].revision, choices: [{ questionId: "layout", optionId: "a" }] })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    expect(row(inRoom).state).toBe("done");
  });

  it("a member's list reads only its room's parks, and names a room question it couldn't read as unread while still showing the rest", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const outsidePark = await parkedOnPat(LEAD, "other@team-b");
    const readable = await personAsk("scout@team-b");
    const failing = await personAsk(`helper@${RIG}`);
    // Reading these rows fails: the daemon's answer isn't JSON, so the read throws.
    const broken = new Set([outsidePark]);
    beforeDaemon = (request) => {
      const { pathname } = new URL(request.url);
      return pathname.startsWith("/api/queue/") && broken.has(decodeURIComponent(pathname.slice("/api/queue/".length)))
        ? new Response("not json", { status: 502 }) : undefined;
    };
    // Another network's park is never read, so its failure doesn't touch the room's list.
    const first = await m("rig_question_list");
    expect(first.isError, first.text).toBe(false);
    expect(first.structured.items.map((item: any) => item.qitemId).sort()).toEqual([readable, failing].sort());
    expect(first.structured).not.toHaveProperty("incomplete");
    // A room question whose read fails is named as unread, never dropped as gone; the other is still shown.
    broken.add(failing);
    const second = await m("rig_question_list");
    expect(second.isError, second.text).toBe(false);
    expect(second.structured.items.map((item: any) => item.qitemId)).toEqual([readable]);
    expect(second.structured.incomplete).toMatchObject({ unread: [failing] });
  });

  it("a member resolves only a park held in its room: a room seat's work parked outside the room is read but not resolved, and a binding revoked mid-answer records nothing", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    // scout, a room seat, sends work out of the room to the lead, which parks it on pat; and its own work, parked by itself.
    const outside = await parkedOnPat("scout@team-b", LEAD);
    const resolved = await parkedOnPat(`helper@${RIG}`, "scout@team-b");
    const late = await parkedOnPat(`helper@${RIG}`, "scout@team-b");
    const listed = (await m("rig_question_list")).structured.items;
    expect(listed.map((item: any) => item.qitemId).sort()).toEqual([resolved, late].sort());
    // The sender still reads the outside park's item, but neither the member nor the daemon resolves it.
    expect((await m("rig_queue_show", { qitemId: outside })).isError).toBe(false);
    expect((await m("rig_question_answer", { qitemId: outside, revision: repo.decisionRevision(row(outside)), words: "Yes, go ahead." })).isError).toBe(true);
    expect(row(outside)).toMatchObject({ state: "blocked", blockedOn: "pat@external" });
    // A park held in the room is the member's to resolve.
    const revisionOf = (qitemId: string) => listed.find((item: any) => item.qitemId === qitemId).revision;
    expect((await m("rig_question_answer", { qitemId: resolved, revision: revisionOf(resolved), words: "Yes, go ahead." })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    expect(row(resolved).state).toBe("in-progress");
    // The member's binding is revoked after its answer was checked here and before the daemon records it: nothing is.
    beforeDaemon = (request) => {
      if (new URL(request.url).pathname === "/api/mission-control/action") {
        db.prepare("UPDATE network_bindings SET state = 'revoked' WHERE local_session = ? AND state = 'active'").run(`helper@${RIG}`);
      }
      return undefined;
    };
    expect((await m("rig_question_answer", { qitemId: late, revision: revisionOf(late), words: "Yes, go ahead." })).isError).toBe(true);
    expect(row(late)).toMatchObject({ state: "blocked", blockedOn: "pat@external" });
  });

  // A seat connected through an enrollment (rig network enroll, then rig network connect <seat>): the enrollment has the
  // account's installation id for this Core in its network, and the binding records the enrollment, the installation its
  // name was listed under, and the connection and network the account answered. Its hub URL is the account's front for
  // the network's handle. A member grant for such a seat names its connection, which picks the binding, and the
  // enrollment is its room.
  /** An account's installation id for this Core, opaque here. */
  const installation = (letter: string) => `inst-${letter}`;
  const ONE = installation("a");
  const TWO = installation("b");
  const FRONT = "https://account.example/n/crew/mcp";
  const OTHER_FRONT = "https://account-two.example/n/crew/mcp";
  let enrollments = 0;
  /** An enrollment here, with the account's installation id it has now: its id here. */
  const enroll = (accountInstallation: string, site: string) => {
    const id = `neti-${String(++enrollments).padStart(20, "0")}`;
    db.prepare("INSERT INTO network_installations (id, site, installation_id, allow_http, created_at) VALUES (?, ?, ?, 0, ?)")
      .run(id, site, accountInstallation, "2026-12-14T00:00:00.000Z");
    return id;
  };
  /** A seat connected through an enrollment as its own name, listed under `listedUnder`, with the connection and network
   *  the account answered for it: the binding's id. */
  const bindThrough = (enrollment: string, listedUnder: string, nodeId: string, localSession: string, connection: string, hubUrl: string, network = ALPHA) => {
    const at = "2026-12-14T00:00:00.000Z";
    const id = `netb-room${++bindingIds}`;
    db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, connection_id, network_id, state, created_at, updated_at,
      installation_id, participant_name, account_installation_id) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`)
      .run(id, nodeId, localSession, hubUrl, address(localSession), connection, network, at, at, enrollment, localSession, listedUnder);
    return id;
  };
  /** A second member connection, with its own key and grant. */
  const N = { key: `${"8977f2dc0000aaaa6666aaaa"}.acct_ROOMexample02.${"56".repeat(24)}`, grant: "8977f2dc0000aaaa6666aaaa", seat: "" };
  const pick = (optionId: string) => [{ questionId: "layout", optionId }];
  const ids = (items: any[]) => items.map((item: any) => item.qitemId);
  /** How a member's binding is known to be its grant's, as its rig_whoami says. */
  const BASIS_NOTE = "The grant named this participant's connection, the hub's id for it, and this is the one binding here that holds it.";

  it("two enrollments are two rooms: each grant's connection picks its own seat, and neither room sees the other's work", async () => {
    person("pat");
    const first = enroll(ONE, "https://account.example");
    const second = enroll(TWO, "https://account-two.example");
    // A seat through each enrollment, in two networks; each room has one more seat.
    const helperBinding = bindThrough(first, ONE, seat(RIG, "helper"), `helper@${RIG}`, "con_helper", FRONT);
    bindThrough(first, ONE, seat("team-b", "scout"), "scout@team-b", "con_scout", FRONT);
    const twinBinding = bindThrough(second, TWO, seat("team-c", "twin"), "twin@team-c", "con_twin", OTHER_FRONT, BETA);
    bindThrough(second, TWO, seat("team-c", "aide"), "aide@team-c", "con_aide", OTHER_FRONT, BETA);
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    answers.set(N.key, memberAnswer("twin@team-c", "con_twin", {}, N));
    const served = await listen();
    const one = await connect(served.url, M);
    const two = await connect(served.url, N);
    // Each acts as its own seat, admitted by the binding that holds its connection, and its room is that enrollment's.
    const whoOne = (await one("rig_whoami")).structured;
    expect(whoOne.identity).toMatchObject({ sessionName: `helper@${RIG}`, networkBinding: { id: helperBinding, connection: "con_helper", basis: "connection",
      basisNote: BASIS_NOTE, enrollment: first } });
    expect(whoOne.room.seats).toEqual(expect.arrayContaining([`helper@${RIG}`, "scout@team-b"]));
    for (const outside of ["twin@team-c", "aide@team-c"]) expect(whoOne.room.seats).not.toContain(outside);
    const whoTwo = (await two("rig_whoami")).structured;
    expect(whoTwo.identity).toMatchObject({ sessionName: "twin@team-c", networkBinding: { id: twinBinding, connection: "con_twin", basis: "connection", enrollment: second } });
    expect(whoTwo.room).toMatchObject({ connection: "con_twin", networks: [BETA] });
    expect(whoTwo.room.seats).toEqual(expect.arrayContaining(["twin@team-c", "aide@team-c"]));
    for (const outside of [`helper@${RIG}`, "scout@team-b"]) expect(whoTwo.room.seats).not.toContain(outside);
    // Each room's work is its own.
    const twoItem = createdId(await two("rig_queue_create", { destination: "aide@team-c", body: "the second room's work" }));
    expect(row(twoItem).sourceSession).toBe("twin@team-c");
    expect(await one("rig_queue_show", { qitemId: twoItem })).toMatchObject(refusedHere);
    expect(await one("rig_queue_create", { destination: "aide@team-c", body: "into the other room" })).toMatchObject(refusedHere);
    expect(await two("rig_queue_create", { destination: "scout@team-b", body: "into the other room" })).toMatchObject(refusedHere);
    // And so are its questions: listed, and answered here and in the daemon, only in their own room.
    const oneAsk = await personAsk("scout@team-b");
    const twoAsk = await personAsk("aide@team-c");
    const listedOne = (await one("rig_question_list")).structured.items;
    const listedTwo = (await two("rig_question_list")).structured.items;
    expect(ids(listedOne)).toEqual([oneAsk]);
    expect(ids(listedTwo)).toEqual([twoAsk]);
    expect(repo.answersAsk(row(oneAsk), "twin@team-c")).toBe(false);
    expect(repo.answersAsk(row(twoAsk), `helper@${RIG}`)).toBe(false);
    expect((await two("rig_question_answer", { qitemId: oneAsk, revision: listedOne[0].revision, choices: pick("b") })).isError).toBe(true);
    expect(row(oneAsk).state).toBe("pending");
    expect((await one("rig_question_answer", { qitemId: oneAsk, revision: listedOne[0].revision, choices: pick("a") })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    expect((await two("rig_question_answer", { qitemId: twoAsk, revision: listedTwo[0].revision, choices: pick("b") })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    expect(actions(oneAsk)).toEqual([{ actor: `helper@${RIG}`, notes: expect.objectContaining({ hubSeat: address(`helper@${RIG}`), connection: "con_helper",
      binding: { id: helperBinding, basis: "connection", enrollment: first } }) }]);
    expect(actions(twoAsk)).toEqual([{ actor: "twin@team-c", notes: expect.objectContaining({ hubSeat: address("twin@team-c"), connection: "con_twin",
      binding: { id: twinBinding, basis: "connection", enrollment: second } }) }]);
  });

  it("the installation a member grant names isn't read any more: its connection alone picks the seat, whatever installation_id says", async () => {
    const first = enroll(ONE, "https://account.example");
    const helperBinding = bindThrough(first, ONE, seat(RIG, "helper"), `helper@${RIG}`, "con_helper", FRONT);
    const served = await listen();
    // Another installation, one that isn't text, and none: each is served as the seat that holds its connection.
    for (const named of [TWO, 42, null]) {
      const answer = memberAnswer(`helper@${RIG}`, "con_helper");
      answers.set(M.key, { ...answer, environment: { ...(answer.environment as Record<string, unknown>), installation_id: named } });
      const m = await connect(served.url, M);
      expect((await m("rig_whoami")).structured.identity, String(named)).toMatchObject({ sessionName: `helper@${RIG}`,
        networkBinding: { id: helperBinding, basis: "connection", enrollment: first } });
    }
  });

  it("two members connected through one enrollment are one room: each reads and works the other's items and answers the other's questions, by its own binding", async () => {
    person("pat");
    const first = enroll(ONE, "https://account.example");
    const samBinding = bindThrough(first, ONE, seat(RIG, "helper"), `helper@${RIG}`, "con_helper", FRONT);
    const scoutBinding = bindThrough(first, ONE, seat("team-b", "scout"), "scout@team-b", "con_scout", FRONT);
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    answers.set(N.key, memberAnswer("scout@team-b", "con_scout", {}, N));
    const served = await listen();
    const sam = await connect(served.url, M);
    const scout = await connect(served.url, N);
    // Work one sends, the other reads, claims and closes, and the sender reads the result.
    const toScout = createdId(await sam("rig_queue_create", { destination: "scout@team-b", body: "Check the plan." }));
    expect((await scout("rig_queue_show", { qitemId: toScout })).isError).toBe(false);
    expect((await scout("rig_queue_claim", { qitemId: toScout })).isError).toBe(false);
    expect((await scout("rig_queue_update", { qitemId: toScout, state: "done", closureReason: "no-follow-on", resolution: "Checked." })).isError).toBe(false);
    expect(row(toScout).state).toBe("done");
    expect((await sam("rig_queue_show", { qitemId: toScout })).isError).toBe(false);
    // Each answers the other seat's question to a person, recorded as its own agent, admitted by its own binding.
    const samAsk = await personAsk(`helper@${RIG}`);
    const scoutAsk = await personAsk("scout@team-b");
    const listed = (await sam("rig_question_list")).structured.items;
    expect(ids(listed).sort()).toEqual([samAsk, scoutAsk].sort());
    const revisionOf = (qitemId: string) => listed.find((item: any) => item.qitemId === qitemId).revision;
    expect((await sam("rig_question_answer", { qitemId: scoutAsk, revision: revisionOf(scoutAsk), choices: pick("a") })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    expect((await scout("rig_question_answer", { qitemId: samAsk, revision: revisionOf(samAsk), choices: pick("b") })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    expect(actions(scoutAsk)).toEqual([{ actor: `helper@${RIG}`,
      notes: expect.objectContaining({ connection: "con_helper", binding: { id: samBinding, basis: "connection", enrollment: first } }) }]);
    expect(actions(samAsk)).toEqual([{ actor: "scout@team-b",
      notes: expect.objectContaining({ connection: "con_scout", binding: { id: scoutBinding, basis: "connection", enrollment: first } }) }]);
  });

  it("one enrollment is one room across a handle rename: seats whose bindings store the network's front before and after it work together, and a seat bound with a hub URL to that front isn't in it", async () => {
    person("pat");
    const first = enroll(ONE, "https://account.example");
    bindThrough(first, ONE, seat(RIG, "helper"), `helper@${RIG}`, "con_helper", FRONT);
    // Connected after the network's handle was renamed: the account's front for it is another URL now.
    bindThrough(first, ONE, seat("team-b", "scout"), "scout@team-b", "con_scout", "https://account.example/n/crew-renamed/mcp");
    // Bound with a hub URL to that front, in the same network: a --hub binding is never in an enrollment's room.
    bind(seat("team-c", "direct"), "direct@team-c", "con_direct", ALPHA, "active", FRONT);
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const seats = (await m("rig_whoami")).structured.room.seats;
    expect(seats).toEqual(expect.arrayContaining([`helper@${RIG}`, "scout@team-b"]));
    expect(seats).not.toContain("direct@team-c");
    const toScout = createdId(await m("rig_queue_create", { destination: "scout@team-b", body: "for the renamed side" }));
    expect(row(toScout).destinationSession).toBe("scout@team-b");
    expect(await m("rig_queue_create", { destination: "direct@team-c", body: "outside the room" })).toMatchObject(refusedHere);
    const ask = await personAsk("scout@team-b");
    const directAsk = await personAsk("direct@team-c");
    const listed = (await m("rig_question_list")).structured.items;
    expect(ids(listed)).toEqual([ask]);
    // The daemon reads the room the same way.
    expect(repo.answersAsk(row(ask), `helper@${RIG}`)).toBe(true);
    expect(repo.answersAsk(row(directAsk), `helper@${RIG}`)).toBe(false);
    expect((await m("rig_question_answer", { qitemId: ask, revision: listed[0].revision, choices: pick("a") })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
  });

  it("a room seat that can't be read is counted in both lists' incomplete, and a question that may be its own isn't answered as not waiting", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const scoutNode = (db.prepare("SELECT node_id AS id FROM sessions WHERE session_name = ?").get("scout@team-b") as { id: string }).id;
    const scoutAsk = await personAsk("scout@team-b");
    // From here the scout's seat can't be read: its whoami fails at once.
    let failing = true;
    beforeDaemon = (request) => {
      const url = new URL(request.url);
      return failing && url.pathname === "/api/whoami" && url.searchParams.get("nodeId") === scoutNode
        ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }) : undefined;
    };
    const items = await m("rig_queue_list");
    expect(items.isError, items.text).toBe(false);
    expect(items.structured.incomplete).toMatchObject({ unreadSeats: 1 });
    // A list of its own seat's items has all of them.
    expect((await m("rig_queue_list", { owned: true })).structured).not.toHaveProperty("incomplete");
    const questions = (await m("rig_question_list")).structured;
    expect(ids(questions.items)).not.toContain(scoutAsk);
    expect(questions.incomplete).toMatchObject({ unreadSeats: 1 });
    // The scout's question may be the room's: unknown now, so it isn't answered, and isn't called not waiting.
    const refused = await m("rig_question_answer", { qitemId: scoutAsk, revision: repo.decisionRevision(row(scoutAsk)), choices: pick("a") });
    expect(refused).toMatchObject({ isError: true, structured: { code: "questions_unavailable" } });
    expect(row(scoutAsk).state).toBe("pending");
    expect(answersTo(scoutAsk)).toBe(0);
    // Read again, the seat is in the room, and its question is listed and answered.
    failing = false;
    const again = (await m("rig_question_list")).structured;
    expect(again).not.toHaveProperty("incomplete");
    expect(ids(again.items)).toEqual([scoutAsk]);
    expect((await m("rig_question_answer", { qitemId: scoutAsk, revision: again.items[0].revision, choices: pick("a") })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
  });

  it("a member's whoami and its answer's notes name the binding it was admitted by and its connection, for a seat bound with a hub URL as for one through an enrollment", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const helperBinding = (db.prepare("SELECT id FROM network_bindings WHERE connection_id = 'con_helper' AND state = 'active'").get() as { id: string }).id;
    // The daemon's own view of the binding (its network) comes with it, beside how it was known to be the grant's.
    expect((await m("rig_whoami")).structured.identity.networkBinding).toMatchObject({ id: helperBinding, hubSeat: address(`helper@${RIG}`), connection: "con_helper",
      network: ALPHA, basis: "connection", basisNote: BASIS_NOTE });
    const ask = await personAsk("scout@team-b");
    const [item] = (await m("rig_question_list")).structured.items;
    expect((await m("rig_question_answer", { qitemId: ask, revision: item.revision, choices: pick("a") })).structured).toMatchObject({ ok: true, outcome: "answered" });
    expect(actions(ask)[0]!.notes).toMatchObject({ hubSeat: address(`helper@${RIG}`), connection: "con_helper",
      binding: { id: helperBinding, basis: "connection", hubUrl: "https://hub.example" } });
  });

  it("a member's answer is checked by its connection when the daemon records it: an address moved meanwhile on the same connection is still admitted, another connection isn't", async () => {
    twoNetworks();
    person("pat");
    answers.set(M.key, memberAnswer(`helper@${RIG}`, "con_helper"));
    const m = await connect((await listen()).url, M);
    const helperBinding = (db.prepare("SELECT id FROM network_bindings WHERE connection_id = 'con_helper' AND state = 'active'").get() as { id: string }).id;
    const renamed = await personAsk("scout@team-b");
    const moved = await personAsk("scout@team-b");
    const listed = (await m("rig_question_list")).structured.items;
    const revisionOf = (qitemId: string) => listed.find((item: any) => item.qitemId === qitemId).revision;
    // What happens to the member's binding after its answer was checked here and before the daemon records it.
    let meanwhile = () => {};
    beforeDaemon = (request) => {
      if (new URL(request.url).pathname === "/api/mission-control/action") meanwhile();
      return undefined;
    };
    // The address moves, as a rename or a location fix moves it, on the same connection: admitted, recorded with it.
    meanwhile = () => { db.prepare("UPDATE network_bindings SET hub_seat = ? WHERE id = ?").run(address("helper2@team-a"), helperBinding); };
    expect((await m("rig_question_answer", { qitemId: renamed, revision: revisionOf(renamed), choices: pick("a") })).structured)
      .toMatchObject({ ok: true, outcome: "answered" });
    expect(row(renamed).state).toBe("done");
    expect(actions(renamed)).toEqual([{ actor: `helper@${RIG}`, notes: expect.objectContaining({ route: "network-member", hubSeat: address(`helper@${RIG}`),
      connection: "con_helper", binding: { id: helperBinding, basis: "connection", hubUrl: "https://hub.example" } }) }]);
    // The binding holds another connection by then: another participant, so the answer isn't admitted as this one's.
    meanwhile = () => { db.prepare("UPDATE network_bindings SET connection_id = ? WHERE id = ?").run("con_helper_next", helperBinding); };
    expect((await m("rig_question_answer", { qitemId: moved, revision: revisionOf(moved), choices: pick("a") })).isError).toBe(true);
    expect(row(moved).state).toBe("pending");
    expect(answersTo(moved)).toBe(0);
  });
});
