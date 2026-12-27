// One network agent's direct messages, read through an enrolled account for Studio's view of that agent: the daemon's
// real routes against a fake account that answers the way the account's connector routes do. The installation key goes
// only to the enrolled site; the agent is named by its connection id; an account that doesn't offer the read, can't be
// reached in time, or refuses the key reads as none available, never an error.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { messageSide, type AccountFetch } from "../src/domain/network/network-installations.js";
import { networkRoutes } from "../src/routes/network.js";
import { networkMessagesRoutes } from "../src/routes/network-messages.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const KEY = `oik1_cust_inst-1_${"k".repeat(43)}`;
const AGENT = `con${"a".repeat(26)}`;
const OTHER = `con${"b".repeat(26)}`;
// One side field for field as the account's connector sends it: its seat and names, never an address field and never a connection id.
const side = (name: string, extra: Record<string, unknown> = {}, seat = `${name}@n-team01`) => ({ seat, name, app: "claude-code", kind: null, ...extra });
const MESSAGES = [
  { id: "msg-2", at: "2026-12-19T08:04:00.000Z", from: side("helper-two", { display: "Helper Two", person: "Ada" }, "helper-two@team@host-b"), to: side("helper-one"), text: { text: "Pasta works.", truncated: false } },
  { id: "msg-1", at: "2026-12-19T08:03:00.000Z", from: side("helper-one"), to: side("helper-two"), text: { text: "Pasta or soup?", truncated: false }, thread: "lunch" },
];

class FakeAccount {
  readonly reads: Array<{ url: URL; auth: string | undefined; redirect: string }> = [];
  /** How the messages route answers: the default reads MESSAGES; a status alone answers that status. */
  mode: "ok" | "older" | "no_such_agent" | "not_enrolled" | "ended" | "down" | "stall" | "garbled" = "ok";
  /** The `next` a good page answers with, when set (the account's cursor format is its own). */
  next: unknown = undefined;
  /** The messages a good page answers with, when set (anything, as the account might send it). */
  page: unknown = undefined;
  readonly fetch: AccountFetch = async (url, init) => {
    const u = new URL(url);
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    if (u.pathname === "/api/connector/enroll" && init.method === "POST") {
      return reply(200, { installation: { id: "inst-1", name: "lab" }, key: KEY, network: { id: "net-one", handle: "team", label: "The team" } });
    }
    if (u.pathname === "/api/connector/messages" && init.method === "GET") {
      this.reads.push({ url: u, auth: init.headers.Authorization, redirect: init.redirect });
      if (this.mode === "down") throw new Error("connect ECONNREFUSED");
      if (this.mode === "stall") await new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
      if (this.mode === "older") return { status: 404, json: async () => { throw new SyntaxError("Unexpected token <"); } };
      if (this.mode === "no_such_agent") return reply(404, { error: "no_such_agent", message: "There's no such agent on this network." });
      if (this.mode === "not_enrolled") return reply(401, { error: "not_enrolled", message: "This rig isn't connected to the account any more." });
      if (this.mode === "ended") return reply(403, { error: "ended", message: "This rig isn't connected to the account any more." });
      if (this.mode === "garbled") return reply(200, { messages: [{ id: "x" }, { at: "2026-12-19T08:00:00Z" }, { id: "y", at: "not a time" }, MESSAGES[0]], next: "drop table" });
      const limit = Number(u.searchParams.get("limit"));
      if (this.page !== undefined) return reply(200, { messages: this.page, next: this.next ?? null });
      if (this.next !== undefined) return reply(200, { messages: MESSAGES.slice(0, limit), next: this.next });
      return reply(200, { messages: MESSAGES.slice(0, limit), next: limit < MESSAGES.length ? "m1766131380000.7" : null });
    }
    return reply(404, { error: "not_found" });
  };
}

