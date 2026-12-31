// One network agent's requests with anyone (asked of it, asked by it, its questions to its person), read through an enrolled account for
// Studio's view of that agent: the daemon's real routes against a fake account that answers the way the account's connector route does.
// The installation key goes only to the enrolled site; the agent is named by its connection id; an account that doesn't offer the read,
// can't be reached in time, or refuses the key reads as none available, never an error. The counterpart of network-messages.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { AccountFetch } from "../src/domain/network/network-installations.js";
import { networkRoutes } from "../src/routes/network.js";
import { networkRequestsRoutes } from "../src/routes/network-requests.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const KEY = `oik1_cust_inst-1_${"k".repeat(43)}`;
const AGENT = `con${"a".repeat(26)}`;
const OTHER = `con${"b".repeat(26)}`;
// One side field for field as the account's connector sends it: its seat, address and names, never a connection id. A person's own side
// (sender) carries only the person's name.
const side = (seat: string, extra: Record<string, unknown> = {}) => ({ seat, address: seat, name: seat, app: "claude-code", kind: null, ...extra });
const PERSON = { name: null, display: "Ada", app: null, kind: null, sender: true };
const REQUESTS = [
  { ref: "ref-2", created_at: "2026-12-19T08:04:00.000Z", updated_at: "2026-12-19T08:06:00.000Z", claimed_at: "2026-12-19T08:05:00.000Z", state: "answered", reason: null,
    from: side("helper-one@team@host-a", { display: "Helper One" }), to: side("helper-two@team@host-b", { person: "Ada" }),
    request: { text: "Can you check the menu?", truncated: false }, summary: "Check the menu", answer: { text: "Menu checked.", truncated: false, at: "2026-12-19T08:06:00.000Z" } },
  { ref: "ref-1", created_at: "2026-12-19T08:01:00.000Z", updated_at: "2026-12-19T08:02:00.000Z", state: "open", reason: null,
    from: side("helper-one@team@host-a"), to: PERSON, request: { text: "Which folder are the notes in?", truncated: true }, answer: null, question: true },
];

class FakeAccount {
  readonly reads: Array<{ url: URL; auth: string | undefined; redirect: string }> = [];
  /** How the requests route answers: the default reads REQUESTS; a status alone answers that status. */
  mode: "ok" | "older" | "no_such_agent" | "not_enrolled" | "ended" | "down" | "stall" = "ok";
  /** The `next` a good page answers with, when set (the account's cursor format is its own). */
  next: unknown = undefined;
  /** The requests a good page answers with, when set (anything, as the account might send it). */
  page: unknown = undefined;
  readonly fetch: AccountFetch = async (url, init) => {
    const u = new URL(url);
    const reply = (status: number, json: unknown) => ({ status, json: async () => json });
    if (u.pathname === "/api/connector/enroll" && init.method === "POST") {
      return reply(200, { installation: { id: "inst-1", name: "lab" }, key: KEY, network: { id: "net-one", handle: "team", label: "The team" } });
    }
    if (u.pathname === "/api/connector/requests" && init.method === "GET") {
      this.reads.push({ url: u, auth: init.headers.Authorization, redirect: init.redirect });
      if (this.mode === "down") throw new Error("connect ECONNREFUSED");
      if (this.mode === "stall") await new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
      if (this.mode === "older") return { status: 404, json: async () => { throw new SyntaxError("Unexpected token <"); } };
      if (this.mode === "no_such_agent") return reply(404, { error: "no_such_agent", message: "There's no such agent on this network." });
      if (this.mode === "not_enrolled") return reply(401, { error: "not_enrolled", message: "This rig isn't connected to the account any more." });
      if (this.mode === "ended") return reply(403, { error: "ended", message: "This rig isn't connected to the account any more." });
      const limit = Number(u.searchParams.get("limit"));
      if (this.page !== undefined) return reply(200, { requests: this.page, next: this.next ?? null });
      if (this.next !== undefined) return reply(200, { requests: REQUESTS.slice(0, limit), next: this.next });
      return reply(200, { requests: REQUESTS.slice(0, limit), next: limit < REQUESTS.length ? "k1766131260000.7" : null });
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
  home = mkdtempSync(join(tmpdir(), "openrig-network-requests-"));
  account = new FakeAccount();
  app = new Hono();
  app.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
  app.route("/api/network/requests", networkRequestsRoutes({ bearerToken: BEARER, home, accountFetch: account.fetch, selfHostId: () => hostId, accountTimeoutMs: 300 }));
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
  const res = await app.request(`/api/network/requests?${new URLSearchParams(query)}`, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
  return { status: res.status, data: await res.json() as Record<string, any> };
};

describe("an agent's requests with anyone, through the enrolled account", () => {
  it("reads them with the installation key, by the agent's connection id, and answers names and the kept facts only", async () => {
    const enrolled = await enroll();
    const r = await read({ connection: AGENT });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ enrollment: enrolled.id, network: { id: "net-one", handle: "team" }, available: true, reason: null, next: null });
    expect(r.data.requests.map((q: any) => [q.ref, q.state, q.request?.text, q.answer?.text ?? null])).toEqual([
      ["ref-2", "answered", "Can you check the menu?", "Menu checked."], ["ref-1", "open", "Which folder are the notes in?", null]]);
    expect(r.data.requests[0]).toEqual({ ref: "ref-2", created_at: "2026-12-19T08:04:00.000Z", updated_at: "2026-12-19T08:06:00.000Z", claimed_at: "2026-12-19T08:05:00.000Z",
      state: "answered", reason: null, from: { name: "helper-one@team@host-a", display: "Helper One", seat: "helper-one@team@host-a", address: "helper-one@team@host-a", app: "claude-code", kind: null },
      to: { name: "helper-two@team@host-b", seat: "helper-two@team@host-b", address: "helper-two@team@host-b", app: "claude-code", kind: null, person: "Ada" },
      request: { text: "Can you check the menu?", truncated: false }, summary: "Check the menu", answer: { text: "Menu checked.", truncated: false, at: "2026-12-19T08:06:00.000Z" } });
    // A person's own side: their name only, marked as the person's.
    expect(r.data.requests[1].to).toEqual({ name: null, display: "Ada", app: null, kind: null, sender: true });
    expect(r.data.requests[1]).toMatchObject({ question: true, answer: null, request: { truncated: true } });
    expect(JSON.stringify(r.data)).not.toContain(OTHER);
    expect(JSON.stringify(r.data)).not.toContain(KEY);
    const [call] = account.reads;
    expect(call.url.origin).toBe("https://account.example");
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ instance: "host-a", connection: AGENT, limit: "20" });
    expect(call.auth).toBe(`Bearer ${KEY}`);
    expect(call.redirect).toBe("error");
  });

