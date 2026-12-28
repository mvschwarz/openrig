// `rig network connect --hub`'s first contact (hub-client.ts hubFirstContact, routes/network.ts): the binding's own checks run first, so
// a URL the binding refuses (plain http without --allow-http) never receives the token; then one bounded contact sorts the endpoint.
// The failures are thrown as connectMcpHub throws them: every one sorted into a HubError by hubFailure.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { hubFailure, hubFirstContact, type HubConnect, type HubSession } from "../src/domain/network/hub-client.js";
import { networkRoutes } from "../src/routes/network.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

/** A connect that fails as connectMcpHub does: the raw failure, sorted by hubFailure. */
const failing = (raw: unknown): HubConnect => async () => { throw hubFailure(raw); };
/** A connect that answers: a session that offers rig_team or doesn't. */
const answering = (offersTeam: boolean): HubConnect => async () => ({ offers: async () => offersTeam, end: async () => {} } as unknown as HubSession);

describe("the first contact sorts what connectMcpHub throws", () => {
  it.each([
    ["a 404 (a web server, or the wrong path)", new StreamableHTTPError(404, "Not Found"), "not_hub", "it answered 404, not as a hub"],
    ["a 405", new StreamableHTTPError(405, "Method Not Allowed"), "not_hub", "it answered 405, not as a hub"],
    ["a redirect", new StreamableHTTPError(302, "Found"), "not_hub", "it redirected to another address (302), not answered as a hub"],
    ["an MCP error, in the hub's own words", new McpError(ErrorCode.MethodNotFound, "Method not found"), "not_hub", "it answered with an MCP error: MCP error -32601: Method not found"],
    ["a 200 that isn't MCP (a web page)", new StreamableHTTPError(-1, "Unexpected content type: text/html"), "not_hub", "it answered, but not with MCP (Unexpected content type: text/html)"],
    ["a 401", new StreamableHTTPError(401, "Unauthorized"), "refused", "it refused this token"],
  ])("%s", async (_name, raw, result, why) => {
    expect(await hubFirstContact(failing(raw), "https://hub.example/mcp", "tok")).toEqual({ result, why });
  });

  it.each([
    ["no answer", new TypeError("fetch failed"), "fetch failed"],
    ["a server error", new StreamableHTTPError(503, "Service Unavailable"), "Streamable HTTP error: Service Unavailable"],
    ["a closed connection", new McpError(ErrorCode.ConnectionClosed, "Connection closed"), "MCP error -32000: Connection closed"],
    ["a 408 (wait)", new StreamableHTTPError(408, "Request Timeout"), "Request Timeout"],
    ["a 429 (wait)", new StreamableHTTPError(429, "Too Many Requests"), "Too Many Requests"],
  ])("%s is unreachable, and its why is the cause alone, once", async (_name, raw, cause) => {
    const contact = await hubFirstContact(failing(raw), "https://hub.example/mcp", "tok");
    expect(contact.result).toBe("unreachable");
    expect(contact.why).toContain(cause.replace(/^Streamable HTTP error: /, ""));
    expect(contact.why).not.toMatch(/couldn't be reached/);
  });

  it("tools/list sorts the same way: an MCP error there is not a hub, in its own words; no answer there is unreachable", async () => {
    const listing = (raw: unknown): HubConnect => async () => ({ offers: async () => { throw hubFailure(raw); }, end: async () => {} } as unknown as HubSession);
    expect(await hubFirstContact(listing(new McpError(ErrorCode.InvalidRequest, "Unknown method tools/list")), "https://hub.example/mcp", "tok"))
      .toEqual({ result: "not_hub", why: "it answered with an MCP error: MCP error -32600: Unknown method tools/list" });
    expect((await hubFirstContact(listing(new TypeError("fetch failed")), "https://hub.example/mcp", "tok")).result).toBe("unreachable");
  });

  it("an answer offering rig_team is a hub; one without it isn't", async () => {
    expect(await hubFirstContact(answering(true), "https://hub.example/mcp", "tok")).toEqual({ result: "hub", why: "" });
    expect(await hubFirstContact(answering(false), "https://hub.example/mcp", "tok")).toEqual({ result: "not_hub", why: "it doesn't offer rig_team" });
  });
});

describe("connect --hub through the route", () => {
  const SELF = "host-1a2b3c4d";
  const HUB_SEAT = `dev-impl@lab@${SELF}`;
  let db: Database.Database;
  let rigs: RigRepository;
  let home: string;
  let contacts: Array<{ url: string; token: string }>;
  let behave: HubConnect;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    rigs = new RigRepository(db);
    home = mkdtempSync(join(tmpdir(), "openrig-first-contact-"));
    contacts = [];
    behave = answering(true);
    const rig = rigs.createRig("lab");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, 'dev', 'dev')").run(`pod-${rig.id}`, rig.id);
    const node = rigs.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: `pod-${rig.id}` });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s1', ?, 'dev-impl@lab', 'running')").run(node.id);
  });
  afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  const post = async (body: Record<string, unknown>) => {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
    const hubConnect: HubConnect = async (url, token, signal) => { contacts.push({ url, token }); return behave(url, token, signal); };
    app.route("/api/network", networkRoutes({ home, selfHostId: () => SELF, hubConnect }));
    const res = await app.request("/api/network/bindings", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@lab", hubSeat: HUB_SEAT, token: "tok-9", ...body }) });
    return { status: res.status, data: await res.json() as Record<string, any> };
  };
  const bound = () => (db.prepare("SELECT count(*) AS n FROM network_bindings").get() as { n: number }).n;

  it("a plain http URL without --allow-http is refused before the hub is contacted: the token is never sent", async () => {
    const r = await post({ hubUrl: "http://hub.example/mcp" });
    expect(r.status).toBe(400);
    expect(r.data).toMatchObject({ error: "http_not_allowed" });
    expect(contacts).toEqual([]);
    expect(bound()).toBe(0);
  });

  it("with --allow-http, the hub is contacted at the URL as the binding stores it, then bound", async () => {
    const r = await post({ hubUrl: "http://hub.example/mcp", allowHttp: true });
    expect(r.status).toBe(201);
    expect(contacts).toEqual([{ url: "http://hub.example/mcp", token: "tok-9" }]);
    expect(bound()).toBe(1);
  });

  it("any other refusal of the binding's own (a credential in the URL, no token, a bad address) comes before the contact", async () => {
    expect((await post({ hubUrl: "https://user:pw@hub.example/mcp" })).data).toMatchObject({ error: "invalid_hub_url" });
    expect((await post({ hubUrl: "https://hub.example/mcp", token: "" })).status).toBe(400);
    expect((await post({ hubUrl: "https://hub.example/mcp", hubSeat: "not-an-address" })).status).toBe(400);
    expect(contacts).toEqual([]);
    expect(bound()).toBe(0);
  });

  it("an endpoint that answers 404 is refused as not a hub, and nothing is saved; one that can't be reached is bound and says so", async () => {
    behave = failing(new StreamableHTTPError(404, "Not Found"));
    const notHub = await post({ hubUrl: "https://hub.example/wrong" });
    expect(notHub.status).toBe(400);
    expect(notHub.data).toMatchObject({ error: "not_a_hub" });
    expect(bound()).toBe(0);
    behave = failing(new TypeError("fetch failed"));
    const later = await post({ hubUrl: "https://hub.example/mcp" });
    expect(later.status).toBe(201);
    expect(later.data.firstContact).toEqual({ reached: false, why: "fetch failed" });
    expect(bound()).toBe(1);
  });
});
