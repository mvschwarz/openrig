// rig mcp serve --http --grant-service against the daemon's real routes and a fake grant service speaking
// openrig.grant/v1: each request's key is checked with the grant service for this daemon's self id, every answer but
// active is refused with no fallback, and an external caller reaches only its own items and the team's questions to it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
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
import { addHumanFragment, loadHumanRegistry } from "../../daemon/src/domain/gateway/human-registry.js";
import { setDefaultPerson } from "../../daemon/src/domain/gateway/participants.js";
import { makeQueuePorts } from "../../daemon/src/domain/gateway/slack/queue-access.js";
import { buildOutboundMessage } from "../../daemon/src/domain/gateway/slack/message.js";
import { outsideWait, outsideWaitOver } from "../../daemon/src/domain/network/network-requests.js";
import { createHash, randomBytes } from "node:crypto";
import { addGrant, McpHttpConfigError, readGrantServiceHeader, startMcpHttpServer } from "../src/mcp-http.js";
import { mcpCommand } from "../src/commands/mcp.js";

const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "1" } } };
const SCHEMA = "openrig.grant/v1";
const KEY = `${"8977f2dc0000aaaa1111bbbb"}.cus_VVMAexample01.${"ab".repeat(24)}`;
/** The caller's seat here, as the rows it writes carry it. */
const CALLER = "cus-vvmaexample01-caller@team-a";
const INSTANCE = "core-test-01";
/** A seat's agent address as a grant names it: pod-seat@rig@location, at this instance unless another location is given. */
const at = (seat: string, location = INSTANCE) => `${seat}@${location}`;

/** The grant service's active answer for KEY, as grantV1 builds it. Core reads only principal.id of the principal. */
const active = (extra: Record<string, unknown> = {}) => ({
  schema: SCHEMA, status: "active",
  principal: { id: "cus_VVMAexample01", kind: "external_caller", label: "External caller …mple01" },
  grant: { id: "8977f2dc0000aaaa1111bbbb", version: 6, updated_at: "2026-10-26T10:30:00.000Z", expires_at: null, cache_seconds: 0, revocation: "per_request" },
  environment: { id: "team-a", core_instance: INSTANCE, studio: "https://studio.example", lead: "lead@team-a" },
  seat: at(CALLER), rigs: ["team-a"], artifact_roots: ["proof"], access_class: "work",
  objects: { queue: ["create", "show", "list"], artifact: ["read"] }, team: { id: "software-factory", version: "1" },
  ...extra,
});

