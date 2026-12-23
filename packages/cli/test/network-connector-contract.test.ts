// The outbound connector against a recorded hub. Each scenario in fixtures/network-hub/ is the wire traffic between this
// connector and a hub that isn't Core's own (an ordered list of request/response exchanges, with its normalization
// rules), recorded once and made synthetic. A loopback fixture hub answers each request with the next unconsumed exchange
// whose normalized request matches, so a connector change that sends a request such a hub never answered, or reads an
// answer differently, fails here. What the passes do on the local side is asserted as network-connector-hub.test.ts
// asserts it against Core's own hub.
//
// The fixtures speak OpenRig 0.8.2's hub shape, hand-updated from the earlier recordings (each says so in recordedFrom):
// agent addresses (pod-seat@rig@location), connection ids on every item, rig_team's `you` and its members' connections, and
// the connector's clientInfo, which every fixture matches, at version 2.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type Database from "better-sqlite3";
import { createDb } from "../../daemon/src/db/connection.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { OutboxHandler } from "../../daemon/src/domain/outbox-handler.js";
import { RigRepository } from "../../daemon/src/domain/rig-repository.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NetworkBindingStore, readNetworkCredential, type NetworkBinding } from "../../daemon/src/domain/network/network-bindings.js";
import { networkLocalItemId, runNetworkBindingPass, type NetworkConnectorDeps, type NetworkPassResult } from "../../daemon/src/domain/network/network-connector.js";
import { hubFailure, type HubConnect } from "../../daemon/src/domain/network/hub-client.js";
import { networkHubRequestId, networkRequestBlocker, originateNetworkRequest } from "../../daemon/src/domain/network/network-requests.js";
import { NETWORK_INSTRUCTIONS_TAG } from "../../daemon/src/domain/network/network-instructions.js";

/** The seat's local work: every item but the standing instructions OpenRig gives a connected seat (network-instructions.ts). */
const workOf = (repo: Pick<QueueRepository, "list">, limit: number) => repo.list({ limit }).filter((i) => !(i.tags ?? []).includes(NETWORK_INSTRUCTIONS_TAG));

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "network-hub");
/** The participant's bearer, given to the binding; the fixtures name it <TOKEN>. */
const TOKEN = "contract-test-token";
/** The fixtures' agents: this seat's participant (its own name at this machine's id) and a lead on another machine, with
 *  the connections and network a 0.8.2 hub gives them. */
const PARTICIPANT = "dev-impl@lab@host-1a2b3c4d";
const LEAD = "orch-lead@acme@host-5e6f7a8b";
const CONNECTION = "con_alex";
const NETWORK = "net7f3a9c";

interface Exchange {
  pass: number;
  required: boolean;
  note?: string;
  request: { method: string; path: string; headers: { authorization?: string }; body: unknown };
  response: { status: number; headers: Record<string, string>; body: unknown };
}
interface Fixture {
  scenario: string;
  /** A binding made with a hub URL learns its connection and network from rig_team on its first contact; a fixture whose
   *  participant names them starts from a binding that has them already (learned earlier, or answered by an account). */
  participant: { hubSeat: string; token: string; connection?: string; network?: string };
  normalize: {
    match: Array<keyof NormalizedRequest>;
    argumentsFor: string[];
    replace: Array<{ name: string; pattern: string; with: string; bind?: boolean }>;
    response: { jsonrpcId: "echo-request"; substitute: string[] };
  };
  passes: Array<{ pass: number; does: string }>;
  exchanges: Exchange[];
}
interface NormalizedRequest { method: string; path: string; authorization: string | null; rpcMethod: string | null; tool: string | null; arguments: unknown;
  /** An initialize's clientInfo: who the session says it is (the connector and its version). */
  clientInfo: unknown }

/** A JSON text with every object's keys sorted, so a match doesn't depend on the order a request's keys were written in. */
const canonical = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v);