let db: Database.Database;
let home: string;
let account: FakeAccount;
let app: Hono;
let hostId: string | null;
const BEARER = "test-operator-bearer";
beforeEach(() => {
  hostId = "host-a";
  db = cloneAllMigrationsTestDb();
  const rigs = new RigRepository(db);
  home = mkdtempSync(join(tmpdir(), "openrig-network-messages-"));
  account = new FakeAccount();
  app = new Hono();
  app.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
  app.route("/api/network/messages", networkMessagesRoutes({ bearerToken: BEARER, home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 300 }));
  app.route("/api/network", networkRoutes({ home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 1000, osDisplayName: async () => null }));
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

const enroll = async (site = "https://account.example") => {
  const res = await app.request("/api/network/installations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "ec1.good", site }) });
  expect(res.status).toBe(201);
  return await res.json() as { id: string };
};
// Each read names its network (Studio always does); readUnnamed leaves it out.
const read = async (query: Record<string, string>, bearer: string | null = BEARER) => readUnnamed({ network: "net-one", ...query }, bearer);
const readUnnamed = async (query: Record<string, string>, bearer: string | null = BEARER) => {
  const res = await app.request(`/api/network/messages?${new URLSearchParams(query)}`, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
  return { status: res.status, data: await res.json() as Record<string, any> };
};

describe("an agent's direct messages, through the enrolled account", () => {
  it("reads them with the installation key, by the agent's connection id, and answers names only", async () => {
    const enrolled = await enroll();
    const r = await read({ connection: AGENT });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ enrollment: enrolled.id, network: { id: "net-one", handle: "team" }, available: true, reason: null, next: null });
    expect(r.data.messages.map((m: any) => [m.from.name, m.to.name, m.text.text])).toEqual([["helper-two", "helper-one", "Pasta works."], ["helper-one", "helper-two", "Pasta or soup?"]]);
    expect(r.data.messages[0].from).toEqual({ name: "helper-two", display: "Helper Two", seat: "helper-two@team@host-b", app: "claude-code", kind: null, person: "Ada" });
    // Core keeps no address grammar: a side's seat (and address, when the account sends one) pass through as given, and Studio's one
    // address rule decides what shows. A flat slug@n-<id> seat passes through unchanged.
    expect(r.data.messages[0].to).toMatchObject({ seat: "helper-one@n-team01" });
    expect(r.data.messages[0].to.address).toBeUndefined();
    expect(r.data.messages[1].thread).toBe("lunch");
    expect(JSON.stringify(r.data)).not.toContain(OTHER);
    expect(JSON.stringify(r.data)).not.toContain(KEY);
    const [call] = account.reads;
    expect(call.url.origin).toBe("https://account.example");
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ instance: "host-a", connection: AGENT, limit: "20" });
    expect(call.auth).toBe(`Bearer ${KEY}`);
    expect(call.redirect).toBe("error");
  });

  it("passes a side's seat and address through as bounded strings, with no address grammar", () => {
    expect(messageSide({ seat: "helper-one@n-team01", name: "helper-one" })).toMatchObject({ seat: "helper-one@n-team01" });
    expect(messageSide({ seat: "helper-one@n-team01", name: "helper-one" }).address).toBeUndefined();
    expect(messageSide({ seat: "helper-one@n-team01", address: "helper-one@n-team01" })).toMatchObject({ seat: "helper-one@n-team01", address: "helper-one@n-team01" });
    expect(messageSide({ seat: "  helper-two@team@host-b ", address: "Helper-two@home@node-1" })).toMatchObject({ seat: "helper-two@team@host-b", address: "Helper-two@home@node-1" });
    // Bounded: longer than 200 characters, or not a string, or blank, is left out (never cut short into another name).
    const side = messageSide({ seat: "a".repeat(201), address: 42, name: "x" });
    expect(side.seat).toBeUndefined(); expect(side.address).toBeUndefined();
    expect(messageSide({ seat: "a".repeat(200) }).seat).toBe("a".repeat(200));
    expect(messageSide({ seat: "   " }).seat).toBeUndefined();
  });

  it("pages with limit and before, and passes on only a cursor the account could have given", async () => {
    await enroll();
    const first = await read({ connection: AGENT, limit: "1" });
    expect(first.data.messages.map((m: any) => m.id)).toEqual(["msg-2"]);
    expect(first.data.next).toBe("m1766131380000.7");
    await read({ connection: AGENT, limit: "1", before: first.data.next });
    expect(account.reads[1].url.searchParams.get("before")).toBe("m1766131380000.7");
    // A page with messages Core can't read (no id, no time): the readable one is kept, and the page says it's partial.
    account.mode = "garbled";
    const garbled = await read({ connection: AGENT });
    expect(garbled.data).toMatchObject({ available: true, reason: null, next: null, nextUnreadable: true, partial: "unreadable" });
    expect(garbled.data.messages.map((m: any) => m.id)).toEqual(["msg-2"]);
  });

  // A page with messages Core can't read keeps the readable ones and is marked partial: never the whole history, nor an empty one.
  const page = async (messages: unknown, next: unknown = null, limit = "20") => {
    account.page = messages; account.next = next;
    return (await read({ connection: AGENT, limit })).data;
  };

  it("partial: mixed readable and unreadable messages keep the readable ones, never given an id or time", async () => {
    await enroll();
    for (const bad of [{ at: "2026-12-19T08:00:00Z" }, { id: "x" }, { id: "y", at: "not a time" }, null]) {
      const mixed = await page([MESSAGES[0], bad, MESSAGES[1]]);
      expect(mixed, JSON.stringify(bad)).toMatchObject({ available: true, reason: null, partial: "unreadable" });
      expect(mixed.messages.map((m: any) => m.id)).toEqual(["msg-2", "msg-1"]);
    }
  });

  it("partial: none readable is read and partial, never 'no messages' or unexpected", async () => {
    await enroll();
    expect(await page([{ id: "x" }, { at: "2026-12-19T08:00:00Z" }])).toMatchObject({ available: true, reason: null, messages: [], next: null, partial: "unreadable" });
  });

  it("partial: a last page (next null) stays partial, never complete", async () => {
    await enroll();
    const last = await page([MESSAGES[0], { id: "x" }], null);
    expect([last.next, last.nextUnreadable, last.partial]).toEqual([null, undefined, "unreadable"]);
  });

  it("partial: a valid next stays the account's own; an unreadable one is can't-tell", async () => {
    await enroll();
    expect(await page([MESSAGES[0], { id: "x" }], "m1766131380000.7")).toMatchObject({ next: "m1766131380000.7", partial: "unreadable" });
    const lost = await page([MESSAGES[0], { id: "x" }], "has space");
    expect([lost.next, lost.nextUnreadable, lost.partial]).toEqual([null, true, "unreadable"]);
  });

  it("partial: more messages than the limit keep the first ones and mark the page over_limit; exactly the limit is whole", async () => {
    await enroll();
    const over = await page([...MESSAGES, { ...MESSAGES[1], id: "msg-0" }], null, "2");
    expect([over.messages.map((m: any) => m.id), over.next, over.partial]).toEqual([["msg-2", "msg-1"], null, "over_limit"]);
    expect((await page(MESSAGES, null, "2")).partial).toBeUndefined();
  });

  it("unchanged: a valid empty page is read and empty; an answer that isn't a page is unexpected", async () => {
    await enroll();
    const empty = await page([]);
    expect(empty).toMatchObject({ available: true, reason: null, messages: [], next: null });
    expect([empty.partial, empty.nextUnreadable]).toEqual([undefined, undefined]);
    expect(await page({ not: "a list" })).toMatchObject({ available: false, reason: "unexpected", messages: [] });
  });

  it("treats the cursor as opaque: any printable one round-trips unchanged; an unreadable next is can't-tell, never complete", async () => {
    await enroll();
    const other = "p2/opaque~Token_42=+|{}";
    account.next = other;
    const page = await read({ connection: AGENT, limit: "1" });
    expect([page.data.next, page.data.nextUnreadable]).toEqual([other, undefined]);
    await read({ connection: AGENT, limit: "1", before: page.data.next });
    expect(account.reads.at(-1)!.url.searchParams.get("before")).toBe(other);
    expect((await read({ connection: AGENT, before: "x".repeat(64) })).status).toBe(200);
    for (const unreadable of ["x".repeat(65), "has space", "tab\there", "caf\u00e9", 42, ""]) {
      account.next = unreadable;
      const r = await read({ connection: AGENT });
      expect([r.data.next, r.data.nextUnreadable], JSON.stringify(unreadable)).toEqual([null, true]);
    }
    // No older page: the account's next is null, or absent.
    account.next = null;
    const done = await read({ connection: AGENT });
    expect([done.data.next, done.data.nextUnreadable]).toEqual([null, undefined]);
    account.next = undefined;
    const last = await read({ connection: AGENT, limit: "50" });
    expect([last.data.next, last.data.nextUnreadable]).toEqual([null, undefined]);
  });

  it("refuses what isn't a connection id, a cursor or a bound, before anything is sent", async () => {
    await enroll();
    for (const [query, code] of [
      [{ connection: "helper-one@rig" }, "invalid_connection"], [{}, "invalid_connection"], [{ connection: "con has spaces" }, "invalid_connection"], [{ connection: "xcon_alex" }, "invalid_connection"],
      [{ connection: AGENT, before: "x".repeat(65) }, "invalid_cursor"], [{ connection: AGENT, before: "has space" }, "invalid_cursor"], [{ connection: AGENT, limit: "0" }, "invalid_limit"], [{ connection: AGENT, limit: "51" }, "invalid_limit"],
      [{ connection: AGENT, limit: "2.5" }, "invalid_limit"],
    ] as Array<[Record<string, string>, string]>) {
      const r = await read(query);
      expect([r.status, r.data.error], JSON.stringify(query)).toEqual([400, code]);
    }
    expect(account.reads).toHaveLength(0);
  });

  it("an older account (404 with no answer), a refused key and an account out of reach read as none available, never an error", async () => {
    await enroll();
    for (const [mode, reason] of [["older", "not_offered"], ["not_enrolled", "not_enrolled"], ["ended", "ended"], ["down", "unavailable"], ["stall", "unavailable"]] as const) {
      account.mode = mode;
      const r = await read({ connection: AGENT });
      expect([r.status, r.data.available, r.data.reason, r.data.messages], mode).toEqual([200, false, reason, []]);
    }
    account.mode = "no_such_agent";
    const none = await read({ connection: AGENT });
    expect([none.status, none.data.available, none.data.reason, none.data.messages]).toEqual([200, true, "no_such_agent", []]);
  });

  // With one enrollment an unnamed read goes through it. The account's no_such_agent is "none" only for the network that was named: on an
  // unnamed read it can't be told whether that was the agent's network, so it reads as can't-tell (available: false), never as read and empty.
  it("an unnamed read goes through the one enrollment; its no_such_agent is can't-tell, a named read's is read and empty", async () => {
    await enroll();
    const unnamed = await readUnnamed({ connection: AGENT });
    expect([unnamed.status, unnamed.data.network?.id, unnamed.data.available, unnamed.data.messages.length]).toEqual([200, "net-one", true, 2]);
    expect(account.reads).toHaveLength(1);
    const blank = await readUnnamed({ connection: AGENT, network: "  " });
    expect([blank.status, blank.data.available]).toEqual([200, true]);
    account.mode = "no_such_agent";
    const unnamedNone = await readUnnamed({ connection: AGENT });
    expect([unnamedNone.status, unnamedNone.data.available, unnamedNone.data.reason, unnamedNone.data.messages]).toEqual([200, false, "no_such_agent_unnamed", []]);
    const named = await read({ connection: AGENT, network: "net-one" });
    expect([named.status, named.data.available, named.data.reason, named.data.messages]).toEqual([200, true, "no_such_agent", []]);
    expect(account.reads).toHaveLength(4);
  });

  it("needs the operator bearer, an enrollment, and a named one when there are several", async () => {
    expect((await read({ connection: AGENT }, null)).status).toBe(401);
    const notEnrolled = await read({ connection: AGENT });
    expect([notEnrolled.status, notEnrolled.data.error]).toEqual([404, "not_enrolled"]);
    await enroll();
    expect((await read({ connection: AGENT, network: "net-one" })).data.available).toBe(true);
    const unknown = await read({ connection: AGENT, network: "net-two" });
    expect([unknown.status, unknown.data.error]).toEqual([404, "network_not_found"]);
  });

  // Core reads by the agent's current connection only. An exchange's recorded peer can be a former holder of a reused address, so a
  // local item id never names the agent: such a query is refused before anything is read, and the account is never asked.
  it("reads only by the agent's current connection: an item id never names it, even one whose exchange recorded a peer", async () => {
    const enrolled = await enroll();
    const at = "2026-12-19T08:00:00.000Z";
    db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, state, created_at, updated_at, installation_id)
      VALUES ('netb-here', 'node-x', 'helper-one@team', 'https://hub.example/mcp', 'helper-one@team@host-a', 'revoked', ?, ?, ?)`).run(at, at, enrolled.id);
    db.prepare(`INSERT INTO network_requests (local_qitem_id, binding_id, node_id, hub_url, hub_seat, peer, hub_qitem_id, body_sha256, created_at, peer_connection)
      VALUES ('qitem-20261219080000-aaaaaaaaaaaaaaaa', 'netb-here', 'node-x', 'https://hub.example/mcp', 'helper-one@team@host-a', 'helper-two@team@host-b', 'hub-a', 'sha', ?, ?)`).run(at, OTHER);
    const before = account.reads.length;
    const r = await read({ item: "qitem-20261219080000-aaaaaaaaaaaaaaaa" });
    expect([r.status, r.data.error]).toEqual([400, "invalid_connection"]);
    expect(account.reads).toHaveLength(before);
  });

  it("never sends without the daemon's host id", async () => {
    await enroll();
    hostId = null;
    const r = await read({ connection: AGENT });
    expect([r.status, r.data.error]).toEqual([503, "instance_unknown"]);
    expect(account.reads).toHaveLength(0);
  });
});