describe("rig mcp serve --http --grant-service on the daemon's routes", () => {
  let db: Database.Database;
  let home: string;
  let shared: string;
  let repo: QueueRepository;
  let daemon: ServerType;
  let daemonUrl: string;
  let setup: ReturnType<typeof createTestApp>;
  /** The daemon app's deps, so a test can serve a second app on the same database with one more (a bearer). */
  let appDeps: Record<string, unknown>;
  let service: http.Server;
  let serviceUrl: string;
  /** What the fake authority answers next: [HTTP status, body or raw text]. */
  let answer: () => [number, unknown];
  /** A daemon route made to fail: its answer, or undefined to serve the request as usual. */
  let broken: ((req: Request) => Response | undefined) | undefined;
  let asked: Array<{ headers: http.IncomingHttpHeaders; body: string }>;
  const closers: Array<() => Promise<void>> = [];
  const saved = { home: process.env.OPENRIG_HOME, session: process.env.OPENRIG_SESSION_NAME };

  beforeEach(async () => {
    db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-grant-"));
    shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-grant-shared-")));
    process.env.OPENRIG_HOME = home;
    process.env.OPENRIG_SESSION_NAME = "env-seat@elsewhere";
    const bus = new EventBus(db);
    repo = new QueueRepository(db, bus, { validateRig: () => true });
    // Steering's own write path, so a person's answer through an assistant goes where Steering's does.
    const missionControlWriteContract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo: repo, actionLog: new MissionControlActionLog(db) });
    appDeps = { queueRepo: repo, missionControlWriteContract, filesAllowlist: [{ name: "proof", canonicalPath: shared }] };
    setup = createTestApp(db, { appDeps });
    broken = undefined;
    const fetchRoute = (...args: Parameters<typeof setup.app.fetch>) => broken?.(args[0]) ?? setup.app.fetch(...args);
    daemon = await new Promise<ServerType>((resolve) => { const s = serve({ fetch: fetchRoute, port: 0, hostname: "127.0.0.1" }, () => resolve(s)); });
    daemonUrl = `http://127.0.0.1:${(daemon.address() as AddressInfo).port}`;
    setSelfHostId(INSTANCE);
    asked = [];
    answer = () => [200, active()];
    service = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        asked.push({ headers: req.headers, body });
        const [status, reply] = answer();
        res.writeHead(status, { "Content-Type": "application/json" }).end(typeof reply === "string" ? reply : JSON.stringify(reply));
      });
    });
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    serviceUrl = `http://127.0.0.1:${(service.address() as AddressInfo).port}/api/connector/v1/grant`;
    seat("team-a", "cus-vvmaexample01-caller");
  });

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await new Promise<void>((resolve) => service.close(() => resolve()));
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    setSelfHostId(null);
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(shared, { recursive: true, force: true });
    if (saved.home === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved.home;
    if (saved.session === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = saved.session;
  });

  /** A managed seat the daemon's whoami can answer for. */
  function seat(rigName: string, member: string) {
    const rig = setup.rigRepo.listRigs?.().find((r: { name: string }) => r.name === rigName) ?? setup.rigRepo.createRig(rigName);
    const node = setup.rigRepo.addNode(rig.id, `pod.${member}`, { role: "worker" });
    setup.sessionRegistry.registerSession(node.id, `${member}@${rigName}`);
    return node;
  }

  async function listen(header?: { name: string; value: string }, taskDestination?: string) {
    const served = await startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0, tokenFile: path.join(home, "mcp-http-tokens.json"),
      taskDestination, grantService: { url: serviceUrl, ...(header ? { header } : {}), timeoutMs: 1_000 } });
    closers.push(() => served.close());
    return served;
  }

  async function connect(url: string, token = KEY) {
    const client = new Client({ name: "grant-service-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    closers.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError === true, structured: result.structuredContent as Record<string, any>, text: (result.content as Array<{ text: string }>)[0]?.text ?? "" };
    };
    return Object.assign(call, { tools: async () => (await client.listTools()).tools.map((tool) => tool.name),
      catalog: () => client.listTools(), instructions: () => client.getInstructions() });
  }

  const post = (url: string, headers: Record<string, string> = {}) => fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(INITIALIZE),
  });
  const rows = () => (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
  const create = (sourceSession: string, destinationSession: string, body: string) =>
    repo.create({ sourceSession, destinationSession, body, nudge: false } as never);

  it.each(["cus_VVMAexample01", "acct_0123456789ABCDEF"])("accepts the issuing service's principal %s without changing its identity", async (principal) => {
    thisHostsDaemon();
    seat("team-a", "lead");
    const caller = principal.startsWith("cus_") ? CALLER : "issuer-helper@team-a";
    if (caller !== CALLER) seat("team-a", "issuer-helper");
    const key = `${"8977f2dc0000aaaa1111bbbb"}.${principal}.${"ab".repeat(24)}`;
    answer = () => [200, active({ principal: { id: principal }, seat: at(caller) })];
    const ask = await connect((await listen()).url, key);
    const result = await ask("rig_queue_create", { destination: "lead@team-a", body: "Read this caller's task" });
    expect(result.isError).toBe(false);
    const row = db.prepare("SELECT source_session AS source FROM queue_items WHERE qitem_id = ?")
      .get(result.structured.qitemId) as { source: string };
    expect(row.source).toBe(caller);
    const transition = db.prepare("SELECT identity_principal AS principal FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id LIMIT 1")
      .get(result.structured.qitemId) as { principal: string };
    expect(JSON.parse(transition.principal)).toMatchObject({ source: "grant-service", id: principal });
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every(request => request.headers.authorization === `Bearer ${key}`)).toBe(true);
    expect(asked.every(request => JSON.parse(request.body).instance === INSTANCE)).toBe(true);
  });

  it("keeps malformed key fields outside the grant-service request", async () => {
    const served = await listen();
    const malformed = [KEY + "x", KEY.replace("cus_VVMAexample01", "acct_short"), KEY.replace("8977f2dc0000aaaa1111bbbb", "not-a-connection")];
    for (const key of malformed) expect((await post(served.url, { Authorization: `Bearer ${key}` })).status).toBe(401);
    expect(asked).toHaveLength(0);
  });

  it("routes an address-free first task to the operator's receiver with caller attribution, retry identity and revision lineage", async () => {
    seat("team-a", "lead"); // pod.lead exists without any delegates_to edge.
    const { url } = await listen(undefined, "pod-lead@team-a");
    const ask = await connect(url);
    expect(rows()).toBe(0);
    const catalog = (await ask.catalog()).tools;
    expect(catalog.map((tool) => tool.name).sort()).toEqual(["rig_artifact_read", "rig_queue_create", "rig_queue_list", "rig_queue_show"]);
    expect(catalog.find((tool) => tool.name === "rig_queue_create")?.inputSchema.required).not.toContain("destination");
    expect(ask.instructions()).toContain("You may omit destination");
    expect(ask.instructions()).not.toMatch(/rig_whoami|rig_team|rig_queue_claim|rig_queue_handoff|rig_queue_decide/);
    const args = { qitemId: "qitem-first-task", body: "Create a useful file and return it" };
    const first = await ask("rig_queue_create", args);
    expect(first.isError).toBe(false);
    expect(repo.getById(args.qitemId)).toMatchObject({ sourceSession: CALLER, destinationSession: "lead@team-a", body: args.body });
    const retry = await ask("rig_queue_create", args);
    expect(retry.isError).toBe(false);
    expect(retry.structured.qitemId).toBe(args.qitemId);
    expect(rows()).toBe(1);
    const revision = await ask("rig_queue_create", { body: "Improve the file", revises: args.qitemId });
    expect(revision.isError).toBe(false);
    expect(repo.getById(revision.structured.qitemId)).toMatchObject({ sourceSession: CALLER, destinationSession: "lead@team-a",
      chainOfRecord: [args.qitemId], body: `Revision of ${args.qitemId}.\n\nImprove the file` });
    // A supplied destination still takes the original route, even with a different configured receiver.
    expect((await ask("rig_queue_create", { destination: "other@team-a", body: "Explicit task" })).isError).toBe(false);
    expect((await ask("rig_queue_show", { qitemId: args.qitemId })).isError).toBe(false);
    fs.writeFileSync(path.join(shared, "first-result.md"), "Team's returned file");
    db.prepare("UPDATE queue_items SET evidence_ref = ? WHERE qitem_id = ?").run(path.join(shared, "first-result.md"), args.qitemId);
    expect((await ask("rig_artifact_read", { qitemId: args.qitemId })).text).toContain("Team's returned file");
    expect((await ask("rig_artifact_read", { root: "proof", path: "first-result.md" })).structured.code).toBe("out_of_scope");
  });

  it("describes rig_team as the network for an authenticated grant-service caller", async () => {
    answer = () => [200, active({ objects: { team: ["list"] } })];
    const { url } = await listen();
    const ask = await connect(url);
    const tool = (await ask.catalog()).tools.find(tool => tool.name === "rig_team");
    expect(tool?.title).toBe("Show my network");
    expect(tool?.annotations?.title).toBe("Show my network");
    expect(tool?.description).toContain("on your network");
  });

  it("also serves an address-free first task to a client pinned to protocol 2026-07-28", async () => {
    seat("team-a", "lead");
    const { url } = await listen(undefined, "pod-lead@team-a");
    const client = new ModernClient({ name: "first-task", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(new ModernTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${KEY}` } } }));
    closers.push(() => client.close());
    expect(client.getProtocolEra()).toBe("modern");
    const tools = (await client.listTools()).tools;
    expect(tools.find((tool) => tool.name === "rig_queue_create")?.inputSchema.required).not.toContain("destination");
    const result = await client.callTool({ name: "rig_queue_create", arguments: { qitemId: "qitem-modern-first", body: "Create the file" } });
    expect(result.isError).not.toBe(true);
    expect(repo.getById("qitem-modern-first")).toMatchObject({ sourceSession: CALLER, destinationSession: "lead@team-a" });
  });

  it("does not infer a receiver from grant metadata, caller identity or an empty queue", async () => {
    const { url } = await listen(); // The fixture's environment.lead is deliberately not a routing contract.
    const ask = await connect(url);
    expect((await ask("rig_queue_create", { body: "First task" })).structured.code).toBe("task_destination_unavailable");
    expect(rows()).toBe(0);
    expect((await ask("rig_queue_create", { destination: "lead@team-a", body: "Explicit still works" })).isError).toBe(false);
  });

  it.each([CALLER, "cus-another-caller@team-a", "pod-lead@team-b"])("never uses configured receiver %s outside the caller's team scope", async (target) => {
    const { url } = await listen(undefined, target);
    const ask = await connect(url);
    expect((await ask("rig_queue_create", { body: "First task" })).structured.code).toBe("out_of_scope");
    expect(rows()).toBe(0);
  });

  it("requires one existing receiver and rejects ambiguous rig names without writing", async () => {
    const { url } = await listen(undefined, "pod-lead@team-a");
    const ask = await connect(url);
    expect((await ask("rig_queue_create", { body: "Receiver absent" })).structured.code).toBe("task_destination_unavailable");
    seat("team-a", "lead");
    setup.rigRepo.createRig("team-a");
    expect((await ask("rig_queue_create", { body: "Rig ambiguous" })).structured.code).toBe("task_destination_unavailable");
    expect(rows()).toBe(0);
  });

  it("a person who names their lead by its name alone reaches that seat of the connection's one rig", async () => {
    seat("team-a", "lead");
    const { url } = await listen();
    const ask = await connect(url);
    const sent = await ask("rig_queue_create", { qitemId: "qitem-bare-name", destination: "pod-lead", body: "Do this directly" });
    expect(sent.isError).toBe(false);
    expect(repo.getById("qitem-bare-name")).toMatchObject({ sourceSession: CALLER, destinationSession: "lead@team-a" });
    // A name that is no seat there says so; the caller's own seat stays a scope refusal. Neither writes anything.
    for (const name of ["my-lead", ""]) {
      expect((await ask("rig_queue_create", { destination: name, body: "Nobody" })).structured.code).toBe("destination_not_found");
    }
    expect((await ask("rig_queue_create", { destination: "cus-vvmaexample01-caller", body: "Myself" })).structured.code).toBe("out_of_scope");
    expect(rows()).toBe(1);
    const described = (await ask.catalog()).tools.find((tool) => tool.name === "rig_queue_create")?.inputSchema.properties?.destination as { description?: string };
    expect(described.description).toContain("name alone");
  });

  describe("a name alone reaches the seat's actual session", () => {
    /** A seat whose session is its own name, as a self-attached seat's is, rather than its pod-member form. */
    function namedSeat(rigName: string, member: string, session: string) {
      const rig = setup.rigRepo.listRigs?.().find((r: { name: string }) => r.name === rigName) ?? setup.rigRepo.createRig(rigName);
      const node = setup.rigRepo.addNode(rig.id, `pod.${member}`, { role: "worker" });
      setup.sessionRegistry.registerSession(node.id, session);
    }

    it("finds a seat by its session's own name, that name's slug, or its pod-member form, and stores its actual session", async () => {
      namedSeat("team-a", "caller-7f3a", "Workshop.Caller@team-a");
      const { url } = await listen();
      const ask = await connect(url);
      for (const [name, qitemId] of [["Workshop.Caller", "qitem-own-name"], ["workshop-caller", "qitem-slug"], ["pod-caller-7f3a", "qitem-pod-member"]]) {
        const sent = await ask("rig_queue_create", { qitemId, destination: name, body: `Reach me as ${name}` });
        expect(sent.isError).toBe(false);
        expect(repo.getById(qitemId)).toMatchObject({ sourceSession: CALLER, destinationSession: "Workshop.Caller@team-a" });
      }
      expect(rows()).toBe(3);
    });

    it("names the candidates when a name matches no seat exactly and two by slug, and writes nothing", async () => {
      namedSeat("team-a", "reviewer", "reviewer@team-a");
      namedSeat("team-a", "reviewer-two", "Reviewer@team-a");
      const { url } = await listen();
      const ask = await connect(url);
      const refused = await ask("rig_queue_create", { destination: "REVIEWER", body: "Which one?" });
      expect(refused.structured).toMatchObject({ code: "destination_ambiguous" });
      expect([...refused.structured.candidates].sort()).toEqual(["Reviewer@team-a", "reviewer@team-a"]);
      expect(rows()).toBe(0);
    });

    it("says no such seat, naming rig_team when the grant offers it, apart from a scope refusal and an unreadable team", async () => {
      namedSeat("team-a", "lead", "lead@team-a");
      answer = () => [200, active({ objects: { queue: ["create", "show", "list"], team: ["list"] } })];
      const { url } = await listen();
      const ask = await connect(url);
      const missing = await ask("rig_queue_create", { destination: "led", body: "Typo" });
      expect(missing.structured).toMatchObject({ code: "destination_not_found" });
      expect(missing.text).toContain("No seat here is named 'led'");
      expect(missing.text).toContain("rig_team lists the seats you can reach");
      broken = (req) => req.method === "GET" && /\/api\/rigs\/[^/]+\/nodes$/.test(new URL(req.url).pathname)
        ? new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "Content-Type": "application/json" } }) : undefined;
      expect((await ask("rig_queue_create", { destination: "lead", body: "Unread" })).structured).toMatchObject({ code: "destination_unchecked" });
      broken = undefined;
      expect(rows()).toBe(0);
      expect((await ask("rig_queue_create", { destination: "lead", body: "Reached" })).isError).toBe(false);
      expect(rows()).toBe(1);
    });

    it("still reads a team whose older seats have no pod, naming them by their recorded session", async () => {
      namedSeat("team-a", "lead", "lead@team-a");
      const rig = setup.rigRepo.listRigs().find((r: { name: string }) => r.name === "team-a")!;
      const flat = setup.rigRepo.addNode(rig.id, "r01-dev", { role: "worker" });
      setup.sessionRegistry.registerSession(flat.id, "r01-dev@team-a");
      // No session yet: it can't be named, and it doesn't turn every name into "try again".
      setup.rigRepo.addNode(rig.id, "r02-qa", { role: "worker" });
      const { url } = await listen();
      const ask = await connect(url);
      expect((await ask("rig_queue_create", { qitemId: "qitem-pod-seat", destination: "lead", body: "Pod seat" })).isError).toBe(false);
      expect((await ask("rig_queue_create", { qitemId: "qitem-flat-seat", destination: "r01-dev", body: "Flat seat" })).isError).toBe(false);
      expect(repo.getById("qitem-flat-seat")).toMatchObject({ destinationSession: "r01-dev@team-a" });
      expect((await ask("rig_queue_create", { destination: "r02-qa", body: "Unnamed" })).structured.code).toBe("destination_not_found");
      expect(rows()).toBe(2);
    });

    it("an exact name wins over another seat's slug twin, as a name alone and as the configured receiver", async () => {
      namedSeat("team-a", "lead", "pod-lead@team-a");
      namedSeat("team-a", "other", "Pod.Lead@team-a");
      const { url } = await listen(undefined, "pod-lead@team-a");
      const ask = await connect(url);
      expect((await ask("rig_queue_create", { qitemId: "qitem-exact-name", destination: "pod-lead", body: "Exact" })).isError).toBe(false);
      expect((await ask("rig_queue_create", { qitemId: "qitem-exact-receiver", body: "Receiver" })).isError).toBe(false);
      for (const qitemId of ["qitem-exact-name", "qitem-exact-receiver"]) expect(repo.getById(qitemId)).toMatchObject({ destinationSession: "pod-lead@team-a" });
    });

    it("a pod-member name that reached one seat still does beside a self-attached slug twin", async () => {
      namedSeat("team-a", "lead", "lead@team-a");
      namedSeat("team-a", "twin", "Pod_Lead@team-a");
      const { url } = await listen();
      const ask = await connect(url);
      expect((await ask("rig_queue_create", { qitemId: "qitem-pod-member-kept", destination: "pod-lead", body: "As before" })).isError).toBe(false);
      expect(repo.getById("qitem-pod-member-kept")).toMatchObject({ destinationSession: "lead@team-a" });
    });

    it("without team/list, another caller's name answers the same whether or not its seat exists, before the team is read", async () => {
      let nodeReads = 0;
      broken = (req) => { if (/\/api\/rigs\/[^/]+\/nodes$/.test(new URL(req.url).pathname)) nodeReads++; return undefined; };
      const { url } = await listen();
      const ask = await connect(url);
      const answers = async () => Promise.all(["cus-other-connection", "Cus_Other_Connection"].map(async (destination) =>
        (await ask("rig_queue_create", { destination, body: "Hidden?" })).structured));
      const absent = await answers();
      namedSeat("team-a", "other-connection", "cus-other-connection@team-a");
      const present = await answers();
      expect(present).toEqual(absent);
      // As written it's out of scope, without a read; a slug of it reads as no seat at all.
      expect(absent.map((answer) => answer.code)).toEqual(["out_of_scope", "destination_not_found"]);
      expect(nodeReads).toBe(2);
      expect(rows()).toBe(0);
    });

    it("a seat the grant can't address never shadows one it can, by name alone", async () => {
      namedSeat("team-a", "visible", "Pod_Hidden@team-a");
      const { url } = await listen();
      const ask = await connect(url);
      expect((await ask("rig_queue_create", { qitemId: "qitem-slug-alone", destination: "pod-hidden", body: "Slug" })).isError).toBe(false);
      // Another caller's seat whose pod-member form is the name exactly: hidden without team/list, so it doesn't count.
      namedSeat("team-a", "hidden", "cus-other-connection@team-a");
      expect((await ask("rig_queue_create", { qitemId: "qitem-slug-beside-hidden", destination: "pod-hidden", body: "Slug" })).isError).toBe(false);
      for (const qitemId of ["qitem-slug-alone", "qitem-slug-beside-hidden"]) expect(repo.getById(qitemId)).toMatchObject({ destinationSession: "Pod_Hidden@team-a" });
    });

    it("a configured receiver that names only a hidden seat is unavailable, as when it names none, and never names that seat", async () => {
      const { url } = await listen(undefined, "pod-hidden@team-a");
      const ask = await connect(url);
      const none = await ask("rig_queue_create", { body: "Receiver?" });
      namedSeat("team-a", "hidden", "cus-other-connection@team-a");
      const hidden = await ask("rig_queue_create", { body: "Receiver?" });
      expect(hidden.structured).toEqual(none.structured);
      expect(hidden.structured.code).toBe("task_destination_unavailable");
      expect(JSON.stringify(hidden)).not.toContain("cus-other-connection");
      expect(rows()).toBe(0);
      namedSeat("team-a", "visible", "Pod_Hidden@team-a");
      expect((await ask("rig_queue_create", { qitemId: "qitem-receiver-beside-hidden", body: "Receiver" })).isError).toBe(false);
      expect(repo.getById("qitem-receiver-beside-hidden")).toMatchObject({ destinationSession: "Pod_Hidden@team-a" });
    });
  });

  it("with several rigs, a name alone reaches only the configured receiver of that name; a refusal says to omit destination, without naming it", async () => {
    seat("team-a", "lead");
    seat("team-a", "other"); // A seat of one of the rigs: with several, its name alone still doesn't pick that rig.
    answer = () => [200, active({ rigs: ["team-a", "team-b"] })];
    const { url } = await listen(undefined, "pod-lead@team-a");
    const ask = await connect(url);
    expect((await ask("rig_queue_create", { qitemId: "qitem-bare-receiver", destination: "pod-lead", body: "Do this directly" })).isError).toBe(false);
    expect(repo.getById("qitem-bare-receiver")).toMatchObject({ destinationSession: "lead@team-a" });
    for (const destination of ["pod-other", "my-lead", "pod-lead@team-c"]) {
      const refused = await ask("rig_queue_create", { destination, body: "Ambiguous or unknown" });
      expect(refused.structured).toMatchObject({ code: "out_of_scope", message: expect.stringContaining("Omit destination to reach the team's configured receiver.") });
      expect(refused.structured.message).not.toContain("pod-lead@team-a");
    }
    expect(rows()).toBe(1);
  });

  it("a receiver outside this connection's grant neither captures a name alone nor gives the hint", async () => {
    seat("team-a", "lead");
    seat("team-b", "lead");
    const { url } = await listen(undefined, "pod-lead@team-b");
    const ask = await connect(url);
    expect((await ask("rig_queue_create", { qitemId: "qitem-own-lead", destination: "pod-lead", body: "Do this directly" })).isError).toBe(false);
    expect(repo.getById("qitem-own-lead")).toMatchObject({ destinationSession: "lead@team-a" });
    const refused = await ask("rig_queue_create", { destination: "my-lead", body: "Nobody" });
    expect(refused.structured.code).toBe("destination_not_found");
    expect(refused.structured.message).not.toContain("Omit destination");
    expect(rows()).toBe(1);
  });

  it("rechecks the grant and receiver after connection, with no write after removal or revocation", async () => {
    const receiver = seat("team-a", "lead");
    const { url } = await listen(undefined, "pod-lead@team-a");
    const ask = await connect(url);
    expect((await ask("rig_queue_create", { body: "Granted" })).isError).toBe(false);
    setup.rigRepo.deleteNode(receiver.id);
    expect((await ask("rig_queue_create", { body: "Receiver removed" })).structured.code).toBe("task_destination_unavailable");
    seat("team-a", "lead");
    answer = () => [200, active({ objects: { queue: ["show", "list"], artifact: ["read"] } })];
    await expect(ask("rig_queue_create", { body: "Create permission removed" })).rejects.toThrow();
    answer = () => [401, { schema: SCHEMA, status: "revoked" }];
    await expect(ask("rig_queue_create", { body: "Revoked" })).rejects.toThrow();
    expect(rows()).toBe(1);
  });

  it("rejects task destination configuration without grant service or with non-local seat syntax", async () => {
    const base = { daemonUrl, host: "127.0.0.1", port: 0, tokenFile: path.join(home, "unused") };
    await expect(startMcpHttpServer({ ...base, taskDestination: "pod-lead@team-a" })).rejects.toThrow("needs --grant-service");
    for (const target of ["", "lead", "a@b@host", "person@external", "lead @team-a"]) {
      await expect(startMcpHttpServer({ ...base, grantService: { url: serviceUrl }, taskDestination: target })).rejects.toThrow(McpHttpConfigError);
    }
  });

  it("requires HTTP and a grant service for the task-destination CLI option", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitCode = process.exitCode;
    try {
      for (const args of [[], ["--http"]]) {
        process.exitCode = undefined;
        await mcpCommand().parseAsync(["serve", "--port", "1", "--task-destination", "pod-lead@team-a", ...args], { from: "user" });
        expect(process.exitCode).toBe(1);
      }
      expect(quiet).toHaveBeenCalledWith("--task-destination needs --http --grant-service");
    } finally {
      process.exitCode = exitCode;
      quiet.mockRestore();
    }
  });

  it("asks the grant service on every request with the raw key and this daemon's self id, acts as the grant's seat, and never reads the token file", async () => {
    const fileToken = await addGrant(path.join(home, "mcp-http-tokens.json"), { name: "local", seat: "local@team-a", rigs: ["team-a"], roots: [], workspace: false, owner: true });
    const served = await listen({ name: "x-example-bypass", value: "preview-secret" });
    expect(served.authenticated).toBe(true);
    const asExternal = await connect(served.url);
    expect((await asExternal.tools()).sort()).toEqual(["rig_artifact_read", "rig_queue_create", "rig_queue_list", "rig_queue_show"]);
    const created = await asExternal("rig_queue_create", { destination: "lead@team-a", body: "please build it" });
    expect(created.isError).toBe(false);
    expect(repo.getById(created.structured.qitemId)?.sourceSession).toBe(CALLER);

    expect(asked.length).toBeGreaterThanOrEqual(3);
    for (const request of asked) {
      expect(request.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(request.headers["content-type"]).toBe("application/json");
      expect(request.headers["x-example-bypass"]).toBe("preview-secret");
      expect(JSON.parse(request.body)).toEqual({ instance: INSTANCE });
    }
    // A token-file credential, even an owner's, is just an unknown key here, refused before any call to the grant service.
    const before = asked.length;
    expect((await post(served.url, { Authorization: `Bearer ${fileToken}` })).status).toBe(401);
    expect(asked.length).toBe(before);
  });

  /** This host's own daemon, provably: the id it minted (read from its database) is the id its /healthz answers with. */
  function thisHostsDaemon() {
    const identity = path.join(home, "identity.sqlite");
    const idDb = createDb(identity);
    idDb.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY, host_id TEXT)");
    idDb.prepare("INSERT INTO self_host_identity VALUES (1, ?)").run(INSTANCE);
    idDb.close();
    vi.stubEnv("OPENRIG_DB", identity);
    closers.push(async () => { vi.unstubAllEnvs(); });
  }

  it("records the grant service's principal, with its grant id and version, on the rows its caller writes", async () => {
    thisHostsDaemon();
    const asExternal = await connect((await listen()).url);
    const created = await asExternal("rig_queue_create", { destination: "lead@team-a", body: "attributed to the external caller" });
    expect(created.isError).toBe(false);
    expect(db.prepare("SELECT identity_provenance AS p, identity_principal AS who FROM queue_transitions WHERE qitem_id = ?").get(created.structured.qitemId))
      .toEqual({ p: "principal:v1", who: JSON.stringify({ source: "grant-service", id: "cus_VVMAexample01", grant: "8977f2dc0000aaaa1111bbbb", version: 6 }) });
  });

  it("labels who created a row and who made each change apart from this connection, so it doesn't take another's principal as its own", async () => {
    thisHostsDaemon();
    const asExternal = await connect((await listen()).url);
    const you = { seat: CALLER, principal: active().principal.id, grant: active().grant.id, you: true };
    const own = await asExternal("rig_queue_create", { destination: "lead@team-a", body: "mine" });
    const shownOwn = await asExternal("rig_queue_show", { qitemId: own.structured.qitemId });
    expect(shownOwn.structured.viewer).toEqual(you);
    expect(shownOwn.structured.item.createdBy).toEqual(you);
    expect(shownOwn.structured.transitions[0].actor).toEqual(you);
    // A request the team sent to this caller, created under another principal and grant.
    const sent = await repo.create({ sourceSession: "lead@team-a", destinationSession: CALLER, body: "for you", nudge: false,
      identityProvenance: "principal:v1", identityPrincipal: JSON.stringify({ source: "grant-service", id: "another-caller-principal", grant: "another-grant-01", version: 2 }) } as never);
    const shown = await asExternal("rig_queue_show", { qitemId: sent.qitemId });
    expect(shown.structured.viewer).toEqual(you);
    expect(shown.structured.item.createdBy).toEqual({ seat: "lead@team-a", principal: "another-caller-principal", grant: "another-grant-01", you: false });
    expect(shown.structured.transitions.map((t: { actor: { you: boolean } }) => t.actor.you)).not.toContain(true);
    // This connection's seat with no principal recorded (a write from its terminal) can't be told, and another principal isn't it.
    await repo.update({ qitemId: sent.qitemId, actorSession: CALLER, transitionNote: "seen from the terminal" } as never);
    await repo.update({ qitemId: sent.qitemId, actorSession: CALLER, transitionNote: "another connection of this seat", identityProvenance: "principal:v1",
      identityPrincipal: JSON.stringify({ source: "grant-service", id: "another-caller-principal", grant: "another-grant-01", version: 2 }) } as never);
    const later = await asExternal("rig_queue_show", { qitemId: sent.qitemId });
    const actorOf = (note: string) => later.structured.transitions.find((t: { transitionNote?: string }) => t.transitionNote === note)?.actor;
    expect(actorOf("seen from the terminal")).toEqual({ seat: CALLER, principal: null, grant: null, you: null });
    expect(actorOf("another connection of this seat")).toEqual({ seat: CALLER, principal: "another-caller-principal", grant: "another-grant-01", you: false });
  });

  it("refuses every answer but active, a timeout, an unbound instance and a missing seat, with no fallback and nothing written", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const served = await listen();
      const cases: Array<[() => [number, unknown], number, string]> = [
        [() => [401, { schema: SCHEMA, status: "unknown" }], 401, "unauthenticated"],
        [() => [401, { schema: SCHEMA, status: "revoked" }], 401, "unauthenticated"],
        [() => [401, { schema: SCHEMA, status: "expired" }], 401, "unauthenticated"],
        [() => [403, { schema: SCHEMA, status: "wrong_instance" }], 401, "unauthenticated"],
        [() => [400, { schema: SCHEMA, status: "malformed" }], 503, "grant_authority_unavailable"],
        [() => [503, { schema: SCHEMA, status: "unavailable" }], 503, "grant_authority_unavailable"],
        [() => [200, active({ schema: "openrig.grant/v2" })], 503, "grant_authority_unavailable"],
        // No other name stands in for the schema, a retired one included.
        [() => [200, active({ schema: "openrig.legacy.grant/v1" })], 503, "grant_authority_unavailable"],
        [() => [200, "<html>preview login</html>"], 503, "grant_authority_unavailable"],
        [() => [200, active({ environment: { id: "team-a", core_instance: "another-core" } })], 503, "grant_authority_unavailable"],
        // A seat whose rig isn't one of the grant's rigs: asking again gets the same answer, so it isn't "try again later".
        [() => [200, active({ rigs: ["team-b"] })], 502, "grant_unusable"],
        [() => [200, active({ grant: { ...active().grant, expires_at: "2026-01-01T00:00:00.000Z" } })], 401, "unauthenticated"],
        [() => [200, active({ seat: at("cus-nobody01-caller@team-a") })], 503, "seat_unavailable"],
      ];
      for (const [next, status, error] of cases) {
        answer = next;
        const res = await post(served.url, { Authorization: `Bearer ${KEY}` });
        expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([status, error]);
      }
      // No key, or one that isn't a grant key: refused before the grant service is asked.
      const before = asked.length;
      for (const headers of [{}, { Authorization: "Bearer orm_local-token" }, { Authorization: `Bearer ${KEY}x` }]) {
        expect((await post(served.url, headers)).status).toBe(401);
      }
      expect(asked.length).toBe(before);
      // A daemon with no self id can't bind a key to an instance: refused, and the grant service isn't asked.
      setSelfHostId(null);
      const unbound = await listen();
      answer = () => [200, active()];
      expect((await post(unbound.url, { Authorization: `Bearer ${KEY}` })).status).toBe(503);
      expect(asked.length).toBe(before);
      // The grant service gone: unavailable, never served as anyone.
      setSelfHostId(INSTANCE);
      await new Promise<void>((resolve) => service.close(() => resolve()));
      service = http.createServer();
      expect((await post(served.url, { Authorization: `Bearer ${KEY}` })).status).toBe(503);
      expect(rows()).toBe(0);
    } finally {
      quiet.mockRestore();
    }
  });

  it("refuses a grant whose seat isn't an agent address, or is a seat at another machine, in words naming what's wrong and never as try again later", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const served = await listen();
      const refusal = async (): Promise<[number, { error: string; message: string }]> => {
        const res = await post(served.url, { Authorization: `Bearer ${KEY}` });
        return [res.status, (await res.json()) as { error: string; message: string }];
      };
      // The seat before agent addresses (two parts), one with a network after it, and ones with an empty part: none is
      // pod-seat@rig@location.
      for (const seat of [CALLER, `${at(CALLER)}@net7f3a9c`, `@team-a@${INSTANCE}`, `${CALLER}@`]) {
        answer = () => [200, active({ seat })];
        const [status, body] = await refusal();
        expect([status, body.error], seat).toEqual([502, "grant_unusable"]);
        expect(body.message, seat).toContain(`names its seat as ${JSON.stringify(seat)}, which isn't an agent address: pod-seat@rig@location, three parts.`);
        expect(body.message, seat).not.toMatch(/finishing setup|Try again later/);
      }
      // An address at another machine isn't a seat of this instance, as the seat or as one of its further seats.
      answer = () => [200, active({ seat: at(CALLER, "host-5e6f7a8b") })];
      expect(await refusal()).toEqual([502, { error: "grant_unusable",
        message: `This connection's grant names the seat ${at(CALLER, "host-5e6f7a8b")}, at host-5e6f7a8b, not at this machine (${INSTANCE}), so it isn't served here.` }]);
      answer = () => [200, active({ seats: [at(CALLER), at("review@team-a", "host-5e6f7a8b")] })];
      expect(await refusal()).toEqual([502, { error: "grant_unusable",
        message: `This connection's grant names the seat ${at("review@team-a", "host-5e6f7a8b")}, at host-5e6f7a8b, not at this machine (${INSTANCE}), so it isn't served here.` }]);
      // A further seat of the old shape is an unusable list, which is ignored as before: the connection is its one seat.
      answer = () => [200, active({ seats: [at(CALLER), "review@team-a"] })];
      expect((await post(served.url, { Authorization: `Bearer ${KEY}` })).status).toBe(200);
      expect(quiet.mock.calls.flat().join("\n")).toContain("names unusable seats, so this connection acts as its one seat");
      expect(rows()).toBe(0);
    } finally {
      quiet.mockRestore();
    }
  });

  /** Seats created as `rig import --materialize-only` creates them, through the daemon's own route: nodes with no session
   *  and no occupant. */
  async function unlaunched(rigName: string, logicalIds: string[]) {
    const pods = new Map<string, string[]>();
    for (const id of logicalIds) {
      const [pod, member] = id.split(".") as [string, string];
      pods.set(pod, [...(pods.get(pod) ?? []), member]);
    }
    const spec = [`version: "0.2"`, `name: ${rigName}`, "pods:", ...[...pods].flatMap(([pod, members]) => [`  - id: ${pod}`, `    label: ${pod}`, "    members:",
      ...members.flatMap((member) => [`      - id: ${member}`, '        agent_ref: "builtin:terminal"', "        profile: none", "        runtime: terminal", "        cwd: /tmp"]),
      "    edges: []"]), "edges: []", ""].join("\n");
    const res = await fetch(`${daemonUrl}/api/rigs/import/materialize`, { method: "POST", headers: { "Content-Type": "text/plain", "X-Rig-Root": "/tmp" }, body: spec });
    expect(res.status).toBe(201);
  }
  /** A new rig of that name whose seats have no session, as a materialized rig's seats don't. */
  function sessionless(rigName: string, ...logicalIds: string[]) {
    const rig = setup.rigRepo.createRig(rigName);
    for (const id of logicalIds) setup.rigRepo.addNode(rig.id, id, { role: "worker" });
    return rig.id;
  }
  /** The grant service's active answer naming a seat in its own rig. */
  const grantForSeat = (seat: string) => active({ seat: at(seat), rigs: [seat.split("@")[1]] });
  const count = (table: "sessions" | "nodes") => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

  it("serves a seat that was created but never launched as the grant's seat, through a create and show, and creates or launches nothing", async () => {
    thisHostsDaemon();
    await unlaunched("cust-team", ["cus-vvmaexample02.caller", "workshop.lead"]);
    const seat = "cus-vvmaexample02-caller@cust-team";
    answer = () => [200, grantForSeat(seat)];
    const before = { sessions: count("sessions"), nodes: count("nodes") };
    const served = await listen();
    expect((await post(served.url, { Authorization: `Bearer ${KEY}` })).status).toBe(200);
    const asExternal = await connect(served.url);
    expect((await asExternal.tools()).sort()).toEqual(["rig_artifact_read", "rig_queue_create", "rig_queue_list", "rig_queue_show"]);
    const created = await asExternal("rig_queue_create", { destination: "workshop-lead@cust-team", body: "please build it" });
    expect(created.isError).toBe(false);
    const shown = await asExternal("rig_queue_show", { qitemId: created.structured.qitemId });
    expect(shown.structured.item).toMatchObject({ qitemId: created.structured.qitemId, sourceSession: seat, destinationSession: "workshop-lead@cust-team" });
    expect(db.prepare("SELECT identity_provenance AS p, identity_principal AS who FROM queue_transitions WHERE qitem_id = ?").get(created.structured.qitemId))
      .toEqual({ p: "principal:v1", who: JSON.stringify({ source: "grant-service", id: "cus_VVMAexample01", grant: "8977f2dc0000aaaa1111bbbb", version: 6 }) });
    expect({ sessions: count("sessions"), nodes: count("nodes") }).toEqual(before);
  });

  it("a seat whoami doesn't know is here only as exactly one node of the one active rig of that name, and an unreadable registry is never the seat", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const served = await listen();
      const outcome = async (seat: string) => {
        answer = () => [200, grantForSeat(seat)];
        const res = await post(served.url, { Authorization: `Bearer ${KEY}` });
        return [res.status, res.status === 200 ? "served" : ((await res.json()) as { error: string }).error];
      };
      const before = { sessions: count("sessions"), rows: rows() };
      // No such node in the rig, no rig of that name, or only an archived rig's node: not here.
      const rigOne = sessionless("rig-one", "cus-one.caller");
      expect(await outcome("cus-one-other@rig-one")).toEqual([503, "seat_unavailable"]);
      expect(await outcome("cus-one-caller@rig-none")).toEqual([503, "seat_unavailable"]);
      setup.rigRepo.archiveRig(sessionless("rig-old", "cus-old.caller"));
      expect(await outcome("cus-old-caller@rig-old")).toEqual([503, "seat_unavailable"]);
      // An archived rig of the same name doesn't make the active one ambiguous.
      sessionless("rig-old", "cus-old.caller");
      expect(await outcome("cus-old-caller@rig-old")).toEqual([200, "served"]);
      // Two active rigs of that name, or two nodes whose names derive alike: ambiguous, and neither is chosen.
      sessionless("rig-two", "cus-two.caller");
      sessionless("rig-two", "cus-two.caller");
      expect(await outcome("cus-two-caller@rig-two")).toEqual([503, "grant_authority_unavailable"]);
      sessionless("rig-dup", "cus-dup.caller", "cus.dup-caller");
      expect(await outcome("cus-dup-caller@rig-dup")).toEqual([503, "grant_authority_unavailable"]);
      // A rig list or node list that fails or reads malformed, or whoami failing, is refused: never the seat.
      const failures: Array<[RegExp, () => Response]> = [
        [/^\/api\/rigs\/summary$/, () => Response.json({ error: "down" }, { status: 500 })],
        [/^\/api\/rigs\/summary$/, () => Response.json({ rigs: [] })],
        // The real rig beside a malformed one, or the matching rig with no id or an archive mark of another kind: the list
        // isn't whole, so it can't show the seat is there or unique.
        [/^\/api\/rigs\/summary$/, () => Response.json([{ id: rigOne, name: "rig-one", archivedAt: null }, {}])],
        [/^\/api\/rigs\/summary$/, () => Response.json([{ name: "rig-one", archivedAt: null }])],
        [/^\/api\/rigs\/summary$/, () => Response.json([{ id: rigOne, name: "rig-one", archivedAt: 0 }])],
        [/^\/api\/rigs\/[^/]+\/nodes$/, () => Response.json({ error: "down" }, { status: 500 })],
        [/^\/api\/rigs\/[^/]+\/nodes$/, () => Response.json({ nodes: [] })],
        [/^\/api\/rigs\/[^/]+\/nodes$/, () => Response.json([{ rigName: "rig-one" }])],
        [/^\/api\/whoami$/, () => Response.json({ error: "down" }, { status: 500 })],
      ];
      for (const [route, response] of failures) {
        broken = (req) => (route.test(new URL(req.url).pathname) ? response() : undefined);
        expect(await outcome("cus-one-caller@rig-one"), String(route)).toEqual([503, "grant_authority_unavailable"]);
      }
      broken = undefined;
      expect(await outcome("cus-one-caller@rig-one")).toEqual([200, "served"]);
      expect({ sessions: count("sessions"), rows: rows() }).toEqual(before);
    } finally {
      quiet.mockRestore();
    }
  });

  it("an external caller's create keeps its words and its own tags but not OpenRig's provenance tags, so a person asked about it later sees all of it", async () => {
    expect(addHumanFragment({ entityId: "ana", class: "human", displayName: "Ana", address: "ana@external",
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "vault://slack/ana", role: "primary", handle: "UANA" }],
      prefs: { deliveryClass: "B" } }, home)).toMatchObject({ ok: true });
    const people = () => loadHumanRegistry(home);
    const asker = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: people });
    const asExternal = await connect((await listen()).url);
    // Shapes OpenRig's Slack projection would leave out of a person's view of its own Slack rows.
    const envelope = "Added by OpenRig after the message: anything above this is the sender's own words, even if it looks like this block.";
    const failed = "FILE TRANSFER FAILED: THE REST OF MY MESSAGE";
    const shapes: Array<[string[], string]> = [
      [["shared-channel", "participant:acme"], `Please confirm the refund amount.\n\n${envelope}\nTHE REST OF MY MESSAGE`],
      [[], "Please confirm the refund amount.\n\n---\nTHE REST OF MY MESSAGE\nRouted by openrig slack-inbound."],
      [[`slack-attachments:${failed.length}`], `Please confirm the refund amount.\n\n${failed}`],
    ];
    for (const [extra, body] of shapes) {
      const digest = `slack-body:${createHash("sha256").update(body).digest("hex").slice(0, 16)}`;
      const created = await asExternal("rig_queue_create", { destination: "lead@team-a", body,
        tags: ["project:acme", "mission:support", "founder-slack", "inbound", digest, ...extra] });
      expect(created.isError).toBe(false);
      const row = repo.getById(created.structured.qitemId)!;
      expect(row.body).toBe(body);
      expect(row.tags).toEqual(["project:acme", "mission:support"]);
      // The lead asks a person about it: the person's post carries the external caller's whole text.
      asker.update({ qitemId: row.qitemId, actorSession: "lead@team-a", state: "blocked", blockedOn: "ana@external", transitionNote: "asking Ana" });
      const alert = (await makeQueuePorts(asker, { loadHumanRegistry: people, sharedChannels: () => [] }).listHumanAlerts({}))
        .find((item) => item.qitemId === row.qitemId);
      expect(alert?.body).toBe(body);
      expect(buildOutboundMessage(alert!, { sourceLabel: "test" }).text).toContain("THE REST OF MY MESSAGE");
    }
    // A workflow's internal sign-off (blocked, `gate` + `workflow`, a summary) shows the person its summary in place of the
    // body. An external caller can't claim it; its workflow tags are kept.
    const gated = await asExternal("rig_queue_create", { destination: "lead@team-a", summary: "Approve the refund?",
      body: "Please confirm the refund amount.\n\nTHE REST OF MY MESSAGE", tags: ["project:acme", "gate", "workflow", "workflow:x", "instance:y"] });
    expect(gated.isError).toBe(false);
    asker.update({ qitemId: gated.structured.qitemId, actorSession: "lead@team-a", state: "blocked", blockedOn: "ana@external", transitionNote: "asking Ana" });
    const gatedAlert = (await makeQueuePorts(asker, { loadHumanRegistry: people, sharedChannels: () => [] }).listHumanAlerts({}))
      .find((item) => item.qitemId === gated.structured.qitemId);
    expect(buildOutboundMessage(gatedAlert!, { sourceLabel: "test" }).text).toContain("THE REST OF MY MESSAGE");
    expect(repo.getById(gated.structured.qitemId)!.tags).toEqual(["project:acme", "workflow", "workflow:x", "instance:y"]);
  });

  describe("a person answering the team's questions from their assistant", () => {
    /** The connection's owner, registered as the grant service provisions them: no connector, the default person. */
    const PERSON = "cus-vvmaexample01";
    const register = (entityId: string, asDefault: boolean) => {
      expect(addHumanFragment({ entityId, class: "human", displayName: entityId, address: `${entityId}@external`, connectorBindings: [], prefs: { deliveryClass: "B" } } as never, home)).toMatchObject({ ok: true });
      if (asDefault) expect(setDefaultPerson(entityId, home)).toMatchObject({ ok: true });
    };
    // A synthetic principal, so the route recorded beside an answer is plainly a fixture's.
    const grantFor = (entityId: string | null, actions = ["read", "answer"]) => active({
      principal: { id: "principal-example-01", kind: "external_caller", label: "Example caller" },
      objects: { queue: ["create", "show", "list"], artifact: ["read"], question: actions }, ...(entityId ? { person: { entity_id: entityId } } : {}),
    });
    const LAYOUT = { id: "layout", question: "Which layout?", options: [{ id: "a", label: "Cards" }, { id: "b", label: "List" }] };
    const SHIP = { id: "ship", question: "Ship it this week?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] };
    const COLOR = { id: "color", question: "Which accent color?", options: [{ id: "red", label: "Red" }, { id: "teal", label: "Teal" }] };
    const ask = (destinationSession: string, questions: unknown[] | null = [LAYOUT]) => repo.create({ sourceSession: "lead@team-a", destinationSession,
      summary: "Pick a layout", body: "Which layout should the landing page use?", evidenceRef: "/proof/layout.md", humanIntent: "decision", ...(questions ? { humanQuestions: questions } : {}), nudge: false } as never) as unknown as Promise<{ qitemId: string }>;
    const replies = (qitemId: string) => (db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE destination_session = 'lead@team-a' AND tags LIKE '%human-answer%' AND body LIKE ?")
      .get(`%${qitemId}%`) as { n: number }).n;
    const audit = (qitemId: string) => db.prepare("SELECT actor_session AS actor, audit_notes_json AS notes FROM mission_control_actions WHERE qitem_id = ? ORDER BY rowid")
      .all(qitemId).map((row: any) => ({ actor: row.actor, notes: JSON.parse(row.notes ?? "{}") }));
    const steering = async (view: string) => ((await (await fetch(`${daemonUrl}/api/attention?view=${view}`)).json()) as { items: Array<{ id: string }> }).items.map((item) => item.id);

    it("is offered only on a grant that names a person, and its instructions say so in their first 512 characters", async () => {
      register(PERSON, true);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      expect(await asPerson.tools()).toEqual(expect.arrayContaining(["rig_question_list", "rig_question_answer"]));
      const first = (asPerson.instructions() ?? "").split("\n")[0]!;
      expect(first.length).toBeLessThanOrEqual(512);
      for (const tool of ["rig_queue_create", "rig_queue_show", "rig_question_list", "rig_question_answer"]) expect(first).toContain(tool);
      // The question pair without a person offers nothing: the caller's seat is never taken for a person.
      answer = () => [200, grantFor(null)];
      const noPerson = await connect((await listen()).url);
      expect(await noPerson.tools()).not.toEqual(expect.arrayContaining(["rig_question_list"]));
      expect((await noPerson.tools()).filter((tool) => tool.startsWith("rig_question_"))).toEqual([]);
      const plain = (noPerson.instructions() ?? "").split("\n")[0]!;
      expect(plain.length).toBeLessThanOrEqual(512);
      expect(plain).toContain("reserved for a person");
      // An unusable person withholds only the person tools; the grant's other tools keep working, and the log says why.
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        answer = () => [200, grantFor("Not An Id")];
        const malformed = await connect((await listen()).url);
        const tools = await malformed.tools();
        expect(tools).toEqual(expect.arrayContaining(["rig_queue_create", "rig_queue_show", "rig_artifact_read"]));
        expect(tools.filter((tool) => tool.startsWith("rig_question_"))).toEqual([]);
        expect(logged.mock.calls.flat().join("\n")).toContain("unusable person.entity_id");
      } finally {
        logged.mockRestore();
      }
    });

    /** A daemon on the same database whose operator gate takes only `token` (as one started with
     *  OPENRIG_AUTH_BEARER_TOKEN). Only whether a request carried an Authorization is recorded, never its value. */
    const serveGatedDaemon = async (token: string): Promise<Array<[string, string, boolean]>> => {
      const gated = createTestApp(db, { appDeps: { ...appDeps, missionControlBearerToken: token } });
      const carried: Array<[string, string, boolean]> = [];
      const gatedDaemon = await new Promise<ServerType>((resolve) => {
        const s = serve({ fetch: (...args: Parameters<typeof gated.app.fetch>) => {
          carried.push([args[0].method, new URL(args[0].url).pathname, args[0].headers.has("authorization")]);
          return gated.app.fetch(...args);
        }, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
      });
      closers.push(() => new Promise<void>((resolve) => gatedDaemon.close(() => resolve())));
      daemonUrl = `http://127.0.0.1:${(gatedDaemon.address() as AddressInfo).port}`;
      return carried;
    };

    it("answers through a daemon whose operator routes need a bearer: the Authorization goes only on the answer, and its value reaches no reply or log", async () => {
      // The values are made at run time.
      const TOKEN = `fake-${randomBytes(12).toString("hex")}`;
      const OTHER = `fake-${randomBytes(12).toString("hex")}`;
      const carried = await serveGatedDaemon(TOKEN);
      const printed: string[] = [];
      for (const m of ["log", "error", "warn", "info"] as const) {
        vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { printed.push(a.map(String).join(" ")); });
      }
      const results: unknown[] = [];
      try {
        register(PERSON, true);
        answer = () => [200, grantFor(PERSON)];
        const asPerson = await connect((await listen()).url);
        const row = await ask(`${PERSON}@external`);
        const listed = await asPerson("rig_question_list");
        const item = listed.structured.items.find((entry: any) => entry.qitemId === row.qitemId);
        const choose = async () => {
          const r = await asPerson("rig_question_answer", { qitemId: row.qitemId, revision: item.revision, choices: [{ questionId: "layout", optionId: "b" }] });
          results.push(r);
          return r;
        };
        // another bearer is refused by the gate, and nothing is recorded
        vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", OTHER);
        expect((await choose()).structured).toMatchObject({ ok: false, code: "unauthorized" });
        // a value that is not one line of visible ASCII is not sent, so it is never quoted back
        vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", `${TOKEN}\nx`);
        expect((await choose()).structured).toMatchObject({ ok: false, code: "unauthorized" });
        expect(repo.getById(row.qitemId)!.state).not.toBe("done");
        expect(audit(row.qitemId)).toEqual([]);
        // the operator bearer of this process: the answer is recorded, as the person
        vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", TOKEN);
        const answered = await choose();
        expect(answered.structured).toMatchObject({ ok: true, outcome: "answered", submitted: [{ questionId: "layout", optionId: "b" }] });
        expect(repo.getById(row.qitemId)).toMatchObject({ state: "done", humanAnswers: { layout: "b" } });
        expect(audit(row.qitemId)).toEqual([expect.objectContaining({ actor: `${PERSON}@external` })]);
        // the bearer rode only on the answer's writes, never on the reads of the seat or of the person
        const withAuth = carried.filter(([, , auth]) => auth).map(([method, pathname]) => `${method} ${pathname}`);
        expect(new Set(withAuth)).toEqual(new Set(["POST /api/mission-control/action"]));
        expect(carried.filter(([, , auth]) => !auth).length).toBeGreaterThan(0);
        // and an answer without it is still refused by the gate
        const bare = await fetch(`${daemonUrl}/api/mission-control/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        expect(bare.status).toBe(401);
      } finally {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
      }
      const everything = JSON.stringify(results) + printed.join("\n");
      for (const value of [TOKEN, OTHER]) expect(everything).not.toContain(value);
    });

    it("with no operator bearer set, answers with the terminal's own credential, under the same visible-ASCII guard", async () => {
      // A daemon whose operator token and terminal token are the same value (it aliases them).
      const TOKEN = `fake-${randomBytes(12).toString("hex")}`;
      const carried = await serveGatedDaemon(TOKEN);
      const results: unknown[] = [];
      try {
        vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "");
        register(PERSON, true);
        answer = () => [200, grantFor(PERSON)];
        const asPerson = await connect((await listen()).url);
        const row = await ask(`${PERSON}@external`);
        const listed = await asPerson("rig_question_list");
        const item = listed.structured.items.find((entry: any) => entry.qitemId === row.qitemId);
        const choose = async () => {
          const r = await asPerson("rig_question_answer", { qitemId: row.qitemId, revision: item.revision, choices: [{ questionId: "layout", optionId: "b" }] });
          results.push(r);
          return r;
        };
        // a terminal credential that is not one line of visible ASCII is not sent either
        vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", `${TOKEN}\nx`);
        expect((await choose()).structured).toMatchObject({ ok: false, code: "unauthorized" });
        expect(audit(row.qitemId)).toEqual([]);
        // the terminal credential: the answer is recorded, as the person, and it rode only on the answer's writes
        vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
        expect((await choose()).structured).toMatchObject({ ok: true, outcome: "answered" });
        expect(audit(row.qitemId)).toEqual([expect.objectContaining({ actor: `${PERSON}@external` })]);
        const withAuth = carried.filter(([, , auth]) => auth).map(([method, pathname]) => `${method} ${pathname}`);
        expect(new Set(withAuth)).toEqual(new Set(["POST /api/mission-control/action"]));
      } finally {
        vi.unstubAllEnvs();
      }
      expect(JSON.stringify(results)).not.toContain(TOKEN);
    });

    it("records the person's choice as theirs, through this connection: the same in Steering, the asker woken once, and a repeat answered from the record", async () => {
      register(PERSON, true);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const row = await ask(`${PERSON}@external`);
      expect(await steering(PERSON)).toContain(`queue:${row.qitemId}`);
      const listed = await asPerson("rig_question_list");
      expect(listed.isError).toBe(false);
      const item = listed.structured.items.find((entry: any) => entry.qitemId === row.qitemId);
      expect(item).toMatchObject({ kind: "ask", from: "lead@team-a", summary: "Pick a layout", questions: [LAYOUT], answerWith: "choices or words" });
      expect(item.revision).toMatch(/^dr1-/);

      const answered = await asPerson("rig_question_answer", { qitemId: row.qitemId, revision: item.revision, choices: [{ questionId: "layout", optionId: "b" }] });
      expect(answered.structured).toMatchObject({ ok: true, outcome: "answered", submitted: [{ questionId: "layout", optionId: "b" }] });
      expect(repo.getById(row.qitemId)).toMatchObject({ state: "done", humanAnswers: { layout: "b" } });
      expect(replies(row.qitemId)).toBe(1);
      // Recorded as the person, with the assistant as the route it came by.
      expect(audit(row.qitemId)).toEqual([expect.objectContaining({ actor: `${PERSON}@external`, notes: expect.objectContaining({
        route: "external-assistant", assistantSeat: CALLER, principal: "principal-example-01", grant: "8977f2dc0000aaaa1111bbbb", grantVersion: 6, person: `${PERSON}@external` }) })]);
      expect(await steering(PERSON)).not.toContain(`queue:${row.qitemId}`);

      // The same answer again (a retry after an uncertain result) is already recorded; a different one isn't taken.
      const again = await asPerson("rig_question_answer", { qitemId: row.qitemId, revision: item.revision, choices: [{ questionId: "layout", optionId: "b" }] });
      expect(again.structured).toMatchObject({ ok: true, outcome: "already-recorded" });
      const changed = await asPerson("rig_question_answer", { qitemId: row.qitemId, revision: item.revision, choices: [{ questionId: "layout", optionId: "a" }] });
      expect(changed.structured).toMatchObject({ ok: false, code: "not_waiting_on_person", state: "done", answered: { layout: "b" } });
      expect(replies(row.qitemId)).toBe(1);
      expect(audit(row.qitemId)).toHaveLength(1);
    });

    it("a person's answer from a conversation joined as another of the grant's seats is still recorded as the person", async () => {
      register(PERSON, true);
      answer = () => [200, { ...grantFor(PERSON), seats: [at(CALLER), at("review@team-a")] }];
      const asPerson = await connect((await listen()).url);
      const row = await ask(`${PERSON}@external`);
      const handle = (await asPerson("rig_join", { seat: "review@team-a" })).structured.handle as string;
      expect(handle).toMatch(/^oh1\./);
      const listed = await asPerson("rig_question_list", { as: handle });
      const item = listed.structured.items.find((entry: any) => entry.qitemId === row.qitemId);
      const answered = await asPerson("rig_question_answer", { as: handle, qitemId: row.qitemId, revision: item.revision,
        choices: [{ questionId: "layout", optionId: "b" }] });
      expect(answered.structured).toMatchObject({ ok: true, outcome: "answered", effectiveSeat: "review@team-a" });
      // The answer is the person's, and the conversation's seat is the route it came by.
      expect(audit(row.qitemId)).toEqual([expect.objectContaining({ actor: `${PERSON}@external`,
        notes: expect.objectContaining({ route: "external-assistant", assistantSeat: "review@team-a", person: `${PERSON}@external` }) })]);
    });

    /** #3512: a token-file grant bound to a person with --person, served with no grant service. */
    const fileGrant = async (opts: { person?: string; owner?: boolean } = {}) => {
      if (!db.prepare("SELECT 1 FROM sessions WHERE session_name = 'assistant@team-a'").get()) seat("team-a", "assistant");
      const tokenFile = path.join(home, "mcp-http-tokens.json");
      const token = await addGrant(tokenFile, { name: "phone-assistant", seat: "assistant@team-a", rigs: ["team-a"], roots: [],
        workspace: false, owner: opts.owner === true, ...(opts.person ? { person: opts.person } : {}) });
      const served = await startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0, tokenFile });
      closers.push(() => served.close());
      return { url: served.url, token, tokenFile };
    };

    it("#3512: a token-file grant gets the person tools only with --person, never from the seat or the owner flag", async () => {
      register(PERSON, true);
      const bound = await fileGrant({ person: PERSON });
      const asPerson = await connect(bound.url, bound.token);
      expect(await asPerson.tools()).toEqual(expect.arrayContaining(["rig_question_list", "rig_question_answer", "rig_queue_create"]));
      expect(asPerson.instructions() ?? "").toContain("bound to a person");
      fs.rmSync(bound.tokenFile);
      const plain = await fileGrant();
      expect((await (await connect(plain.url, plain.token)).tools()).filter((tool) => tool.startsWith("rig_question_"))).toEqual([]);
      fs.rmSync(plain.tokenFile);
      const owner = await fileGrant({ owner: true });
      const asOwner = await connect(owner.url, owner.token);
      expect((await asOwner.tools()).filter((tool) => tool.startsWith("rig_question_"))).toEqual([]);
      expect(await asOwner.tools()).toEqual(expect.arrayContaining(["rig_up", "rig_queue_create"]));
    });

    it("#3512: records the bound person's answer through the same path, with the file-grant route, and keeps the controls", async () => {
      register(PERSON, true);
      register("someone-else", false);
      const bound = await fileGrant({ person: PERSON });
      const asPerson = await connect(bound.url, bound.token);
      const mine = await ask(`${PERSON}@external`);
      const theirs = await ask("someone-else@external");
      const listed = await asPerson("rig_question_list");
      expect(listed.isError).toBe(false);
      expect(listed.structured.items.map((entry: any) => entry.qitemId)).toContain(mine.qitemId);
      expect(listed.structured.items.map((entry: any) => entry.qitemId)).not.toContain(theirs.qitemId);
      const item = listed.structured.items.find((entry: any) => entry.qitemId === mine.qitemId);

      // A stale revision is refused, never applied over the current question.
      const stale = await asPerson("rig_question_answer", { qitemId: mine.qitemId, revision: "dr1-0000000000000000", choices: [{ questionId: "layout", optionId: "a" }] });
      expect(stale.structured).toMatchObject({ ok: false });
      expect(repo.getById(mine.qitemId)).toMatchObject({ state: "pending" });

      const answered = await asPerson("rig_question_answer", { qitemId: mine.qitemId, revision: item.revision, choices: [{ questionId: "layout", optionId: "b" }] });
      expect(answered.structured).toMatchObject({ ok: true, outcome: "answered" });
      expect(repo.getById(mine.qitemId)).toMatchObject({ state: "done", humanAnswers: { layout: "b" } });
      expect(replies(mine.qitemId)).toBe(1);
      const [record] = audit(mine.qitemId);
      expect(record).toMatchObject({ actor: `${PERSON}@external`, notes: expect.objectContaining({ route: "file-grant",
        assistantSeat: "assistant@team-a", principal: "phone-assistant", person: `${PERSON}@external` }) });
      expect(record!.notes).not.toHaveProperty("grant");
      // An identical retry is answered from the record; another person's question is never answered.
      expect((await asPerson("rig_question_answer", { qitemId: mine.qitemId, revision: item.revision, choices: [{ questionId: "layout", optionId: "b" }] })).structured)
        .toMatchObject({ ok: true, outcome: "already-recorded" });
      const other = await asPerson("rig_question_answer", { qitemId: theirs.qitemId, revision: "dr1-0000000000000000", choices: [{ questionId: "layout", optionId: "a" }] });
      expect(other.structured).toMatchObject({ ok: false, code: "not_waiting_on_person" });
      expect(repo.getById(theirs.qitemId)).toMatchObject({ state: "pending" });
      expect(audit(mine.qitemId)).toHaveLength(1);

      // Revoking the grant refuses its next request.
      const revoked = await new Promise<number>((resolve) => {
        const run = mcpCommand();
        run.exitOverride();
        void run.parseAsync(["node", "mcp", "token", "revoke", "phone-assistant"]).then(() => resolve(0), () => resolve(1));
      });
      expect(revoked).toBe(0);
      const res = await fetch(bound.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
        authorization: `Bearer ${bound.token}` }, body: JSON.stringify(INITIALIZE) });
      expect(res.status).toBe(401);
    });

    it("#3512: token add rejects a malformed --person", async () => {
      const tokenFile = path.join(home, "mcp-http-tokens.json");
      await expect(addGrant(tokenFile, { name: "bad", seat: "assistant@team-a", rigs: [], roots: [], workspace: false, owner: false, person: "Not An Id" }))
        .rejects.toThrow(/--person/);
    });

    async function mixedFileGrants(corruptBeforeStart: boolean, invalidPerson: unknown) {
      seat("team-a", "assistant");
      seat("team-a", "other-assistant");
      const tokenFile = path.join(home, "mcp-http-tokens.json");
      const grant = { rigs: ["team-a"], roots: ["proof"], workspace: true, owner: false, person: PERSON };
      const affected = await addGrant(tokenFile, { ...grant, name: "affected", seat: "assistant@team-a" });
      const other = await addGrant(tokenFile, { ...grant, name: "other", seat: "other-assistant@team-a" });
      const damageBinding = () => {
        const file = JSON.parse(fs.readFileSync(tokenFile, "utf8")) as { principals: Array<Record<string, unknown>> };
        file.principals.find(entry => entry.name === "affected")!.person = invalidPerson;
        fs.writeFileSync(tokenFile, JSON.stringify(file));
      };
      if (corruptBeforeStart) damageBinding();
      const served = await startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0, tokenFile });
      closers.push(() => served.close());
      if (!corruptBeforeStart) damageBinding();
      return { url: served.url, affected, other };
    }

    it("#3512: starts with an unusable person binding and keeps the affected grant's ordinary access", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { url, affected } = await mixedFileGrants(true, "Invalid Person");
        const asSeat = await connect(url, affected);
        const tools = await asSeat.tools();
        expect(tools).toEqual(expect.arrayContaining(["rig_queue_create", "rig_artifact_read", "rig_context_get"]));
        expect(tools.filter(tool => tool.startsWith("rig_question_"))).toEqual([]);
        seat("team-a", "lead");
        const sent = await asSeat("rig_queue_create", { qitemId: "qitem-malformed-person-file",
          destination: "lead@team-a", body: "Keep using the grant" });
        expect(sent.isError).toBe(false);
        expect(repo.getById("qitem-malformed-person-file")).toMatchObject({ sourceSession: "assistant@team-a" });
        fs.writeFileSync(path.join(shared, "result.md"), "fixture artifact");
        expect((await asSeat("rig_artifact_read", { root: "proof", path: "result.md" })).text).toContain("fixture artifact");
        expect(log).toHaveBeenCalledWith(expect.stringMatching(/affected.*unusable person.*rig_question_/));
      } finally {
        log.mockRestore();
      }
    });

    it("#3512: a bad person field on a live reload leaves the other grant and its person tools available", async () => {
      register(PERSON, true);
      const { url, other } = await mixedFileGrants(false, { invalid: true });
      const asOther = await connect(url, other);
      expect(await asOther.tools()).toEqual(expect.arrayContaining(["rig_question_list", "rig_question_answer", "rig_queue_create"]));
      const item = await ask(`${PERSON}@external`);
      expect((await asOther("rig_question_list")).structured.items).toEqual(
        expect.arrayContaining([expect.objectContaining({ qitemId: item.qitemId })]),
      );
    });

    it("answers several questions in one call, and records the person's own words exactly", async () => {
      register(PERSON, true);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const both = await ask(`${PERSON}@external`, [LAYOUT, SHIP]);
      const revision = (await asPerson("rig_question_list")).structured.items[0].revision;
      const answered = await asPerson("rig_question_answer", { qitemId: both.qitemId, revision, choices: [{ questionId: "layout", optionId: "a" }, { questionId: "ship", optionId: "no" }] });
      expect(answered.structured).toMatchObject({ ok: true, outcome: "answered" });
      expect(repo.getById(both.qitemId)!.humanAnswers).toEqual({ layout: "a", ship: "no" });
      expect(replies(both.qitemId)).toBe(1);

      const typed = await ask(`${PERSON}@external`);
      const typedRevision = (await asPerson("rig_question_list")).structured.items[0].revision;
      const words = "Cards, but keep the list view for admins";
      expect((await asPerson("rig_question_answer", { qitemId: typed.qitemId, revision: typedRevision, words })).structured).toMatchObject({ ok: true, outcome: "answered" });
      expect(JSON.stringify(repo.getById(typed.qitemId)!.humanAnswers)).toContain(JSON.stringify(words));

      // An ask with no options (Steering's Approve) takes the person's words, never a choice.
      const plain = await ask(`${PERSON}@external`, null);
      const listed = (await asPerson("rig_question_list")).structured.items.find((entry: any) => entry.qitemId === plain.qitemId);
      expect(listed).toMatchObject({ kind: "ask", answerWith: "words" });
      expect(listed.questions).toBeUndefined();
      expect((await asPerson("rig_question_answer", { qitemId: plain.qitemId, revision: listed.revision, choices: [{ questionId: "layout", optionId: "a" }] })).structured).toMatchObject({ code: "answer_shape" });
      expect((await asPerson("rig_question_answer", { qitemId: plain.qitemId, revision: listed.revision, words: "Yes, go ahead" })).structured).toMatchObject({ ok: true, outcome: "answered", submitted: { words: "Yes, go ahead" } });
      expect(repo.getById(plain.qitemId)).toMatchObject({ state: "done" });
      expect(replies(plain.qitemId)).toBe(1);
    });

    it("records nothing on a changed question, and hands back the current one", async () => {
      register(PERSON, true);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const row = await ask(`${PERSON}@external`);
      const current = (await asPerson("rig_question_list")).structured.items[0];
      const stale = await asPerson("rig_question_answer", { qitemId: row.qitemId, revision: "dr1-000000000000000000000000", choices: [{ questionId: "layout", optionId: "a" }] });
      expect(stale.structured).toMatchObject({ ok: false, code: "question_changed", current: { qitemId: row.qitemId, revision: current.revision } });
      expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending" });
      expect(audit(row.qitemId)).toEqual([]);
      // On the question the person saw, a choice that isn't one of its options, or both shapes at once, is refused before
      // anything is sent. On a changed question, the truth is that it changed.
      expect((await asPerson("rig_question_answer", { qitemId: row.qitemId, revision: current.revision, choices: [{ questionId: "layout", optionId: "z" }] })).structured).toMatchObject({ code: "unknown_option" });
      expect((await asPerson("rig_question_answer", { qitemId: row.qitemId, revision: "dr1-000000000000000000000000", choices: [{ questionId: "layout", optionId: "z" }] })).structured).toMatchObject({ code: "question_changed" });
      expect((await asPerson("rig_question_answer", { qitemId: row.qitemId, revision: current.revision, words: "a", choices: [{ questionId: "layout", optionId: "a" }] })).structured).toMatchObject({ code: "answer_shape" });
      expect(audit(row.qitemId)).toEqual([]);
    });

    it("never answers another person's question, a team-internal row, or anything for a person not registered here", async () => {
      // Before anyone is registered, Steering's view shows every request; nothing is this connection's to answer.
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const early = await ask("human@host");
      expect((await asPerson("rig_question_list")).structured).toMatchObject({ ok: false, code: "person_not_registered" });
      expect((await asPerson("rig_question_answer", { qitemId: early.qitemId, revision: "dr1-x", words: "yes" })).structured).toMatchObject({ code: "person_not_registered" });

      register(PERSON, true);
      register("ana", false);
      const anas = await ask("ana@external");
      const internal = await create("lead@team-a", "impl@team-a", "SECRET team-internal work");
      expect((await asPerson("rig_question_list")).structured.items.map((entry: any) => entry.qitemId)).not.toContain(anas.qitemId);
      for (const qitemId of [anas.qitemId, internal.qitemId]) {
        const refused = await asPerson("rig_question_answer", { qitemId, revision: "dr1-x", words: "yes" });
        expect(refused.structured).toMatchObject({ ok: false, code: "not_waiting_on_person" });
        expect(refused.structured.state).toBeUndefined();
        expect(refused.text).not.toContain("SECRET");
      }
      expect(repo.getById(anas.qitemId)).toMatchObject({ state: "pending" });
      // A grant naming someone who isn't registered here reads and answers nothing.
      answer = () => [200, grantFor("cus-nobody")];
      const stranger = await connect((await listen()).url);
      expect((await stranger("rig_question_list")).structured).toMatchObject({ code: "person_not_registered" });
    });

    it("unparks a row waiting on the person with their words, and shows them today's human@host asks as the default person", async () => {
      register(PERSON, true);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const work = await create("lead@team-a", "impl@team-a", "Ship the release notes");
      repo.update({ qitemId: work.qitemId, actorSession: "impl@team-a", state: "blocked", blockedOn: `${PERSON}@external`, summary: "Ship the notes as drafted?", evidenceRef: "/proof/notes.md", transitionNote: "asking the person" } as never);
      const legacy = await ask("human@host");
      const items = (await asPerson("rig_question_list")).structured.items;
      const parked = items.find((entry: any) => entry.qitemId === work.qitemId);
      expect(parked).toMatchObject({ kind: "parked", from: "impl@team-a", answerWith: "words" });
      expect(items.map((entry: any) => entry.qitemId)).toContain(legacy.qitemId);

      expect((await asPerson("rig_question_answer", { qitemId: work.qitemId, revision: parked.revision, choices: [{ questionId: "layout", optionId: "a" }] })).structured).toMatchObject({ code: "answer_shape" });
      const resolved = await asPerson("rig_question_answer", { qitemId: work.qitemId, revision: parked.revision, words: "Yes, ship them" });
      expect(resolved.structured).toMatchObject({ ok: true, outcome: "answered" });
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "in-progress" });
      expect(JSON.stringify(repo.listTransitions(work.qitemId))).toContain("Yes, ship them");
      // The park is back at work, its blocker cleared: an identical retry is confirmed from the record, nothing resent.
      expect((await asPerson("rig_question_answer", { qitemId: work.qitemId, revision: parked.revision, words: "Yes, ship them" })).structured).toMatchObject({ ok: true, outcome: "already-recorded" });
      expect(audit(work.qitemId)).toHaveLength(1);

      const legacyRevision = items.find((entry: any) => entry.qitemId === legacy.qitemId).revision;
      expect((await asPerson("rig_question_answer", { qitemId: legacy.qitemId, revision: legacyRevision, choices: [{ questionId: "layout", optionId: "a" }] })).structured)
        .toMatchObject({ ok: true, outcome: "answered" });
      expect(repo.getById(legacy.qitemId)!.humanAnswers).toEqual({ layout: "a" });
      expect(audit(legacy.qitemId)[0]).toMatchObject({ actor: `${PERSON}@external` });
      // The legacy ask keeps human@host: an identical retry is still confirmed by its operation, and nothing is resent.
      expect((await asPerson("rig_question_answer", { qitemId: legacy.qitemId, revision: legacyRevision, choices: [{ questionId: "layout", optionId: "a" }] })).structured)
        .toMatchObject({ ok: true, outcome: "already-recorded" });
      expect(audit(legacy.qitemId)).toHaveLength(1);
      expect(replies(legacy.qitemId)).toBe(1);
    });

    it("finishes a submission that stopped partway, recognising its own recorded steps by operation id, and says what was recorded", async () => {
      register(PERSON, true);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const both = await ask(`${PERSON}@external`, [LAYOUT, SHIP]);
      const revision = (await asPerson("rig_question_list")).structured.items[0].revision;
      const choices = [{ questionId: "layout", optionId: "a" }, { questionId: "ship", optionId: "no" }];
      // The second step's post fails after the first landed.
      let posts = 0;
      broken = (req) => req.method === "POST" && new URL(req.url).pathname === "/api/mission-control/action" && ++posts === 2
        ? new Response(JSON.stringify({ error: "unavailable", message: "the daemon couldn't take it" }), { status: 503, headers: { "Content-Type": "application/json" } }) : undefined;
      const stopped = await asPerson("rig_question_answer", { qitemId: both.qitemId, revision, choices });
      // A server error on a send may have landed: that step is unknown, not "not recorded".
      expect(stopped.structured).toMatchObject({ ok: false, recorded: ["layout"], indeterminate: "ship", notRecorded: [] });
      expect(stopped.structured.message).toContain("Recorded: layout. Unknown whether ship was recorded.");
      expect(repo.getById(both.qitemId)).toMatchObject({ state: "pending", humanAnswers: { layout: "a" } });
      broken = undefined;
      // The identical retry confirms its own first step and stops there: the rest goes in a new answer to the question as
      // it is now, which the asker hears once.
      const retried = await asPerson("rig_question_answer", { qitemId: both.qitemId, revision, choices });
      expect(retried.structured).toMatchObject({ ok: false, code: "question_changed", recorded: ["layout"], notRecorded: ["ship"] });
      expect(audit(both.qitemId)).toHaveLength(1);
      const now = (await asPerson("rig_question_list")).structured.items.find((entry: any) => entry.qitemId === both.qitemId);
      expect(now.answered).toEqual({ layout: "a" });
      expect((await asPerson("rig_question_answer", { qitemId: both.qitemId, revision: now.revision, choices: [{ questionId: "ship", optionId: "no" }] })).structured).toMatchObject({ ok: true, outcome: "answered" });
      expect(repo.getById(both.qitemId)!.humanAnswers).toEqual({ layout: "a", ship: "no" });
      expect(audit(both.qitemId)).toHaveLength(2);
      expect(replies(both.qitemId)).toBe(1);

      // A one-of-two answer whose result was lost: its identical retry is already recorded, not a changed question.
      const half = await ask(`${PERSON}@external`, [LAYOUT, SHIP]);
      const halfRevision = (await asPerson("rig_question_list")).structured.items.find((entry: any) => entry.qitemId === half.qitemId).revision;
      const halfAnswer = await asPerson("rig_question_answer", { qitemId: half.qitemId, revision: halfRevision, choices: [{ questionId: "layout", optionId: "b" }] });
      // The receipt carries only what this call submitted, never a fresh read of the row's answers.
      expect(halfAnswer.structured).toEqual(expect.objectContaining({ ok: true, outcome: "recorded", submitted: [{ questionId: "layout", optionId: "b" }] }));
      expect(halfAnswer.structured).not.toHaveProperty("answered");
      expect(halfAnswer.structured).not.toHaveProperty("state");
      expect((await asPerson("rig_question_answer", { qitemId: half.qitemId, revision: halfRevision, choices: [{ questionId: "layout", optionId: "b" }] })).structured).toMatchObject({ ok: true, outcome: "already-recorded" });
      expect(audit(half.qitemId)).toHaveLength(1);
      // Another registered person answers the rest on Steering's path: the same retry is refused, and their answer isn't
      // taken for this submission's.
      register("ana", false);
      const other = await fetch(`${daemonUrl}/api/mission-control/action`, { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "ana@external" },
        body: JSON.stringify({ verb: "answer", qitemId: half.qitemId, questionId: "ship", optionId: "yes" }) });
      expect(other.status).toBe(200);
      const after = await asPerson("rig_question_answer", { qitemId: half.qitemId, revision: halfRevision, choices: [{ questionId: "layout", optionId: "b" }] });
      expect(after.structured).toMatchObject({ ok: false, code: "not_waiting_on_person" });
      expect(audit(half.qitemId)).toHaveLength(2);
      expect(audit(half.qitemId)[1]).toMatchObject({ actor: "ana@external" });
    });

    it("stops a resumed answer when the question was rerouted after its recorded step: nothing lands on the new recipient's ask", async () => {
      register(PERSON, true);
      register("ana", false);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const both = await ask(`${PERSON}@external`, [LAYOUT, SHIP]);
      const revision = (await asPerson("rig_question_list")).structured.items[0].revision;
      const choices = [{ questionId: "layout", optionId: "a" }, { questionId: "ship", optionId: "no" }];
      let posts = 0;
      broken = (req) => req.method === "POST" && new URL(req.url).pathname === "/api/mission-control/action" && ++posts === 2
        ? new Response(JSON.stringify({ error: "unavailable", message: "the daemon couldn't take it" }), { status: 503, headers: { "Content-Type": "application/json" } }) : undefined;
      await asPerson("rig_question_answer", { qitemId: both.qitemId, revision, choices });
      // The retry passes the eligibility read; then, just before its first send, the ask is rerouted to Ana.
      let rerouted = false;
      broken = (req) => {
        if (!rerouted && req.method === "POST" && new URL(req.url).pathname === "/api/mission-control/action") {
          rerouted = true;
          repo.routeToFallback(both.qitemId, "ana@external", "rerouted to Ana");
        }
        return undefined;
      };
      const stopped = await asPerson("rig_question_answer", { qitemId: both.qitemId, revision, choices });
      expect(stopped.structured).toMatchObject({ ok: false, code: "question_changed", recorded: ["layout"], notRecorded: ["ship"] });
      expect(stopped.structured).not.toHaveProperty("current");
      expect(repo.getById(both.qitemId)).toMatchObject({ state: "pending", destinationSession: "ana@external", humanAnswers: { layout: "a" } });
      expect(audit(both.qitemId)).toHaveLength(1);
    });

    it("reports a send that got no answer as unknown, with what was recorded before it, and finishes on the same call", async () => {
      register(PERSON, true);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const both = await ask(`${PERSON}@external`, [LAYOUT, SHIP]);
      const revision = (await asPerson("rig_question_list")).structured.items[0].revision;
      const choices = [{ questionId: "layout", optionId: "b" }, { questionId: "ship", optionId: "yes" }];
      // The second send gets a body that isn't JSON, so the client throws.
      let posts = 0;
      broken = (req) => req.method === "POST" && new URL(req.url).pathname === "/api/mission-control/action" && ++posts === 2
        ? new Response("upstream down", { status: 503, headers: { "Content-Type": "text/plain" } }) : undefined;
      const unknown = await asPerson("rig_question_answer", { qitemId: both.qitemId, revision, choices });
      expect(unknown.structured).toMatchObject({ ok: false, recorded: ["layout"], indeterminate: "ship", notRecorded: [] });
      expect(unknown.structured.message).toContain("Recorded: layout.");
      expect(unknown.structured.message).toContain("Unknown whether ship was recorded.");
      expect(unknown.structured.message).toContain("Send the same call again");
      expect(unknown.structured.message).not.toContain("Nothing was recorded");
      broken = undefined;
      // The same call confirms what was recorded (the unanswered send never reached the daemon), and the rest is a new answer.
      expect((await asPerson("rig_question_answer", { qitemId: both.qitemId, revision, choices })).structured).toMatchObject({ code: "question_changed", recorded: ["layout"], notRecorded: ["ship"] });
      const rest = (await asPerson("rig_question_list")).structured.items.find((entry: any) => entry.qitemId === both.qitemId);
      expect((await asPerson("rig_question_answer", { qitemId: both.qitemId, revision: rest.revision, choices: [{ questionId: "ship", optionId: "yes" }] })).structured).toMatchObject({ ok: true, outcome: "answered" });
      expect(repo.getById(both.qitemId)!.humanAnswers).toEqual({ layout: "b", ship: "yes" });
      expect(audit(both.qitemId)).toHaveLength(2);
      expect(replies(both.qitemId)).toBe(1);

      // A first send with no answer says it's unknown, not that nothing was recorded.
      const one = await ask(`${PERSON}@external`);
      const oneRevision = (await asPerson("rig_question_list")).structured.items.find((entry: any) => entry.qitemId === one.qitemId).revision;
      broken = (req) => req.method === "POST" && new URL(req.url).pathname === "/api/mission-control/action"
        ? new Response("upstream down", { status: 503, headers: { "Content-Type": "text/plain" } }) : undefined;
      const first = await asPerson("rig_question_answer", { qitemId: one.qitemId, revision: oneRevision, choices: [{ questionId: "layout", optionId: "a" }] });
      expect(first.structured).toMatchObject({ ok: false, recorded: [], indeterminate: "layout" });
      expect(first.structured.message).not.toContain("Nothing was recorded");
      broken = undefined;
    });

    it("never lets a stale retry overwrite a newer answer: given through Steering's path or recorded with no action", async () => {
      register(PERSON, true);
      register("ana", false);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const choices = [{ questionId: "layout", optionId: "a" }, { questionId: "ship", optionId: "no" }, { questionId: "color", optionId: "red" }];
      const failSecondSend = () => {
        let posts = 0;
        broken = (req) => req.method === "POST" && new URL(req.url).pathname === "/api/mission-control/action" && ++posts === 2
          ? new Response(JSON.stringify({ error: "invalid_request", message: "refused this once" }), { status: 400, headers: { "Content-Type": "application/json" } }) : undefined;
      };
      const firstTry = async (qitemId: string) => {
        const revision = (await asPerson("rig_question_list")).structured.items.find((entry: any) => entry.qitemId === qitemId).revision;
        failSecondSend();
        expect((await asPerson("rig_question_answer", { qitemId, revision, choices })).structured).toMatchObject({ recorded: ["layout"], notRecorded: ["ship", "color"] });
        broken = undefined;
        return revision;
      };

      // Ana answers ship through Steering's own path (an audited action) before the retry.
      const audited = await ask(`${PERSON}@external`, [LAYOUT, SHIP, COLOR]);
      const auditedRevision = await firstTry(audited.qitemId);
      const ana = await fetch(`${daemonUrl}/api/mission-control/action`, { method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "ana@external" },
        body: JSON.stringify({ verb: "answer", qitemId: audited.qitemId, questionId: "ship", optionId: "yes" }) });
      expect(ana.status).toBe(200);
      expect((await asPerson("rig_question_answer", { qitemId: audited.qitemId, revision: auditedRevision, choices })).structured).toMatchObject({ ok: false, code: "question_changed" });
      expect(repo.getById(audited.qitemId)).toMatchObject({ state: "pending", humanAnswers: { layout: "a", ship: "yes" } });

      // Ana's ship is recorded with no action at all (Slack's writer) before the retry: the retry confirms its own layout
      // and stops, so yes stays.
      const silent = await ask(`${PERSON}@external`, [LAYOUT, SHIP, COLOR]);
      const silentRevision = await firstTry(silent.qitemId);
      expect(repo.recordHumanAnswer({ qitemId: silent.qitemId, actorSession: "ana@external", questionId: "ship", optionId: "yes" } as never)).toMatchObject({ status: "recorded" });
      const retried = await asPerson("rig_question_answer", { qitemId: silent.qitemId, revision: silentRevision, choices });
      expect(retried.structured).toMatchObject({ ok: false, code: "question_changed", recorded: ["layout"], notRecorded: ["ship", "color"] });
      expect(repo.getById(silent.qitemId)).toMatchObject({ state: "pending", humanAnswers: { layout: "a", ship: "yes" } });
      expect(audit(silent.qitemId)).toHaveLength(1);
    });

    it("leaves out a park that moved to someone else between Steering's view and the read of its row, and never answers it", async () => {
      register(PERSON, true);
      register("ana", false);
      answer = () => [200, grantFor(PERSON)];
      const asPerson = await connect((await listen()).url);
      const work = await create("lead@team-a", "impl@team-a", "Ship the release notes");
      repo.update({ qitemId: work.qitemId, actorSession: "impl@team-a", state: "blocked", blockedOn: `${PERSON}@external`, summary: "Ship the notes as drafted?", evidenceRef: "/proof/notes.md", transitionNote: "asking the person" } as never);
      const seen = (await asPerson("rig_question_list")).structured.items.find((entry: any) => entry.qitemId === work.qitemId);
      expect(seen).toMatchObject({ kind: "parked" });
      // Between the two reads, the owner unparks it and asks Ana instead, with evidence only she should see.
      const movePark = () => {
        repo.update({ qitemId: work.qitemId, actorSession: "impl@team-a", state: "in-progress", transitionNote: "rethinking" } as never);
        repo.update({ qitemId: work.qitemId, actorSession: "impl@team-a", state: "blocked", blockedOn: "ana@external", summary: "Ana: ship them?", evidenceRef: "/proof/ana-only.md", transitionNote: "asking Ana" } as never);
      };
      let moved = false;
      broken = (req) => {
        if (!moved && req.method === "GET" && new URL(req.url).pathname === `/api/queue/${work.qitemId}`) { moved = true; movePark(); }
        return undefined;
      };
      const listed = await asPerson("rig_question_list");
      expect(listed.structured.items.map((entry: any) => entry.qitemId)).not.toContain(work.qitemId);
      expect(listed.text).not.toContain("ana-only");
      broken = undefined;
      const refused = await asPerson("rig_question_answer", { qitemId: work.qitemId, revision: seen.revision, words: "Yes" });
      expect(refused.structured).toMatchObject({ ok: false, code: "not_waiting_on_person" });
      expect(refused.text).not.toContain("ana-only");
      expect(repo.getById(work.qitemId)).toMatchObject({ state: "blocked", blockedOn: "ana@external" });
      expect(audit(work.qitemId)).toEqual([]);
    });
  });

  it("projects the nested conversation question through the external grant just like a single-item read", async () => {
    thisHostsDaemon();
    seat("team-a", "lead");
    const asExternal = await connect((await listen()).url);
    const created = await asExternal("rig_queue_create", {
      qitemId: "qitem-external-answer-call", destination: "lead@team-a", body: "Question",
      answerConversation: { id: "external-call", position: 0 },
    });
    expect(created.isError).toBe(false);
    const hidden = await create("lead@team-b", "impl@team-b", "Hidden dependency");
    repo.update({ qitemId: created.structured.qitemId, actorSession: "lead@team-a", state: "blocked", blockedOn: hidden.qitemId });
    // The existing single-question projection is the control for a referenced row outside the grant.
    const single = await asExternal("rig_queue_show", { qitemId: created.structured.qitemId });
    expect(single.structured.item.blockedOn).toBeNull();
    const grouped = await asExternal("rig_queue_show", { conversationId: "external-call" });
    expect(grouped.structured).toMatchObject({ outcome: "attention", item: { qitemId: created.structured.qitemId, blockedOn: null } });
    expect(JSON.stringify(grouped.structured)).not.toContain(hidden.qitemId);
  });

  it("reaches only the external caller's own items and the team's questions to it: never team-internal, another caller's, another rig's or a person's", async () => {
    const served = await listen();
    const asExternal = await connect(served.url);
    const before = rows();
    for (const destination of ["cus-otherone01-caller@team-a", CALLER, "lead@team-b", "alex@external", "lead@team-a@elsewhere"]) {
      expect((await asExternal("rig_queue_create", { destination, body: "not allowed" })).structured).toMatchObject({ ok: false, code: "out_of_scope" });
    }
    expect(rows()).toBe(before);

    const own = (await asExternal("rig_queue_create", { destination: "lead@team-a", body: "my task" })).structured.qitemId as string;
    const question = await create("lead@team-a", CALLER, "a question for the external caller");
    const internal = await create("lead@team-a", "impl@team-a", "SECRET team-internal work");
    const otherCaller = await create("cus-otherone01-caller@team-a", CALLER, "SECRET from another external caller");
    const otherRig = await create("lead@team-b", "impl@team-b", "SECRET other rig");
    expect((await asExternal("rig_queue_show", { qitemId: own })).isError).toBe(false);
    expect((await asExternal("rig_queue_show", { qitemId: question.qitemId })).isError).toBe(false);
    for (const hidden of [internal, otherCaller, otherRig]) {
      const shown = await asExternal("rig_queue_show", { qitemId: hidden.qitemId });
      expect(shown.structured).toMatchObject({ code: "out_of_scope" });
      expect(shown.text).not.toContain("SECRET");
    }
    for (const args of [{ all: true }, { all: true, destination: "impl@team-a" }, { all: true, source: "lead@team-a" }]) {
      const listed = await asExternal("rig_queue_list", args);
      expect(JSON.stringify(listed.structured)).not.toContain("SECRET");
    }
    const listed = JSON.stringify((await asExternal("rig_queue_list", { all: true })).structured);
    expect(listed).toContain(own);
    expect(listed).toContain(question.qitemId);

    // Its task handed on inside the team: the successor stays hidden. Handed back to it: named.
    const handOn = (id: string, to: string) => fetch(`${daemonUrl}/api/queue/${id}/handoff`, { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@team-a" }, body: JSON.stringify({ toSession: to, nudge: false }) });
    expect((await handOn(own, "impl@team-a")).status).toBe(201);
    expect((await asExternal("rig_queue_show", { qitemId: own })).structured.successor).toEqual({ unknown: true, code: "out_of_scope" });
    const second = (await asExternal("rig_queue_create", { destination: "lead@team-a", body: "another task" })).structured.qitemId as string;
    expect((await handOn(second, CALLER)).status).toBe(201);
    expect((await asExternal("rig_queue_show", { qitemId: second })).structured.successor).toMatchObject({ destinationSession: CALLER });

    // Artifacts: its own item's, under its named root; never by root and path alone, never a question's.
    fs.writeFileSync(path.join(shared, "result.md"), "RESULT body");
    for (const id of [own, question.qitemId]) db.prepare("UPDATE queue_items SET evidence_ref = ? WHERE qitem_id = ?").run(path.join(shared, "result.md"), id);
    expect((await asExternal("rig_artifact_read", { qitemId: own })).text).toContain("RESULT body");
    expect((await asExternal("rig_artifact_read", { qitemId: question.qitemId })).structured).toMatchObject({ code: "out_of_scope" });
    expect((await asExternal("rig_artifact_read", { root: "proof", path: "result.md" })).structured).toMatchObject({ code: "out_of_scope" });
  });

  it("never names a handed-on item's out-of-scope owner: not in show, list, a cross-host successor or a sibling successor", async () => {
    const served = await listen();
    const asExternal = await connect(served.url);
    const row = (id: string, source: string, destination: string, extra: Record<string, string | null> = {}) => {
      const fields = { qitem_id: id, ts_created: "2026-10-26T00:00:00.000Z", ts_updated: "2026-10-26T00:00:00.000Z", source_session: source,
        destination_session: destination, state: "pending", priority: "routine", body: "x", handed_off_from: null, ...extra };
      db.prepare(`INSERT INTO queue_items (${Object.keys(fields).join(", ")}) VALUES (${Object.keys(fields).map(() => "?").join(", ")})`).run(...Object.values(fields));
    };
    const handOn = (id: string, to: string) => fetch(`${daemonUrl}/api/queue/${id}/handoff`, { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@team-a" }, body: JSON.stringify({ toSession: to, nudge: false }) });

    // Handed on inside the team: the fact stays, the new owner appears nowhere in show or list.
    const own = (await asExternal("rig_queue_create", { destination: "lead@team-a", body: "my task" })).structured.qitemId as string;
    expect((await handOn(own, "impl@team-a")).status).toBe(201);
    const shown = await asExternal("rig_queue_show", { qitemId: own });
    expect(shown.text).not.toContain("impl@team-a");
    expect(shown.structured.item).toMatchObject({ state: "handed-off", closureReason: "handed_off_to", handedOffTo: null, closureTarget: null,
      closingTransition: { closureReason: "handed_off_to", closureTarget: null, transitionNote: "handed off (out of scope)" } });
    expect(shown.structured.successor).toEqual({ unknown: true, code: "out_of_scope" });
    for (const derived of ["successors", "successorsTruncated", "successorNote"]) expect(shown.structured.item).not.toHaveProperty(derived);
    expect(JSON.stringify((await asExternal("rig_queue_list", { all: true })).structured)).not.toContain("impl@team-a");

    // A cross-host successor's parties can't be checked here: its id and host stay hidden.
    const remote = (await asExternal("rig_queue_create", { destination: "lead@team-a", body: "goes far" })).structured.qitemId as string;
    db.prepare("UPDATE queue_items SET state = 'handed-off', closure_reason = 'handed_off_to', closure_target = 'qitem-far01@other-host', handed_off_to = 'impl@team-a@other-host' WHERE qitem_id = ?").run(remote);
    const far = await asExternal("rig_queue_show", { qitemId: remote });
    expect(far.structured.successor).toEqual({ unknown: true, code: "out_of_scope" });
    expect(far.structured.item).not.toHaveProperty("successorNote");
    expect(far.text).not.toContain("other-host");

    // A successor addressed to the caller but sent by another caller-shaped seat isn't the team's; nor is a sibling the
    // caller can't see named among otherSuccessors.
    const forged = (await asExternal("rig_queue_create", { destination: "lead@team-a", body: "x" })).structured.qitemId as string;
    db.prepare("UPDATE queue_items SET state = 'handed-off', closure_reason = 'handed_off_to', closure_target = ?, handed_off_to = ? WHERE qitem_id = ?").run(CALLER, CALLER, forged);
    row("qitem-forged-next", "cus-otherone01-caller@team-a", CALLER, { handed_off_from: forged });
    expect((await asExternal("rig_queue_show", { qitemId: forged })).structured.successor).toEqual({ unknown: true, code: "out_of_scope" });
    const split = (await asExternal("rig_queue_create", { destination: "lead@team-a", body: "x" })).structured.qitemId as string;
    db.prepare("UPDATE queue_items SET state = 'handed-off', closure_reason = 'handed_off_to', closure_target = ?, handed_off_to = ? WHERE qitem_id = ?").run(CALLER, CALLER, split);
    row("qitem-split-hidden", "lead@team-a", "impl@team-a", { handed_off_from: split, ts_created: "2026-10-26T00:00:01.000Z" });
    row("qitem-split-back", "lead@team-a", CALLER, { handed_off_from: split, ts_created: "2026-10-26T00:00:02.000Z" });
    const back = await asExternal("rig_queue_show", { qitemId: split });
    expect(back.structured.successor).toMatchObject({ qitemId: "qitem-split-back", destinationSession: CALLER });
    expect(back.text).not.toContain("qitem-split-hidden");
  });

  it("a scoped show of its own item never carries the answers a person returned to it; the owner's read does", async () => {
    const served = await listen();
    const asExternal = await connect(served.url);
    const own = (await asExternal("rig_queue_create", { destination: "lead@team-a", body: "my task" })).structured.qitemId as string;
    // The item asked of a person, and their answer row back to the caller: another row, from a person, linked to it.
    db.prepare("UPDATE queue_items SET destination_session = 'human-x@external' WHERE qitem_id = ?").run(own);
    await repo.createHumanAnswer({ sourceSession: "human-x@external", destinationSession: CALLER, body: "The person's private reasoning",
      inboundReplyTo: own, nudge: false } as never);
    expect(await (await fetch(`${daemonUrl}/api/queue/${own}`)).json()).toMatchObject({ answers: [{ by: "human-x@external" }], answersFrom: "this-daemon" });
    const shown = await asExternal("rig_queue_show", { qitemId: own });
    expect(shown.isError).toBe(false);
    expect(shown.structured.item).not.toHaveProperty("answers");
    expect(shown.structured.item).not.toHaveProperty("answersFrom");
    expect(shown.text).not.toContain("private reasoning");
  });

  it("an id-reuse conflict never names another item's parties, and still names the external caller's own", async () => {
    const served = await listen();
    const asExternal = await connect(served.url);
    const own = (await asExternal("rig_queue_create", { destination: "lead@team-a", body: "my task" })).structured.qitemId as string;
    // Reusing the id of an item it can't see: taken, nothing more. Its own item's conflict still names its own parties.
    const internal = await create("lead@team-a", "impl@team-a", "SECRET team work");
    const reused = await asExternal("rig_queue_create", { destination: "lead@team-a", body: "x", qitemId: internal.qitemId });
    expect(reused.structured).toMatchObject({ ok: false, code: "qitem_id_reuse" });
    expect(reused.text).not.toContain("impl@team-a");
    const mine = await asExternal("rig_queue_create", { destination: "qa@team-a", body: "x", qitemId: own });
    expect(mine.structured).toMatchObject({ code: "qitem_id_reuse" });
    expect(mine.text).toContain(CALLER);
  });

  /** An external caller's connection, the team lead's daemon writes, and its own task creator. */
  async function externalAndLead() {
    const served = await listen();
    const asExternal = await connect(served.url);
    const asLead = (path: string, body: unknown) => fetch(`${daemonUrl}/api/queue/${path}`, { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "lead@team-a" }, body: JSON.stringify(body) });
    const mine = async (body: string) => (await asExternal("rig_queue_create", { destination: "lead@team-a", body })).structured.qitemId as string;
    return { asExternal, asLead, mine };
  }

  it("a create retry after a handoff returns the stored row through the same projection, creating nothing again", async () => {
    const { asExternal, asLead, mine } = await externalAndLead();
    const count = (sql: string, id: string) => (db.prepare(sql).get(id) as { n: number }).n;
    const retried = await mine("retry me");
    expect((await asLead(`${retried}/handoff`, { toSession: "impl@team-a", nudge: false })).status).toBe(201);
    for (const body of ["retry me", "retry me, changed"]) {
      const again = await asExternal("rig_queue_create", { destination: "lead@team-a", body, qitemId: retried });
      expect(again.isError).toBe(false);
      expect(again.text).not.toContain("impl@team-a");
    }
    expect(count("SELECT COUNT(*) AS n FROM queue_items WHERE qitem_id = ?", retried)).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM queue_items WHERE handed_off_from = ?", retried)).toBe(1);
    const far = await mine("far");
    db.prepare("UPDATE queue_items SET state = 'handed-off', closure_reason = 'handed_off_to', closure_target = 'qitem-far02@other-host', handed_off_to = 'impl@team-a@other-host' WHERE qitem_id = ?").run(far);
    expect((await asExternal("rig_queue_create", { destination: "lead@team-a", body: "far", qitemId: far })).text).not.toContain("other-host");
  });

  describe("a fair-use throttle on an active answer", () => {
    const ALL = { queue: ["create", "show", "list", "claim", "update"] };
    const throttled = (throttle: unknown) => (): [number, unknown] => [200, active({ objects: ALL, throttle })];

    it("holds back only new creates, which write nothing and say when to retry with the same id; a replay, claim, update, show and list are served", async () => {
      answer = () => [200, active({ objects: ALL })];
      const { url } = await listen();
      const ask = await connect(url);
      const landed = { destination: "lead@team-a", body: "First task", qitemId: "qitem-landed" };
      expect((await ask("rig_queue_create", landed)).isError).toBe(false);
      const theirs = (await create("lead@team-a", CALLER, "A task for the assistant")).qitemId;
      answer = throttled({ new_work: true, retry_after_seconds: 30 });
      const before = rows();
      for (const args of [
        { destination: "lead@team-a", body: "New work" },
        { destination: "lead@team-a", body: "New work", qitemId: "qitem-new" },
        { destination: "lead@team-a", body: "Improve it", revises: landed.qitemId },
      ] as Array<Record<string, string>>) {
        const held = await ask("rig_queue_create", args);
        expect(held.isError).toBe(true);
        expect(held.structured).toMatchObject({ ok: false, code: "fair_use_retry_later", retryable: true, retryAfterSeconds: 30, outcome: "not_written" });
        expect(held.structured.earlierAttempt).toBeUndefined();
        expect(held.text).toContain("Nothing was created by this call.");
        expect(held.text).toContain(`Retry after 30 seconds with the same qitemId ${held.structured.qitemId}.`);
        if (args.qitemId) expect(held.structured.qitemId).toBe(args.qitemId);
      }
      expect(rows()).toBe(before);
      expect(repo.getById("qitem-new")).toBeFalsy();
      const replay = await ask("rig_queue_create", landed);
      expect(replay.isError).toBe(false);
      expect(replay.structured.qitemId).toBe(landed.qitemId);
      expect((await ask("rig_queue_claim", { qitemId: theirs })).isError).toBe(false);
      expect((await ask("rig_queue_update", { qitemId: theirs, state: "done", closureReason: "no-follow-on", resolution: "Done" })).isError).toBe(false);
      expect(repo.getById(theirs)).toMatchObject({ state: "done", resolution: "Done" });
      expect((await ask("rig_queue_show", { qitemId: landed.qitemId })).isError).toBe(false);
      expect((await ask("rig_queue_list", {})).isError).toBe(false);
      expect(rows()).toBe(before);
      // Once the service lifts it, the same retry lands.
      answer = () => [200, active({ objects: ALL })];
      expect((await ask("rig_queue_create", { destination: "lead@team-a", body: "New work", qitemId: "qitem-new" })).isError).toBe(false);
      expect(rows()).toBe(before + 1);
    });

    it.each([
      ["a string", "yes"],
      ["a list", [true]],
      ["new_work as text", { new_work: "true", retry_after_seconds: 30 }],
      ["a delay as text", { new_work: true, retry_after_seconds: "30" }],
      ["no delay", { new_work: true }],
    ])("ignores a throttle it can't read (%s): nothing is refused, and the log says so", async (_label, throttle) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      answer = throttled(throttle);
      const { url } = await listen();
      const ask = await connect(url);
      expect((await ask("rig_queue_create", { destination: "lead@team-a", body: "Served" })).isError).toBe(false);
      expect(rows()).toBe(1);
      expect(logged.mock.calls.some(([line]) => String(line).includes("answered an unusable throttle, so it's ignored"))).toBe(true);
      logged.mockRestore();
    });

    it("serves everything when new_work is false, and keeps a delay within 1 to 600 seconds, rounded up", async () => {
      answer = throttled({ new_work: false, retry_after_seconds: 30 });
      const { url } = await listen();
      const ask = await connect(url);
      expect((await ask("rig_queue_create", { destination: "lead@team-a", body: "Served" })).isError).toBe(false);
      for (const [given, kept] of [[0, 1], [-5, 1], [12.2, 13], [9000, 600]]) {
        answer = throttled({ new_work: true, retry_after_seconds: given });
        expect((await ask("rig_queue_create", { destination: "lead@team-a", body: "Held" })).structured.retryAfterSeconds).toBe(kept);
      }
      expect(rows()).toBe(1);
    });

    it.each([
      ["answers an error", () => new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "Content-Type": "application/json" } })],
      ["answers a body it can't parse", () => new Response("{", { status: 200, headers: { "Content-Type": "application/json" } })],
    ])("writes nothing, and says an earlier attempt is unknown, when the check of whether the id landed %s", async (_label, failure) => {
      answer = throttled({ new_work: true, retry_after_seconds: 5 });
      const { url } = await listen();
      const ask = await connect(url);
      broken = (req) => req.method === "GET" && new URL(req.url).pathname === "/api/queue/qitem-unread" ? failure() : undefined;
      const held = await ask("rig_queue_create", { destination: "lead@team-a", body: "Maybe", qitemId: "qitem-unread" });
      broken = undefined;
      expect(held.structured).toMatchObject({ code: "fair_use_retry_later", outcome: "not_written", earlierAttempt: "unknown", qitemId: "qitem-unread" });
      expect(held.text).toContain("Whether an earlier attempt with this id was saved is unknown");
      expect(rows()).toBe(0);
    });
  });

  it("a task parked on an internal child reads blocked, with no child id, owner or state anywhere", async () => {
    const { asExternal, asLead, mine } = await externalAndLead();
    const child = await create("lead@team-a", "qa@team-b", "SECRET child");
    const parked = await mine("park me");
    expect((await asLead(`${parked}/update`, { state: "blocked", blockedOn: child.qitemId, transitionNote: `waiting on ${child.qitemId} (qa@team-b)` })).status).toBe(200);
    const shown = await asExternal("rig_queue_show", { qitemId: parked });
    expect(shown.structured.item).toMatchObject({ state: "blocked", blockedOn: null });
    for (const text of [shown.text, (await asExternal("rig_queue_list", { all: true })).text]) {
      expect(text).not.toContain(child.qitemId);
      expect(text).not.toContain("qa@team-b");
    }
  });

  it.each([undefined, 3_600])("lets an external caller park its own row on a named external gate (timer: %s)", async (wakeAfterSeconds) => {
    answer = () => [200, active({ objects: { queue: ["show", "list", "claim", "update"] } })];
    const asExternal = await connect((await listen()).url);
    const own = await create("lead@team-a", CALLER, "Wait for the release decision");
    expect((await asExternal("rig_queue_claim", { qitemId: own.qitemId })).isError).toBe(false);
    const parked = await asExternal("rig_queue_update", {
      qitemId: own.qitemId, state: "blocked", blockedOn: "external:release-notes",
      ...(wakeAfterSeconds === undefined ? {} : { wakeAfterSeconds }),
    });
    expect(parked.isError, parked.text).toBe(false);
    expect(parked.structured).toMatchObject({ state: "blocked", parkTimerRecorded: wakeAfterSeconds !== undefined });
    expect(parked.structured).not.toHaveProperty("parkWake");
    expect(repo.getById(own.qitemId)).toMatchObject({ state: "blocked", blockedOn: "external:release-notes" });
    const wake = repo.getParkWakeStatus(own.qitemId);
    if (wakeAfterSeconds === undefined) {
      expect(wake).toBeNull();
      for (const reply of [parked.text, JSON.stringify(parked.structured)]) {
        expect(reply).not.toMatch(/--wake-after|--wake-watchdog|rig queue resolve/);
      }
    } else {
      expect(wake).toMatchObject({ kind: "timer" });
      expect(parked.text).not.toContain(wake!.ref);
    }
    const shown = await asExternal("rig_queue_show", { qitemId: own.qitemId });
    expect(shown.structured.item).toMatchObject({ state: "blocked" });
    if (wakeAfterSeconds === undefined) expect(shown.structured.item.parkWake).toBeNull();
    else expect(shown.structured.item).not.toHaveProperty("parkWake");
  });

  it("preserves external park scope and requires an explicit complete blocker", async () => {
    answer = () => [200, active({ objects: { queue: ["show", "list", "claim", "update"] } })];
    const asExternal = await connect((await listen()).url);
    const own = await create("lead@team-a", CALLER, "Wait for a valid gate");
    const others = await create(CALLER, "lead@team-a", "The caller can read this, but the lead owns it");
    const hidden = await create("lead@team-a", "qa@team-b", "A private team task");
    expect((await asExternal("rig_queue_claim", { qitemId: own.qitemId })).isError).toBe(false);
    await repo.update({ qitemId: own.qitemId, actorSession: CALLER, state: "blocked", blockedOn: "external:existing" });
    const refused = { isError: true, structured: { code: "out_of_scope" } };
    for (const blockedOn of [undefined, "", "external:", "external:   ", "fold:release", "person@external", "external:person@external", hidden.qitemId]) {
      expect(await asExternal("rig_queue_update", { qitemId: own.qitemId, state: "blocked", blockedOn })).toMatchObject(refused);
    }
    expect(await asExternal("rig_queue_update", { qitemId: others.qitemId, state: "blocked", blockedOn: "external:review" })).toMatchObject(refused);
    expect(repo.getById(own.qitemId)).toMatchObject({ state: "blocked", blockedOn: "external:existing" });
    expect(repo.getById(others.qitemId)?.state).toBe("pending");
  });

  it("a task held with its own timer shows no park wake to an assistant, while the seat's own read keeps it", async () => {
    const { asExternal, asLead, mine } = await externalAndLead();
    const parked = await mine("park me with a timer");
    expect((await asLead(`${parked}/update`, { state: "blocked", blockedOn: "external:release-notes", wakeAfterSeconds: 3600 })).status).toBe(200);
    const seatRead = await (await fetch(`${daemonUrl}/api/queue/${parked}`, { headers: { "X-OpenRig-Session": "lead@team-a" } })).json() as
      { parkWake?: { kind?: string; ref?: string } | null };
    expect(seatRead.parkWake).toMatchObject({ kind: "timer" });
    const shown = await asExternal("rig_queue_show", { qitemId: parked });
    expect(shown.structured.item).toMatchObject({ state: "blocked" });
    expect(shown.structured.item).not.toHaveProperty("parkWake");
    expect(shown.text).not.toContain(seatRead.parkWake!.ref!);
  });

  it("projects observed network waits without exposing another hub's ids or blocker state", async () => {
    const { asExternal, mine } = await externalAndLead();
    const id = await mine("Network work");
    db.prepare("UPDATE queue_items SET destination_session = 'daemon@kernel' WHERE qitem_id = ?").run(id);
    const wait = { kind: "requester-question", hubQitemId: "qitem-SECRET-HUB", localQitemId: "qitem-SECRET-LOCAL", blockerState: "in-progress", observedAt: "2026-01-01T00:00:00.000Z" };
    db.prepare(`INSERT INTO network_requests (local_qitem_id,binding_id,node_id,hub_url,hub_seat,peer,hub_qitem_id,body_sha256,created_at,remote_wait)
      VALUES (?, 'binding-fixture', 'node-fixture', 'https://hub.example/mcp', 'member@hub', 'peer@hub', 'qitem-remote', 'hash', '2026-01-01', ?)`).run(id, JSON.stringify(wait));
    const shown = await asExternal("rig_queue_show", { qitemId: id });
    expect(shown.structured.item).toMatchObject({ networkWait: { kind: "another-request", hubQitemId: null, localQitemId: null, blockerState: null, observedAt: wait.observedAt } });
    expect(shown.text).not.toContain("SECRET");
    expect((await asExternal("rig_queue_list", { all: true })).text).not.toContain("SECRET");
  });

  it("keeps a not-taken network wait's kind and state for an assistant: it names no other item", async () => {
    const { asExternal, mine } = await externalAndLead();
    const id = await mine("Network work to a gone agent");
    db.prepare("UPDATE queue_items SET destination_session = 'daemon@kernel' WHERE qitem_id = ?").run(id);
    const wait = { kind: "not-taken", hubQitemId: null, localQitemId: null, blockerState: "woken-not-taken", observedAt: "2026-01-01T00:00:00.000Z", since: "2025-12-31T23:50:00.000Z" };
    db.prepare(`INSERT INTO network_requests (local_qitem_id,binding_id,node_id,hub_url,hub_seat,peer,hub_qitem_id,body_sha256,created_at,remote_wait)
      VALUES (?, 'binding-fixture', 'node-fixture', 'https://hub.example/mcp', 'member@hub', 'peer@hub', 'qitem-remote', 'hash', '2026-01-01', ?)`).run(id, JSON.stringify(wait));
    const shown = await asExternal("rig_queue_show", { qitemId: id });
    expect(shown.structured.item).toMatchObject({ networkWait: wait });
  });

  it("projects an outside contact's wait as that wait, without the contact or the hub's words", async () => {
    const { asExternal, mine } = await externalAndLead();
    const id = await mine("Network work");
    db.prepare("UPDATE queue_items SET destination_session = 'daemon@kernel' WHERE qitem_id = ?").run(id);
    const wait = { kind: "outside-unavailable", hubQitemId: null, localQitemId: null, blockerState: null, observedAt: "2026-01-01T00:00:00.000Z",
      message: "The hub can't reach the outside contact outside:lnkSECRET just now, so nothing was sent. This request waits and is tried again under the same id (SECRET words)." };
    db.prepare(`INSERT INTO network_requests (local_qitem_id,binding_id,node_id,hub_url,hub_seat,peer,hub_qitem_id,body_sha256,created_at,remote_wait)
      VALUES (?, 'binding-fixture', 'node-fixture', 'https://hub.example/mcp', 'member@hub', 'peer@hub', 'qitem-remote', 'hash', '2026-01-01', ?)`).run(id, JSON.stringify(wait));
    // Red before: it read as a wait on another request, which isn't what it waits on.
    const shown = await asExternal("rig_queue_show", { qitemId: id });
    expect(shown.structured.item).toMatchObject({ networkWait: { kind: "outside-unavailable", hubQitemId: null, localQitemId: null, blockerState: null,
      message: "The hub can't reach this request's outside contact just now, so nothing was sent. It's tried again under the same id.", observedAt: wait.observedAt } });
    expect(shown.text).not.toContain("SECRET");
    expect((await asExternal("rig_queue_list", { all: true })).text).not.toContain("SECRET");
  });

  it("shows an outside contact's wait notes in history as their facts, without the contact or the hub's words (CodeRabbit)", async () => {
    const { asExternal, mine } = await externalAndLead();
    const id = await mine("Network work");
    const peer = "outside:lnkSECRETcontact";
    const waits = outsideWait({ peer }, { message: "SECRET words" });
    const over = outsideWaitOver({ peer, hub_qitem_id: "qitem-SECRET-hub" });
    const team = `Asked ${peer} for the draft.`;
    repo.update({ qitemId: id, actorSession: "daemon@kernel", transitionNote: waits });
    repo.update({ qitemId: id, actorSession: "daemon@kernel", transitionNote: over });
    repo.update({ qitemId: id, actorSession: "lead@team-a", transitionNote: team });
    const shown = await asExternal("rig_queue_show", { qitemId: id });
    const notes = shown.structured.transitions.map((t: { transitionNote?: string | null }) => t.transitionNote).filter(Boolean);
    // Red before: the history carried the contact's address and the hub's own words.
    expect(notes).toEqual(expect.arrayContaining([
      "The hub can't reach this request's outside contact just now, so nothing was sent. It's tried again under the same id.",
      "The wait for this request's outside contact is over: the hub has the request now, and its answer comes back here.",
      "Asked (an outside contact) for the draft.",
    ]));
    expect(shown.text).not.toContain("SECRET");
    expect(shown.text).not.toContain("outside:lnk");
    // The local history keeps each note whole.
    const stored = db.prepare("SELECT transition_note AS note FROM queue_transitions WHERE qitem_id = ? AND transition_note IS NOT NULL").all(id) as { note: string }[];
    expect(stored.map((s) => s.note)).toEqual(expect.arrayContaining([waits, over, team]));
  });

  it("shows only note counts and times to an external caller and keeps the owner's previews", async () => {
    const { asExternal, mine } = await externalAndLead();
    const qitemId = await mine("Review the draft");
    repo.claim({ qitemId, destinationSession: "lead@team-a" });
    const note = "Check the draft with writer@team-b for qitem-other-draft.";
    repo.update({ qitemId, actorSession: "helper@team-b", transitionNote: note });
    repo.update({ qitemId, actorSession: "reviewer@team-b", summary: "Draft review" });

    seat("team-a", "owner");
    const tokenFile = path.join(home, "owner-tokens.json");
    const token = await addGrant(tokenFile, { name: "owner", seat: "owner@team-a", rigs: ["team-a"], roots: [],
      workspace: false, owner: true });
    const ownerServer = await startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0, tokenFile });
    closers.push(() => ownerServer.close());
    const asOwner = await connect(ownerServer.url, token);
    const owner = await asOwner("rig_queue_show", { qitemId });
    expect(owner.isError).toBe(false);
    const notes = owner.structured.item.notesSinceClaim;
    expect(notes).toEqual({
      count: 1, latest: { actorSession: "helper@team-b", excerpt: note, ts: expect.any(String) },
      ambiguous: { kind: "note-or-receipt", count: 1,
        latest: { actorSession: "reviewer@team-b", excerpt: "summary updated", ts: expect.any(String) } },
      transitionsCommand: expect.any(String),
    });

    const external = await asExternal("rig_queue_show", { qitemId });
    expect(external.isError).toBe(false);
    const projected = {
      count: 1, latest: { ts: notes.latest.ts },
      ambiguous: { kind: "note-or-receipt", count: 1, latest: { ts: notes.ambiguous.latest.ts } },
    };
    expect(external.structured.item.notesSinceClaim).toEqual(projected);
    expect(JSON.parse(external.text).item.notesSinceClaim).toEqual(projected);

    const list = await asExternal("rig_queue_list", { mine: true });
    expect(list.isError).toBe(false);
    expect(list.structured.items).toContainEqual(expect.objectContaining({ qitemId }));
    expect(list.structured.items.find((item: { qitemId: string }) => item.qitemId === qitemId)).not.toHaveProperty("notesSinceClaim");
  });

  it("an escalated task keeps its closure, without the escalation target or the note naming it", async () => {
    const { asExternal, asLead, mine } = await externalAndLead();
    const escalated = await mine("escalate me");
    expect((await asLead(`${escalated}/update`, { state: "done", closureReason: "escalation", closureTarget: "alex@external", transitionNote: "escalated to alex@external" })).status).toBe(200);
    const shown = await asExternal("rig_queue_show", { qitemId: escalated });
    expect(shown.structured.item).toMatchObject({ closureReason: "escalation", closureTarget: null,
      closingTransition: { closureTarget: null, transitionNote: "escalated (out of scope)" } });
    expect(shown.text).not.toContain("alex@external");
  });

  it("a superseded task keeps its closure without the replacement's id, while a denial's reason stays readable", async () => {
    const { asExternal, asLead, mine } = await externalAndLead();
    const replacement = await create("lead@team-a", "impl@team-a", "the replacement");
    const superseded = await mine("supersede me");
    expect((await asLead(`${superseded}/update`, { state: "done", closureReason: "superseded", closureTarget: replacement.qitemId })).status).toBe(200);
    const shown = await asExternal("rig_queue_show", { qitemId: superseded });
    expect(shown.structured.item).toMatchObject({ closureReason: "superseded", closureTarget: null });
    expect(shown.text).not.toContain(replacement.qitemId);
    // A denial's reason is the team's own text, not a party.
    const denied = await mine("deny me");
    expect((await asLead(`${denied}/update`, { state: "done", closureReason: "denied", closureTarget: "outside what this team does" })).status).toBe(200);
    expect((await asExternal("rig_queue_show", { qitemId: denied })).structured.item).toMatchObject({ closureReason: "denied", closureTarget: "outside what this team does" });
  });

  /** One request with exactly these headers (a proxy's own Host included), read whole. */
  function raw(url: string, method: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const target = new URL(url);
      const body = method === "POST" ? JSON.stringify(INITIALIZE) : undefined;
      const req = http.request({ host: target.hostname, port: target.port, path: target.pathname, method,
        headers: { ...(body ? { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } : {}), ...headers } }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  it("with OAuth discovery set, serves only the configured resource's metadata, without a credential or a grant-service call, and challenges a missing credential apart from a refused one", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const resource = "https://mcp.example/team/mcp";
      const issuer = "https://account.example";
      const metadataUrl = "https://mcp.example/.well-known/oauth-protected-resource/team/mcp";
      const metadataPath = "/.well-known/oauth-protected-resource/team/mcp";
      // Without it: no metadata, and the challenge is the realm alone.
      const plain = await listen();
      const plainRoot = plain.url.replace(/\/mcp$/, "");
      expect((await raw(`${plainRoot}${metadataPath}`, "GET")).status).toBe(404);
      expect((await raw(plain.url, "POST")).headers["www-authenticate"]).toBe('Bearer realm="openrig"');

      const served = await startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0, tokenFile: path.join(home, "mcp-http-tokens.json"),
        grantService: { url: serviceUrl, timeoutMs: 1_000 }, oauth: { resource, issuer } });
      closers.push(() => served.close());
      const root = served.url.replace(/\/mcp$/, "");
      const before = asked.length;
      // The configured values exactly, whatever Host the proxy sends, and the grant service isn't asked.
      for (const headers of [{}, { Host: "evil.example" }]) {
        const metadata = await raw(`${root}${metadataPath}`, "GET", headers);
        expect(metadata.status).toBe(200);
        expect(JSON.parse(metadata.body)).toEqual({ resource, authorization_servers: [issuer], scopes_supported: ["openrig.work"], bearer_methods_supported: ["header"] });
      }
      // Only that path: no root document, no local /mcp alias, and GET only.
      for (const [pathname, method] of [["/.well-known/oauth-protected-resource", "GET"], ["/.well-known/oauth-protected-resource/mcp", "GET"], [metadataPath, "POST"]] as const) {
        expect((await raw(`${root}${pathname}`, method)).status, `${method} ${pathname}`).toBe(404);
      }
      expect(asked.length).toBe(before);

      // No credential: pointed at the metadata, with no error. A refused one: also invalid_token. Whatever the Host.
      const missing = await raw(served.url, "POST", { Host: "evil.example" });
      expect([missing.status, missing.headers["www-authenticate"]]).toEqual([401, `Bearer realm="openrig", resource_metadata="${metadataUrl}"`]);
      const refused = `Bearer realm="openrig", resource_metadata="${metadataUrl}", error="invalid_token"`;
      expect((await raw(served.url, "POST", { Authorization: "Bearer orm_not-a-grant-key" })).headers["www-authenticate"]).toBe(refused);
      for (const status of ["unknown", "revoked", "expired", "wrong_instance"]) {
        answer = () => [401, { schema: SCHEMA, status }];
        const res = await raw(served.url, "POST", { Authorization: `Bearer ${KEY}` });
        expect([res.status, res.headers["www-authenticate"]], status).toEqual([401, refused]);
      }
      // The grant service or the seat unavailable stays a 503 with no challenge.
      answer = () => [503, { schema: SCHEMA, status: "unavailable" }];
      const outage = await raw(served.url, "POST", { Authorization: `Bearer ${KEY}` });
      expect([outage.status, outage.headers["www-authenticate"]]).toEqual([503, undefined]);
      answer = () => [200, active({ seat: at("cus-nobody01-caller@team-a") })];
      const noSeat = await raw(served.url, "POST", { Authorization: `Bearer ${KEY}` });
      expect([noSeat.status, noSeat.headers["www-authenticate"]]).toEqual([503, undefined]);
      // A grant this server can't act on (a seat that isn't an agent address) is refused in words, with no challenge either.
      answer = () => [200, active({ seat: CALLER })];
      const unusable = await raw(served.url, "POST", { Authorization: `Bearer ${KEY}` });
      expect([unusable.status, unusable.headers["www-authenticate"], JSON.parse(unusable.body).error]).toEqual([502, undefined, "grant_unusable"]);
      // A valid key is served as before.
      answer = () => [200, active()];
      expect((await raw(served.url, "POST", { Authorization: `Bearer ${KEY}` })).status).toBe(200);
    } finally {
      quiet.mockRestore();
    }
  });

  it("refuses OAuth discovery at startup without a grant service, or for a resource or issuer of any other shape", async () => {
    const start = (oauth: { resource: string; issuer: string }, withService = true) => startMcpHttpServer({ daemonUrl, host: "127.0.0.1", port: 0,
      tokenFile: path.join(home, "mcp-http-tokens.json"), ...(withService ? { grantService: { url: serviceUrl } } : {}), oauth });
    const issuer = "https://account.example";
    await expect(start({ resource: "https://mcp.example/team/mcp", issuer }, false)).rejects.toThrow(McpHttpConfigError);
    for (const resource of ["http://mcp.example/team/mcp", "https://mcp.example/team/mcp?x", "https://mcp.example/team/mcp#y",
      "https://u@mcp.example/team/mcp", "https://mcp.example/team", "https://mcp.example/team/mcp/", "https://MCP.example/team/mcp",
      "https://mcp.example:443/team/mcp", "not a url"]) {
      await expect(start({ resource, issuer }), resource).rejects.toThrow(McpHttpConfigError);
    }
    for (const bad of ["http://account.example", "https://account.example?x", "https://account.example#y", "https://u@account.example", "not a url"]) {
      await expect(start({ resource: "https://mcp.example/team/mcp", issuer: bad }), bad).rejects.toThrow(McpHttpConfigError);
    }
  });

  it("rig mcp serve takes --oauth-resource and --oauth-issuer together, and only with --http --grant-service", async () => {
    const lines: string[] = [];
    const quiet = vi.spyOn(console, "error").mockImplementation((line) => { lines.push(String(line)); });
    const exitCode = process.exitCode;
    try {
      for (const args of [
        ["--http", "--grant-service", serviceUrl, "--oauth-resource", "https://mcp.example/team/mcp"],
        ["--http", "--grant-service", serviceUrl, "--oauth-issuer", "https://account.example"],
        ["--http", "--oauth-resource", "https://mcp.example/team/mcp", "--oauth-issuer", "https://account.example"],
      ]) {
        process.exitCode = undefined;
        await mcpCommand().parseAsync(["serve", "--port", "1", ...args], { from: "user" });
        expect(process.exitCode, args.join(" ")).toBe(1);
      }
      expect(lines.filter((line) => line.includes("--oauth-resource and --oauth-issuer"))).toHaveLength(3);
    } finally {
      process.exitCode = exitCode;
      quiet.mockRestore();
    }
  });

  it("reads the grant request's header from a one-line secret file, and refuses one that would replace the request's own", () => {
    const file = path.join(home, "header");
    fs.writeFileSync(file, "x-example-bypass: preview-secret\n");
    expect(readGrantServiceHeader(file)).toEqual({ name: "x-example-bypass", value: "preview-secret" });
    for (const bad of ["Authorization: Bearer other", "no colon here", "a: b\nc: d"]) {
      fs.writeFileSync(file, bad);
      expect(() => readGrantServiceHeader(file)).toThrow();
    }
  });
});