  it("keeps only the facts the account's contract has, bounded: never a field it doesn't name, nor a connection id in one", async () => {
    await enroll();
    account.page = [{ ...REQUESTS[0], id: "qitem-x", from_connection: OTHER, mine: true, chat: "https://chat.example/x",
      from: { ...REQUESTS[0].from, connection: OTHER }, request: { text: "x".repeat(16_001), truncated: false },
      follow: { state: "answered", reason: null, at: "2026-12-19T08:07:00.000Z", to: side("helper-three@team@host-c"), answer: { text: "Booked.", truncated: false }, to_connection: OTHER },
      outside: { address: "outside:lnkexample", direction: "in", name: "A contact", network: "Their team", agent: "their-agent", id: "lnkexample" }, erased: true }];
    const r = await read({ connection: AGENT });
    const [q] = r.data.requests;
    expect(Object.keys(q).sort()).toEqual(["answer", "claimed_at", "created_at", "erased", "follow", "from", "outside", "reason", "ref", "request", "state", "summary", "to", "updated_at"]);
    expect(q.request).toEqual({ text: "x".repeat(16_000), truncated: true });
    expect(q.follow).toEqual({ state: "answered", reason: null, at: "2026-12-19T08:07:00.000Z", to: { name: "helper-three@team@host-c", seat: "helper-three@team@host-c", address: "helper-three@team@host-c", app: "claude-code", kind: null },
      answer: { text: "Booked.", truncated: false } });
    expect(q.outside).toEqual({ address: "outside:lnkexample", direction: "in", name: "A contact", network: "Their team", agent: "their-agent" });
    expect(q.erased).toBe(true);
    expect(JSON.stringify(r.data)).not.toContain(OTHER);
    // A follow out of reach is just that.
    account.page = [{ ...REQUESTS[0], follow: { out: true, to_connection: OTHER } }];
    expect((await read({ connection: AGENT })).data.requests[0].follow).toEqual({ out: true });
  });

  it("pages with limit and before, and passes on only a cursor the account could have given", async () => {
    await enroll();
    const first = await read({ connection: AGENT, limit: "1" });
    expect(first.data.requests.map((q: any) => q.ref)).toEqual(["ref-2"]);
    expect(first.data.next).toBe("k1766131260000.7");
    await read({ connection: AGENT, limit: "1", before: first.data.next });
    expect(account.reads[1].url.searchParams.get("before")).toBe("k1766131260000.7");
  });

  // A page with requests Core can't read keeps the readable ones and is marked partial: never the whole history, nor an empty one.
  const page = async (requests: unknown, next: unknown = null, limit = "20") => {
    account.page = requests; account.next = next;
    return (await read({ connection: AGENT, limit })).data;
  };