const loadFixture = (scenario: string): Fixture => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${scenario}.json`), "utf8")) as Fixture;

/** A loopback hub that serves one fixture's recorded answers, one pass at a time. */
class FixtureHub {
  private server: http.Server | null = null;
  private readonly consumed = new Set<Exchange>();
  /** Values bound by `bind` rules, by placeholder: what this run's connector sent for it. */
  readonly bound = new Map<string, string>();
  readonly unmatched: Array<{ pass: number; request: NormalizedRequest; nearest: NormalizedRequest | null }> = [];
  pass = 0;
  origin = "";

  constructor(readonly fixture: Fixture) {}

  get url(): string { return `${this.origin}/mcp`; }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => this.answer(req, Buffer.concat(chunks).toString("utf8"), res));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  /** The request as the fixture's rules compare it: its `replace` rules applied to every string, and the bearer named. */
  normalize(method: string, urlPath: string, authorization: string | undefined, body: unknown, bind: boolean): NormalizedRequest {
    const { replace, argumentsFor, match } = this.fixture.normalize;
    const str = (value: string) => replace.reduce((out, rule) => out.replace(new RegExp(rule.pattern, "g"), (found) => {
      if (!rule.bind || found === rule.with) return rule.with;
      const known = this.bound.get(rule.with);
      if (known === undefined && bind) this.bound.set(rule.with, found);
      return known === undefined || known === found ? rule.with : `${rule.with}(another: ${found})`;
    }), value.split(TOKEN).join("<TOKEN>"));
    const deep = (value: unknown): unknown => typeof value === "string" ? str(value)
      : Array.isArray(value) ? value.map(deep)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v)])) : value;
    const rpc = (body && typeof body === "object" ? body : {}) as { method?: string; params?: { name?: string; arguments?: unknown; clientInfo?: unknown } };
    const rpcMethod = rpc.method ?? null;
    const full: NormalizedRequest = {
      method, path: urlPath, authorization: authorization === undefined ? null : str(authorization), rpcMethod,
      tool: rpcMethod === "tools/call" ? rpc.params?.name ?? null : null,
      arguments: rpcMethod !== null && argumentsFor.includes(rpcMethod) ? deep(rpc.params?.arguments ?? null) : null,
      clientInfo: rpcMethod === "initialize" ? deep(rpc.params?.clientInfo ?? null) : null,
    };
    return Object.fromEntries(match.map((field) => [field, full[field]])) as unknown as NormalizedRequest;
  }

  private recorded(exchange: Exchange): NormalizedRequest {
    return this.normalize(exchange.request.method, exchange.request.path, exchange.request.headers.authorization, exchange.request.body, false);
  }

  private answer(req: http.IncomingMessage, text: string, res: http.ServerResponse): void {
    let body: unknown = "";
    try { body = text ? JSON.parse(text) : ""; } catch { body = text; }
    const request = this.normalize(req.method ?? "", new URL(req.url ?? "/", this.origin).pathname, req.headers.authorization, body, true);
    // This pass's exchanges, plus an earlier pass's optional ones still unanswered: the SDK's optional GET can arrive after its
    // own pass ended (it isn't awaited before the client closes), so it may land in the next pass.
    const open = this.fixture.exchanges.filter((x) => !this.consumed.has(x) && (x.pass === this.pass || (x.pass < this.pass && !x.required)));
    const hit = open.find((x) => canonical(this.recorded(x)) === canonical(request));
    if (!hit) {
      // The closest recorded request still open in this pass, for the diff: the same call, else the same JSON-RPC method.
      const nearest = open.find((x) => { const r = this.recorded(x); return r.rpcMethod === request.rpcMethod && r.tool === request.tool; })
        ?? open.find((x) => this.recorded(x).method === request.method) ?? null;
      this.unmatched.push({ pass: this.pass, request, nearest: nearest ? this.recorded(nearest) : null });
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "no_recorded_exchange", request }));
      return;
    }
    this.consumed.add(hit);
    const { jsonrpcId, substitute } = this.fixture.normalize.response;
    const values: Record<string, string> = { "<HUB_ORIGIN>": this.origin };
    for (const [name, value] of this.bound) values[name] = value;
    const fill = (value: string) => substitute.reduce((out, name) => values[name] === undefined ? out : out.split(name).join(values[name]), value);
    let payload = hit.response.body;
    // Our ids aren't the recorded ones: an answer carries the id of the request it answers.
    if (jsonrpcId === "echo-request" && payload && typeof payload === "object" && "id" in payload && body && typeof body === "object" && "id" in body) {
      payload = { ...payload, id: (body as { id: unknown }).id };
    }
    const headers = Object.fromEntries(Object.entries(hit.response.headers).map(([k, v]) => [k, fill(v)]));
    res.writeHead(hit.response.status, headers).end(payload === "" ? undefined : fill(JSON.stringify(payload)));
  }

  /** After a pass: every request matched a recorded one, and every required exchange of the pass was answered. */
  verify(pass: number): void {
    for (const miss of this.unmatched.filter((m) => m.pass === pass)) {
      expect(miss.request, `${this.fixture.scenario} pass ${pass}: a request no recorded exchange matches (expected: the closest one still open)`).toEqual(miss.nearest);
    }
    const left = this.fixture.exchanges.filter((x) => x.pass === pass && x.required && !this.consumed.has(x));
    expect(left.map((x) => this.recorded(x)), `${this.fixture.scenario} pass ${pass}: recorded exchanges the connector never sent`).toEqual([]);
  }
}

let localDb: Database.Database;
let localHome: string;
let localRepo: QueueRepository;
let bindings: NetworkBindingStore;
let deps: NetworkConnectorDeps;
let hub: FixtureHub | null = null;

beforeEach(() => {
  localHome = fs.mkdtempSync(path.join(os.tmpdir(), "network-contract-"));
  localDb = createDb(":memory:");
  migrate(localDb, ALL_MIGRATIONS);
  localRepo = new QueueRepository(localDb, new EventBus(localDb), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true as const, entities: [] }) });
  localRepo.attachOutbox(new OutboxHandler(localDb));
  const rigs = new RigRepository(localDb);
  const node = rigs.addNode(rigs.createRig("lab").id, "impl", { runtime: "claude-code" });
  localDb.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s1', ?, 'dev-impl@lab', 'running')").run(node.id);
  bindings = new NetworkBindingStore(localDb, localHome);
  deps = { db: localDb, queueRepo: localRepo, bindings, home: localHome };
});

afterEach(async () => {
  await hub?.close();
  hub = null;
  localDb.close();
  fs.rmSync(localHome, { recursive: true, force: true });
});

/** Start the scenario's hub and bind the local seat to it as the fixture's participant. */
async function connect(scenario: string): Promise<{ hub: FixtureHub; binding: NetworkBinding; pass: (n: number) => Promise<NetworkPassResult> }> {
  const fixture = loadFixture(scenario);
  hub = new FixtureHub(fixture);
  await hub.start();
  // The fixture hub listens on loopback http, so the binding records the person's --allow-http choice.
  const { hubSeat, connection, network } = fixture.participant;
  const binding = bindings.create({ session: "dev-impl@lab", hubUrl: hub.url, hubSeat, token: TOKEN, allowHttp: true, ...(connection ? { connection, network } : {}) });
  const served = hub;
  const pass = async (n: number) => {
    served.pass = n;
    const result = await runNetworkBindingPass(deps, bindings.get(binding.id)!);
    served.verify(n);
    return result;
  };
  return { hub: served, binding, pass };
}

const receipt = (hubItem: string) => localDb.prepare("SELECT queued_sent_at, pickup_sent_at, settled_at, outcome FROM network_receipts WHERE hub_qitem_id = ?").get(hubItem) as
  { queued_sent_at: string | null; pickup_sent_at: string | null; settled_at: string | null; outcome: string | null } | undefined;

describe("the network connector against a recorded hub", () => {
  it("the fixtures each cover their passes in order, and every exchange is the participant's", () => {
    for (const file of fs.readdirSync(FIXTURES).filter((name) => name.endsWith(".json"))) {
      const fixture = loadFixture(file.replace(/\.json$/, ""));
      expect(fixture.passes.map((p) => p.pass)).toEqual(fixture.passes.map((_, i) => i + 1));
      expect(new Set(fixture.exchanges.map((x) => x.pass))).toEqual(new Set(fixture.passes.map((p) => p.pass)));
      for (const exchange of fixture.exchanges) expect(exchange.request.headers.authorization).toBe(`Bearer ${fixture.participant.token}`);
      // Every fixture tells sessions apart by who they say they are, and serves only this version's connector.
      expect(fixture.normalize.match).toContain("clientInfo");
      for (const exchange of fixture.exchanges.filter((x) => (x.request.body as { method?: string } | null)?.method === "initialize")) {
        const { clientInfo } = (exchange.request.body as { params: { clientInfo: { name: string; version: string } } }).params;
        const served = !!(exchange.response.body as { result?: unknown } | null)?.result;
        expect(clientInfo.name).toBe("openrig-network-connector");
        if (served) expect(clientInfo.version, `${fixture.scenario}: a served initialize`).toBe("2");
      }
    }
  });

  it("pass-idle: a pass with nothing to do reads the tool list and both lists, takes nothing, and records contact", async () => {
    const { binding, pass } = await connect("pass-idle");
    const result = await pass(1);
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ taken: 0, pickupsSent: 0, resultsSent: 0, unknown: 0 });
    expect(workOf(localRepo, 50)).toHaveLength(0);
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", lastError: null });
    expect(bindings.get(binding.id)!.lastContactAt).not.toBeNull();
    // Made with a hub URL, it learned its participant's ids from rig_team, on the same binding.
    expect(bindings.get(binding.id)).toMatchObject({ id: binding.id, hubSeat: PARTICIPANT, connectionId: CONNECTION, networkId: NETWORK });
    // With its ids, the seat has its standing instructions from OpenRig. This hub's tool list offers no rig_policy, so
    // nothing more was asked of it (every request matched a recorded one), and the notice says the guidance isn't there.
    const notices = localRepo.list({ limit: 50 }).filter((i) => (i.tags ?? []).includes(NETWORK_INSTRUCTIONS_TAG));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ sourceSession: "daemon@kernel", destinationSession: "dev-impl@lab", state: "pending" });
    expect(notices[0]!.body).toContain("This network's hub doesn't give its owner's guidance for sharing outside it, so it isn't here.");
  });

  it("inbound-loop: the participant's item is taken locally, its pickup and result go back, and the hub item closes", async () => {
    const { hub: served, binding, pass } = await connect("inbound-loop");
    const first = await pass(1);
    expect(first.error).toBeUndefined();
    expect(first).toMatchObject({ taken: 1, pickupsSent: 0, resultsSent: 0 });
    const [local] = workOf(localRepo, 50);
    expect(local).toMatchObject({ sourceSession: "daemon@kernel", destinationSession: "dev-impl@lab", summary: `From ${LEAD} via network hub: Summarize the notes`, state: "pending" });
    expect(local!.body!.split("\n")[0]).toBe(`From ${LEAD} through the network hub ${served.url}, as ${PARTICIPANT} (hub item qitem-hub-1).`);
    // Matched by its connection, under the id that connection derives.
    expect(local!.qitemId).toBe(networkLocalItemId({ nodeId: binding.nodeId, connectionId: CONNECTION }, "qitem-hub-1"));
    // The body came from the show: the pending list leaves it out.
    expect(local!.body).toContain("Summarize the release notes. Reply with the word ok.");
    expect(local!.tags).toEqual(expect.arrayContaining([`network-binding:${binding.id}`, "network-hub-item:qitem-hub-1"]));
    expect(receipt("qitem-hub-1")).toMatchObject({ settled_at: null, outcome: null });
    expect(receipt("qitem-hub-1")!.queued_sent_at).not.toBeNull();

    localRepo.claim({ qitemId: local!.qitemId, destinationSession: "dev-impl@lab" });
    await localRepo.update({ qitemId: local!.qitemId, actorSession: "dev-impl@lab", state: "done", closureReason: "no-follow-on", resolution: "ok" });
    const second = await pass(2);
    expect(second.error).toBeUndefined();
    // It finished before this pass, so its result goes alone, with no late pickup note.
    expect(second).toMatchObject({ taken: 0, pickupsSent: 0, resultsSent: 1 });
    expect(receipt("qitem-hub-1")).toMatchObject({ outcome: "done" });
    expect(receipt("qitem-hub-1")!.settled_at).not.toBeNull();
    expect(bindings.get(binding.id)!.lastError).toBeNull();

    expect(await pass(3)).toMatchObject({ taken: 0, pickupsSent: 0, resultsSent: 0 });
    expect(workOf(localRepo, 50)).toHaveLength(1);
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", lastError: null });
  });

  it("the derived ids of an outbound request and an inbound item stay the same across releases, and follow the connection", () => {
    // The hub item id is how a retry after an upgrade finds the request already sent. If its derivation changed, an in-flight
    // request would be created a second time on the hub. The fixtures normalize the derived id, so this pins it. OpenRig
    // 0.8.2 changed it once, on purpose: the seat's node, the participant's connection and the id, where it was the node, the
    // hub URL, the participant's address and the id. A rename, a location fix or a new front URL then names the same item.
    expect(networkHubRequestId({ nodeId: "node-fixed", connectionId: CONNECTION }, "req-1")).toBe("qitem-netout-d0c1b2724f246f5c5114");
    expect(networkLocalItemId({ nodeId: "node-fixed", connectionId: CONNECTION }, "qitem-hub-1")).toBe("qitem-net-5326d7d6572f2d3a2f84");
    const moved = { nodeId: "node-fixed", connectionId: CONNECTION, hubUrl: "https://moved.example.test/mcp", hubSeat: "ops-impl@lab@host-9c8d7e6f" };
    expect(networkHubRequestId(moved, "req-1")).toBe("qitem-netout-d0c1b2724f246f5c5114");
    expect(networkLocalItemId(moved, "qitem-hub-1")).toBe("qitem-net-5326d7d6572f2d3a2f84");
    // A binding without its connection derives nothing: it takes and sends no work.
    expect(() => networkHubRequestId({ nodeId: "node-fixed", connectionId: null }, "req-1")).toThrow(/no connection/);
    expect(() => networkLocalItemId({ nodeId: "node-fixed", connectionId: null }, "qitem-hub-1")).toThrow(/no connection/);
  });

  it("outbound-request: the peer is pinned to its connection, the request created on the hub under its derived id addressed to that connection, and the hub's answer closes the local item", async () => {
    const { hub: served, binding, pass } = await connect("outbound-request");
    served.pass = 1;
    const sent = await originateNetworkRequest(deps, bindings.get(binding.id)!, { peer: LEAD, requestId: "req-1", body: "Review the release notes and answer pong.", summary: "Release notes review" });
    served.verify(1);
    const hubId = networkHubRequestId(binding, "req-1");
    expect(sent).toMatchObject({ localQitemId: "req-1", hubQitemId: hubId, peer: LEAD, state: "sent" });
    // Pinned from rig_team before anything was recorded: every create for it goes to that connection.
    expect(localDb.prepare("SELECT peer, peer_connection AS peerConnection, connection_id AS connection FROM network_requests WHERE local_qitem_id = 'req-1'").get())
      .toEqual({ peer: LEAD, peerConnection: "con_lead", connection: CONNECTION });
    expect(served.bound.get("<REQUEST_ITEM>")).toBe(hubId);
    expect(localRepo.getById("req-1")).toMatchObject({ sourceSession: "dev-impl@lab", state: "blocked", blockedOn: networkRequestBlocker(hubId) });

    const pending = await pass(2);
    expect(pending.error).toBeUndefined();
    expect(localRepo.getById("req-1")!.state).toBe("blocked");

    const answered = await pass(3);
    expect(answered.error).toBeUndefined();
    expect(localRepo.getById("req-1")).toMatchObject({ state: "done", closureReason: "no-follow-on", resolution: "pong" });
    expect(localDb.prepare("SELECT outcome FROM network_requests WHERE local_qitem_id = 'req-1'").get()).toEqual({ outcome: "done" });

    expect((await pass(4)).error).toBeUndefined();
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", lastError: null });
  });

  it("version-cutover: a 0.8.2 hub refuses the version-1 connector's session in words, which the binding shows; this version's connector (version 2) is served", async () => {
    const { hub: served, binding, pass } = await connect("version-cutover");
    // The handshake OpenRig before 0.8.2 sends, through this pass and the connector's own failure sorting: the same
    // client name at version 1, nothing else changed.
    const versionOne: HubConnect = async (url, token) => {
      const client = new Client({ name: "openrig-network-connector", version: "1" });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      } catch (error) {
        await client.close().catch(() => {});
        throw hubFailure(error);
      }
      await client.close();
      throw new Error("the hub served a version-1 session");
    };
    served.pass = 1;
    const refused = await runNetworkBindingPass({ ...deps, connect: versionOne }, bindings.get(binding.id)!);
    served.verify(1);
    expect(refused).toMatchObject({ error: "unavailable", taken: 0 });
    // Shown on the binding in the hub's words; never read as a revoke, so its credential stays for the upgraded connector.
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", connectionId: null, lastContactAt: null });
    // The hub answered: its error isn't put as a hub that couldn't be reached.
    expect(bindings.get(binding.id)!.lastError).toMatch(/^The hub answered with an error: /);
    expect(bindings.get(binding.id)!.lastError).toContain("this network needs OpenRig 0.8.2 or later: npm install -g @openrig/cli");
    expect(readNetworkCredential(localHome, binding.id, bindings.get(binding.id)!.credentialRevision)).toBe(TOKEN);

    // This version's connector names version 2: the refusal above is matched only by version 1, so this pass is served.
    const accepted = await pass(2);
    expect(accepted.error).toBeUndefined();
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", lastError: null, connectionId: CONNECTION, networkId: NETWORK });
    expect(workOf(localRepo, 50)).toHaveLength(0);
  });

  it("revoked: a 401 with the hub's challenge ends the binding revoked and removes its credential", async () => {
    const { binding, pass } = await connect("revoked");
    expect((await pass(1)).error).toBeUndefined();
    expect(readNetworkCredential(localHome, binding.id, bindings.get(binding.id)!.credentialRevision)).toBe(TOKEN);

    expect(await pass(2)).toMatchObject({ error: "revoked" });
    expect(bindings.get(binding.id)!.state).toBe("revoked");
    expect(() => readNetworkCredential(localHome, binding.id, bindings.get(binding.id)!.credentialRevision)).toThrow();
  });

  it("truncated-page: a full page the hub marks cut is one JSON text part, and the connector takes the whole page", async () => {
    const { hub: served, binding, pass } = await connect("truncated-page");
    const result = await pass(1);
    expect(result.error).toBeUndefined();
    // A full page is taken whole (each item claimed and shown for its body), then the next page is read: empty here.
    expect(result).toMatchObject({ taken: 25, pickupsSent: 0, resultsSent: 0, unknown: 0 });
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", lastError: null });
    const taken = workOf(localRepo, 100);
    expect(taken).toHaveLength(25);
    for (let n = 1; n <= 25; n++) {
      const item = taken.find((i) => (i.tags ?? []).includes(`network-hub-item:qitem-20261125000000-${n}`));
      expect(item, `hub item ${n}`).toMatchObject({ summary: `From ${LEAD} via network hub: Item ${n}`, state: "pending" });
      expect(item!.body).toContain(`Item ${n}.`);
      expect(receipt(`qitem-20261125000000-${n}`)!.queued_sent_at).not.toBeNull();
    }

    // The shape this pins: exactly `limit` rows as ONE text part; the page marker lives only in structuredContent.
    const cut = served.fixture.exchanges.map((x) => (x.response.body as { result?: { content?: unknown[]; structuredContent?: { items?: unknown[]; limit?: number; truncated?: boolean } } }).result)
      .filter((result) => result?.structuredContent?.truncated);
    expect(cut).toHaveLength(1);
    expect(cut[0]!.content).toHaveLength(1);
    expect(cut[0]!.structuredContent).toMatchObject({ limit: 25, truncated: true });
    expect(cut[0]!.structuredContent!.items).toHaveLength(25);
  });

  it("syncing-503: grant_authority_unavailable leaves the binding active with its credential: setting up at first, then retry later", async () => {
    const { binding, pass } = await connect("syncing-503");
    const credential = () => readNetworkCredential(localHome, binding.id, bindings.get(binding.id)!.credentialRevision);

    // Before any contact: the network is still setting this participant up.
    expect(await pass(1)).toMatchObject({ error: "unavailable", settingUp: true, taken: 0 });
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", lastContactAt: null, lastError: "The network is still finishing setup for this agent. Try again in a moment." });
    expect(credential()).toBe(TOKEN);

    const ready = await pass(2);
    expect(ready.error).toBeUndefined();
    // Its first contact: the participant's ids come from rig_team.
    expect(bindings.get(binding.id)).toMatchObject({ state: "active", lastError: null, connectionId: CONNECTION, networkId: NETWORK });

    // After contact the same answer is an outage to back off from, never a revoke.
    const again = await pass(3);
    expect(again).toMatchObject({ error: "unavailable" });
    expect(again.settingUp).toBeUndefined();
    expect(bindings.get(binding.id)!.state).toBe("active");
    expect(bindings.get(binding.id)!.lastError).toMatch(/^The hub couldn't be reached: .*grant_authority_unavailable/);
    expect(credential()).toBe(TOKEN);
  });
});
