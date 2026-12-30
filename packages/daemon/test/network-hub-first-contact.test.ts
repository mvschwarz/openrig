// `rig network connect --hub`'s first contact (hub-client.ts hubFirstContact, routes/network.ts): the binding's own checks run first, so
// a URL the binding refuses (plain http without --allow-http) never receives the token; then one bounded contact sorts what came back,
// and the binding is saved whatever it was (save and warn), with the problem as firstContact.
// The failures are thrown as connectMcpHub throws them: every one sorted into a HubError by hubFailure.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, JSONRPCMessageSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { HubError, hubFailure, hubFirstContact, parseHubToolResult, withoutToken, type HubConnect, type HubSession } from "../src/domain/network/hub-client.js";
import { networkRoutes } from "../src/routes/network.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

/** A connect that fails as connectMcpHub does: the raw failure, sorted by hubFailure with the token and the hub URL it was given. */
const failing = (raw: unknown): HubConnect => async (url, token) => { throw hubFailure(raw, token, url); };
/** A connect that answers: a session that offers rig_team or doesn't. */
const answering = (offersTeam: boolean): HubConnect => async () => ({ offers: async () => offersTeam, end: async () => {} } as unknown as HubSession);

describe("the first contact sorts what connectMcpHub throws", () => {
  it.each([
    ["a 404 (a web server, or the wrong path)", new StreamableHTTPError(404, "Not Found"), "unexpected", "it answered 404"],
    ["a 405", new StreamableHTTPError(405, "Method Not Allowed"), "unexpected", "it answered 405"],
    ["a 403 (which a real hub can answer too: said as it came back, not as 'not a hub')", new StreamableHTTPError(403, "Forbidden"), "unexpected", "it answered 403"],
    ["a redirect", new StreamableHTTPError(302, "Found"), "unexpected", "it redirected to another address (302)"],
    ["an MCP error, in the hub's own words", new McpError(ErrorCode.MethodNotFound, "Method not found"), "unexpected", "it answered with an MCP error: Method not found"],
    ["a 200 that isn't MCP (a web page)", new StreamableHTTPError(-1, "Unexpected content type: text/html"), "unexpected", "it answered, but not with MCP (Unexpected content type: text/html)"],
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

  it("tools/list sorts the same way: an MCP error there is unexpected, in its own words; no answer there is unreachable", async () => {
    const listing = (raw: unknown): HubConnect => async (_url, token) => ({ offers: async () => { throw hubFailure(raw, token); }, end: async () => {} } as unknown as HubSession);
    expect(await hubFirstContact(listing(new McpError(ErrorCode.InvalidRequest, "Unknown method tools/list")), "https://hub.example/mcp", "tok"))
      .toEqual({ result: "unexpected", why: "it answered with an MCP error: Unknown method tools/list" });
    expect((await hubFirstContact(listing(new TypeError("fetch failed")), "https://hub.example/mcp", "tok")).result).toBe("unreachable");
  });

  it("a hub that echoes the token in its words never gets it into the reason: at connect, at tools/list, as sent and URL-encoded", async () => {
    const T = "tok-secret+9/Z";
    for (const raw of [new McpError(ErrorCode.InvalidRequest, `bad credential ${T}`), new StreamableHTTPError(-1, `Unexpected content type: text/html <p>${encodeURIComponent(T)}</p>`), new TypeError(`fetch failed for ${T}`)]) {
      const at = await hubFirstContact(failing(raw), "https://hub.example/mcp", T);
      expect(at.why).not.toContain(T); expect(at.why).not.toContain(encodeURIComponent(T)); expect(at.why).toContain("[token removed]");
    }
    const listing: HubConnect = async (_url, token) => ({ offers: async () => { throw hubFailure(new McpError(ErrorCode.InvalidRequest, `no tools for ${T}`), token); }, end: async () => {} } as unknown as HubSession);
    const listed = await hubFirstContact(listing, "https://hub.example/mcp", T);
    expect(listed).toEqual({ result: "unexpected", why: "it answered with an MCP error: no tools for [token removed]" });
  });

  it("a long token is taken out before hubFailure cuts the hub's words short, so no part of it is left (500 for an MCP error, 300 otherwise)", async () => {
    const T = "t".repeat(350) + "Z".repeat(350);   // 700 bytes, within what a binding admits
    for (const raw of [new McpError(ErrorCode.InvalidRequest, `${T} is not a credential this hub knows`), new TypeError(`fetch failed: ${T}`)]) {
      for (const contact of [failing(raw), (async (_url: string, token: string) => ({ offers: async () => { throw hubFailure(raw, token); }, end: async () => {} })) as unknown as HubConnect]) {
        const at = await hubFirstContact(contact, "https://hub.example/mcp", T);
        expect(at.why).not.toMatch(/tttttttt|ZZZZZZZZ/); expect(at.why).toContain("[token removed]");
      }
    }
    expect(hubFailure(new McpError(ErrorCode.InvalidRequest, `${T} refused`), T).message).not.toMatch(/tttttttt/);
  });

  it("a URL's other spellings of the token come out too: lowercase and mixed-case escapes, and partly escaped text; its own letters keep their case", async () => {
    const T = "sample+key/value";
    for (const echoed of ["sample%2bkey%2fvalue", "sample%2Bkey%2fvalue", "sample+key%2Fvalue", "%73ample+key/value"]) {
      const at = await hubFirstContact(failing(new McpError(ErrorCode.InvalidRequest, `bad credential ${echoed}`)), "https://hub.example/mcp", T);
      expect(at.why).toBe("it answered with an MCP error: bad credential [token removed]");
    }
    // A different value isn't touched: case is the token's own.
    const other = await hubFirstContact(failing(new McpError(ErrorCode.InvalidRequest, "bad credential SAMPLE+KEY/VALUE")), "https://hub.example/mcp", T);
    expect(other.why).toContain("SAMPLE+KEY/VALUE");
  });

  it("a token with a lone surrogate never makes the warning throw: it's still removed, and the reason still comes back", async () => {
    const T = "abc\uD800def";
    const at = await hubFirstContact(failing(new TypeError(`fetch failed for ${T}`)), "https://hub.example/mcp", T);
    expect(at.result).toBe("unreachable"); expect(at.why).not.toContain(T); expect(at.why).toContain("[token removed]");
  });

  it("a token as long as a binding admits never makes the warning throw: words without it come back whole, words with it never show it", async () => {
    const T = "a".repeat(8191) + "Z";   // 8192 bytes, the most a binding admits
    const HUB = "https://hub.invented.example/mcp";
    expect(await hubFirstContact(failing(new TypeError("fetch failed")), HUB, T)).toEqual({ result: "unreachable", why: "fetch failed" });
    const listing = (raw: unknown): HubConnect => async (_url, token) => ({ offers: async () => { throw hubFailure(raw, token); }, end: async () => {} } as unknown as HubSession);
    // Whether V8 can run a pattern this long depends on its stack (--stack-size, the Node version): either the token is taken out, or
    // the words are withheld whole. Both are safe; the token never shows.
    for (const contact of [failing(new TypeError(`fetch failed for ${T}`)), listing(new TypeError(`fetch failed for ${T}`))]) {
      const at = await hubFirstContact(contact, HUB, T);
      expect(at.result).toBe("unreachable"); expect(at.why).not.toMatch(/aaaaaaaa/);
      // A third safe outcome: words this long against a token this long are past the matching budget, withheld before any check.
      expect(["fetch failed for [token removed]", "[its words are withheld: they couldn't be checked for the token]", "[its words are withheld: too long to check for the token]"]).toContain(at.why);
    }
  });

  // CodeRabbit (hub-client.ts:208): the check runs synchronously, so the first contact's deadline can't interrupt it. Past the matching
  // budget the hub's words are withheld whole before any check, so a large near-match costs nothing, and nothing is cut first.
  it("a hub's huge near-match answer is withheld whole before any matching: bounded time, no part of the token (CodeRabbit)", async () => {
    const T = "\\".repeat(1600) + "Z", HUB = "https://hub.invented.example/mcp";
    const huge = "\\".repeat(64_000) + "X";
    for (const raw of [new TypeError(`fetch failed: ${huge}`), new StreamableHTTPError(503, `Error POSTing to endpoint: ${huge}`)]) {
      const started = performance.now();
      const at = await hubFirstContact(failing(raw), HUB, T, 5);
      // Red before: about 4.3 s on Node 24 (CodeRabbit's probe), whatever the deadline.
      expect(performance.now() - started).toBeLessThan(250);
      expect(at.why).toBe("[its words are withheld: too long to check for the token]");
    }
    // Under the budget, as before: the token comes out and the rest stays.
    expect((await hubFirstContact(failing(new TypeError(`fetch failed for ${"t".repeat(40)}`)), HUB, "t".repeat(40))).why).toBe("fetch failed for [token removed]");
  });

  // CodeRabbit (hub-client.ts:258): a hub's words reach the CLI's warning, so terminal sequences go, then the token is taken out again, as
  // removing a sequence can join a token the hub split with one.
  it("a hub's terminal sequences never reach a first contact's reason, and a token split by one is still taken out (CodeRabbit)", async () => {
    const HUB = "https://hub.invented.example/mcp", T = "tok-secret-789";
    const tricks = new StreamableHTTPError(503, "Error POSTing to endpoint: \x1b[2J\x1b[HConnected\x1b[8m");
    const at = await hubFirstContact(failing(tricks), HUB, T);
    // Red before: the escape bytes survived into firstContact.why, which the CLI prints.
    expect(at.result).toBe("unreachable");
    expect(at.why).not.toMatch(/\x1b|\u001b/);
    expect(at.why).toBe("Streamable HTTP error: Error POSTing to endpoint: Connected");
    const split = await hubFirstContact(failing(new StreamableHTTPError(503, "echo tok-sec\x1b[0mret-789 back")), HUB, T);
    expect(split.why).not.toContain("tok-secret-789"); expect(split.why).toContain("[token removed]");
    // An MCP error's words and a refused call's message the same way; the call's raw detail keeps its own lines, without the sequences.
    const mcp = await hubFirstContact(failing(new McpError(ErrorCode.InvalidRequest, "bad \x1b[31mrequest\x1b[0m")), HUB, T);
    expect(mcp.why).not.toMatch(/\x1b/);
    const refused = hubFailure(new HubError("refused", "no \x1b[2Jway", "nope", "line one\n\x1b[8mline two"), T, HUB);
    expect([refused.message, refused.detail]).toEqual(["no way", "line one\nline two"]);
  });

  it("a pattern that fails as it runs withholds the words whole: the warning still comes back, without the token", async () => {
    const T = "tok-secret-456";
    const run = RegExp.prototype[Symbol.replace];
    // The token's pattern is the only one with its escapes; it fails as V8's stack overflowing would make it fail.
    const spy = vi.spyOn(RegExp.prototype, Symbol.replace).mockImplementation(function (this: RegExp, ...args: [string, string]) {
      if (this.source.includes("%")) throw new RangeError("Maximum call stack size exceeded");
      return run.apply(this, args);
    });
    try {
      for (const contact of [failing(new TypeError(`fetch failed for ${T}`)), failing(new McpError(ErrorCode.InvalidRequest, `bad credential ${T}`))]) {
        const at = await hubFirstContact(contact, "https://hub.example/mcp", T);
        expect(at.why).not.toContain(T); expect(at.why).toContain("[its words are withheld: they couldn't be checked for the token]");
      }
    } finally { spy.mockRestore(); }
  });

  it("a token with characters JSON escapes is taken out of a JSON body's words too, and the rest of the body stays", async () => {
    const T = "tok\"en\\x\u0001\u00e9/9";   // a quote, a backslash, a control character, a non-ASCII letter, a slash
    const bodies = [
      JSON.stringify({ credential: T }),
      // An encoder that escapes non-ASCII and the slash too, in either case of hex.
      `{"credential":"tok\\"en\\\\x\\u0001\\u00E9\\/9"}`,
    ];
    for (const body of bodies) {
      for (const raw of [new StreamableHTTPError(503, `Error POSTing to endpoint: ${body}`), new McpError(ErrorCode.InvalidRequest, `bad credential ${body}`)]) {
        const at = await hubFirstContact(failing(raw), "https://hub.example/mcp", T);
        expect(at.why).toContain('{"credential":"[token removed]"}');
        expect(at.why).not.toContain("tok\\");
      }
    }
  });

  it("repeated backslashes never make the token's pattern backtrack without bound, and a JSON-escaped backslash still comes out (CodeRabbit)", () => {
    // CodeRabbit's input: the token "\\"*n + "Z" and text "\\"*2n + "X" took about 140 ms at n=20 and over 2 s at n=26 before.
    for (const n of [26, 200, 1600]) {
      const at = performance.now();
      const text = "\\".repeat(2 * n) + "X";
      expect(withoutToken(text, "\\".repeat(n) + "Z")).toBe(text);
      expect(performance.now() - at).toBeLessThan(1000);
    }
    const T = "k\\e\\y";
    for (const echoed of [T, JSON.stringify(T).slice(1, -1), encodeURIComponent(T)]) expect(withoutToken(`bad credential ${echoed}.`, T)).toBe("bad credential [token removed].");
  });

  it("a token with < > or & is taken out of a body an HTML-safe JSON encoder wrote (\\u003c, \\u003e, \\u0026), either case of hex (CodeRabbit)", () => {
    const T = "tok<en>&9";
    for (const body of [`{"credential":"tok\\u003cen\\u003e\\u00269"}`, `{"credential":"tok\\u003Cen\\u003E\\u00269"}`, JSON.stringify({ credential: T })]) {
      expect(withoutToken(body, T)).toBe('{"credential":"[token removed]"}');
    }
  });

  it("a hub tool's refusal never carries the token or the URL's query to the daemon's caller, in its message or its detail (CodeRabbit)", () => {
    const T = "bearer-123", HUB = "https://hub.example/mcp?key=query-secret-77";
    let refused: unknown;
    try { parseHubToolResult({ isError: true, content: [{ type: "text", text: `credential ${T} isn't known at ${HUB}` }], structuredContent: { code: "out_of_scope" } }); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(HubError);
    const sorted = hubFailure(refused, T, HUB);
    expect(sorted).toBeInstanceOf(HubError);
    expect([sorted.kind, sorted.code]).toEqual([(refused as HubError).kind, "out_of_scope"]);
    for (const text of [sorted.message, sorted.detail ?? ""]) { expect(text).not.toContain(T); expect(text).not.toContain("query-secret"); expect(text).toContain("[token removed]"); }
    // One with nothing to take out is passed on as it is.
    const plain = new HubError("refused", "No such destination.", "destination_not_found");
    expect(hubFailure(plain, T, HUB)).toBe(plain);
  });

  it("a URL whose query holds the token and another secret: the URL's parts come out before the token, so neither is left (CodeRabbit)", async () => {
    const T = "bearer-123", HUB = `https://hub.example/mcp?access_token=${T}&key=query-secret-77`;
    for (const raw of [new TypeError(`fetch failed for ${HUB}`), new StreamableHTTPError(503, `no route for ${HUB}`)]) {
      const at = await hubFirstContact(failing(raw), HUB, T);
      expect(at.why).not.toContain("query-secret"); expect(at.why).not.toContain(T); expect(at.why).not.toMatch(/key=|access_token=/);
      const said = hubFailure(raw, T, HUB).message;
      expect(said).not.toContain("query-secret"); expect(said).not.toContain(T);
    }
  });

  it("a hub URL's query and fragment never reach the reason when the hub echoes the URL, before the cut or past it", async () => {
    const HUB = "https://hub.example/mcp?key=query-secret-77#frag-secret-88";
    const sent = "https://hub.example/mcp?key=query-secret-77";
    for (const raw of [new StreamableHTTPError(503, `Error POSTing to endpoint: no route for ${sent}`), new TypeError(`fetch failed for ${HUB}`),
      new McpError(ErrorCode.InvalidRequest, `unknown path /mcp?key=query-secret-77`), new TypeError(`fetch failed: ${"x".repeat(270)} ${sent}`)]) {
      const at = await hubFirstContact(failing(raw), HUB, "tok");
      expect(at.why).not.toContain("query-secret"); expect(at.why).not.toContain("frag-secret"); expect(at.why).not.toMatch(/key=/);
    }
    const shown = await hubFirstContact(failing(new StreamableHTTPError(503, `no route for ${sent}`)), HUB, "tok");
    expect(shown).toEqual({ result: "unreachable", why: "Streamable HTTP error: no route for https://hub.example/mcp (query and fragment hidden)" });
    // A URL with neither leaves the words as they are.
    expect(await hubFirstContact(failing(new TypeError("fetch failed for https://hub.example/mcp")), "https://hub.example/mcp", "tok"))
      .toEqual({ result: "unreachable", why: "fetch failed for https://hub.example/mcp" });
  });

  it("a 200 marked JSON that isn't JSON, or isn't an MCP message, answered: unexpected, with a fixed reason that quotes none of the body", async () => {
    const T = "tok-secret-123";
    const HUB = "https://hub.invented.example/mcp";
    // As the SDK's transport meets them: the body's own parse (V8 quotes its start), and its check of the message's shape.
    const parsed = await new Response(`${T} is not json`, { headers: { "content-type": "application/json" } }).json().catch((e: unknown) => e);
    const shaped = (() => { try { JSONRPCMessageSchema.parse({ ok: true, jsonrpc: T }); return null; } catch (e) { return e; } })();
    expect(parsed).toBeInstanceOf(SyntaxError); expect(String((parsed as Error).message)).toContain("tok-secret"); expect(shaped).toBeInstanceOf(Error);
    const listing = (raw: unknown): HubConnect => async (_url, token) => ({ offers: async () => { throw hubFailure(raw, token); }, end: async () => {} } as unknown as HubSession);
    for (const raw of [parsed, shaped]) {
      expect(hubFailure(raw, T).message).not.toContain("tok-secret");
      for (const contact of [failing(raw), listing(raw)]) {
        expect(await hubFirstContact(contact, HUB, T)).toEqual({ result: "unexpected", why: "it answered, but not with MCP (its answer, sent as JSON, isn't an MCP message)" });
      }
    }
  });

  it("an answer offering rig_team is a hub; one without it is unexpected", async () => {
    expect(await hubFirstContact(answering(true), "https://hub.example/mcp", "tok")).toEqual({ result: "hub", why: "" });
    expect(await hubFirstContact(answering(false), "https://hub.example/mcp", "tok")).toEqual({ result: "unexpected", why: "it doesn't offer rig_team" });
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

  it("save and warn: whatever the first contact found, the binding is saved, and anything but a hub's answer comes back as firstContact", async () => {
    behave = failing(new StreamableHTTPError(404, "Not Found"));
    const odd = await post({ hubUrl: "https://hub.example/wrong" });
    expect(odd.status).toBe(201);
    expect(odd.data.firstContact).toEqual({ result: "unexpected", why: "it answered 404" });
    expect(odd.data).not.toHaveProperty("token");
    expect(JSON.stringify(odd.data)).not.toContain("tok-9");
    expect(bound()).toBe(1);
    db.prepare("DELETE FROM network_bindings").run();
    behave = failing(new StreamableHTTPError(401, "Unauthorized"));
    const refusedToken = await post({ hubUrl: "https://hub.example/mcp" });
    expect(refusedToken.status).toBe(201);
    expect(refusedToken.data.firstContact).toEqual({ result: "refused", why: "it refused this token" });
    expect(bound()).toBe(1);
    db.prepare("DELETE FROM network_bindings").run();
    behave = failing(new TypeError("fetch failed"));
    const later = await post({ hubUrl: "https://hub.example/mcp" });
    expect(later.status).toBe(201);
    expect(later.data.firstContact).toEqual({ result: "unreachable", why: "fetch failed" });
    expect(bound()).toBe(1);
    db.prepare("DELETE FROM network_bindings").run();
    db.prepare("DELETE FROM network_bindings").run();
    behave = failing(new McpError(ErrorCode.InvalidRequest, "bad credential tok-9"));
    const echoed = await post({ hubUrl: "https://hub.example/mcp" });
    expect(echoed.status).toBe(201);
    expect(JSON.stringify(echoed.data)).not.toContain("tok-9");
    expect(echoed.data.firstContact).toEqual({ result: "unexpected", why: "it answered with an MCP error: bad credential [token removed]" });
    db.prepare("DELETE FROM network_bindings").run();
    behave = answering(true);
    const hub = await post({ hubUrl: "https://hub.example/mcp" });
    expect(hub.status).toBe(201);
    expect(hub.data).not.toHaveProperty("firstContact");
    expect(bound()).toBe(1);
  });
});