  it("partial: a request without a ref or a creation time is left out, never given one, and the page says so", async () => {
    await enroll();
    for (const bad of [{ ...REQUESTS[1], ref: "" }, { ...REQUESTS[1], created_at: "not a time" }, { created_at: "2026-12-19T08:00:00Z" }, null]) {
      const mixed = await page([REQUESTS[0], bad]);
      expect(mixed, JSON.stringify(bad)).toMatchObject({ available: true, reason: null, partial: "unreadable" });
      expect(mixed.requests.map((q: any) => q.ref)).toEqual(["ref-2"]);
    }
    expect(await page([{ ref: "x" }])).toMatchObject({ available: true, reason: null, requests: [], next: null, partial: "unreadable" });
    const last = await page([REQUESTS[0], { ref: "x" }], null);
    expect([last.next, last.nextUnreadable, last.partial]).toEqual([null, undefined, "unreadable"]);
  });

  it("partial: more requests than the limit keep the first ones and mark the page over_limit; exactly the limit is whole", async () => {
    await enroll();
    const over = await page([...REQUESTS, { ...REQUESTS[1], ref: "ref-0" }], null, "2");
    expect([over.requests.map((q: any) => q.ref), over.next, over.partial]).toEqual([["ref-2", "ref-1"], null, "over_limit"]);
    expect((await page(REQUESTS, null, "2")).partial).toBeUndefined();
  });

  it("a valid empty page is read and empty; an answer that isn't a page is unexpected; an unreadable next is can't-tell", async () => {
    await enroll();
    const empty = await page([]);
    expect(empty).toMatchObject({ available: true, reason: null, requests: [], next: null });
    expect([empty.partial, empty.nextUnreadable]).toEqual([undefined, undefined]);
    expect(await page({ not: "a list" })).toMatchObject({ available: false, reason: "unexpected", requests: [] });
    for (const unreadable of ["x".repeat(65), "has space", 42, ""]) {
      const r = await page(REQUESTS, unreadable);
      expect([r.next, r.nextUnreadable], JSON.stringify(unreadable)).toEqual([null, true]);
    }
  });

  it("refuses what isn't a connection id, a cursor or a bound, before anything is sent", async () => {
    await enroll();
    for (const [query, code] of [
      [{ connection: "helper-one@rig" }, "invalid_connection"], [{}, "invalid_connection"], [{ connection: "con has spaces" }, "invalid_connection"],
      [{ connection: AGENT, before: "x".repeat(65) }, "invalid_cursor"], [{ connection: AGENT, before: "has space" }, "invalid_cursor"],
      [{ connection: AGENT, limit: "0" }, "invalid_limit"], [{ connection: AGENT, limit: "51" }, "invalid_limit"], [{ connection: AGENT, limit: "2.5" }, "invalid_limit"],
    ] as Array<[Record<string, string>, string]>) {
      const r = await read(query);
      expect([r.status, r.data.error], JSON.stringify(query)).toEqual([400, code]);
    }
    expect((await read({ connection: AGENT, limit: "0" })).data.message).toBe("Ask for 1 to 50 requests.");
    expect(account.reads).toHaveLength(0);
  });

  it("an older account (404 with no answer), a refused key and an account out of reach read as none available, never an error", async () => {
    await enroll();
    for (const [mode, reason] of [["older", "not_offered"], ["not_enrolled", "not_enrolled"], ["ended", "ended"], ["down", "unavailable"], ["stall", "unavailable"]] as const) {
      account.mode = mode;
      const r = await read({ connection: AGENT });
      expect([r.status, r.data.available, r.data.reason, r.data.requests], mode).toEqual([200, false, reason, []]);
    }
    account.mode = "no_such_agent";
    const none = await read({ connection: AGENT });
    expect([none.status, none.data.available, none.data.reason, none.data.requests]).toEqual([200, true, "no_such_agent", []]);
    // Unnamed, the agent may be on another network than this enrollment's: can't-tell, never read as none.
    const unnamed = await readUnnamed({ connection: AGENT });
    expect([unnamed.status, unnamed.data.available, unnamed.data.reason]).toEqual([200, false, "no_such_agent_unnamed"]);
  });

  it("needs the operator bearer, an enrollment, a known network, and the daemon's host id", async () => {
    expect((await read({ connection: AGENT }, null)).status).toBe(401);
    const notEnrolled = await read({ connection: AGENT });
    expect([notEnrolled.status, notEnrolled.data.error]).toEqual([404, "not_enrolled"]);
    expect(notEnrolled.data.message).toBe("This daemon isn't enrolled in an account, so it has no network requests to read.");
    await enroll();
    const unknown = await read({ connection: AGENT, network: "net-two" });
    expect([unknown.status, unknown.data.error]).toEqual([404, "network_not_found"]);
    hostId = null;
    const r = await read({ connection: AGENT });
    expect([r.status, r.data.error]).toEqual([503, "instance_unknown"]);
    expect(account.reads).toHaveLength(0);
  });
});
