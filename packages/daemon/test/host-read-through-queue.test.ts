// A paired machine's queue through the `?host=` read-through.
//
// A browser on one machine lists the selected paired seat's queue with the ordinary filters and page marker, and reads one of
// its rows, without leaving the machine the person operates. An unreachable host reads as unavailable, never as an
// empty queue; an action on a listed row keeps its host (the mission-control forward); the queue's other single-segment
// GETs, deeper queue reads and every write stay refused.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { READ_THROUGH_ALLOWLIST, READ_THROUGH_EXCLUDED, hostReadThrough, isReadThroughPath } from "../src/domain/hosts/read-through.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";

const REGISTRY: HostRegistry = { hosts: [{ id: "paired-1", transport: "http", url: "http://paired-1:7433", bearer_env: "PAIRED_TOKEN" }] };
const ROW = { qitemId: "qitem-remote-1", destinationSession: "dev-impl@team", sourceSession: "lead@team", state: "pending", body: "Remote work" };

interface Call { url: string; method: string; body?: string; session: string | null }

function makeApp(origin: (url: URL, init?: RequestInit) => Response) {
  const calls: Call[] = [];
  const localHits: string[] = [];
  const localActs: unknown[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET", session: new Headers(init?.headers).get("X-OpenRig-Session"), ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    return origin(new URL(String(input)), init);
  }) as typeof fetch;
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (key: string, value: unknown) => void;
    set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
    set("remoteFetchImpl", fakeFetch);
    set("missionControlWriteContract", { act: async (req: unknown) => { localActs.push(req); return { ok: true, actionId: "local" }; } });
    set("eventBus", { emit: () => {} });
    await next();
  });
  app.use("/api/*", hostReadThrough());
  app.get("/api/queue/list", (c) => { localHits.push(c.req.url); return c.json([]); });
  app.get("/api/queue/:qitemId", (c) => { localHits.push(c.req.url); return c.json({ error: "local" }, 404); });
  app.route("/api/mission-control", missionControlRoutes({ bearerToken: null }));
  return { app, calls, localHits, localActs };
}

const listOrigin = () => new Response(JSON.stringify([ROW]), {
  status: 200,
  headers: { "Content-Type": "application/json", "X-OpenRig-Limit": "1", "X-OpenRig-Truncated": "1", "X-Other": "kept-at-origin" },
});

beforeEach(() => { vi.stubEnv("PAIRED_TOKEN", "paired-token"); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("a paired seat's queue list", () => {
  it("forwards the ordinary filters and page size, drops the host, and returns the origin's rows and page marker", async () => {
    const { app, calls, localHits } = makeApp(listOrigin);
    const res = await app.request("/api/queue/list?host=paired-1&destinationSession=dev-impl%40team&state=pending,blocked&tag=a&tag=b&limit=1&sort=updated");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([ROW]);
    expect(res.headers.get("X-OpenRig-Limit")).toBe("1");
    expect(res.headers.get("X-OpenRig-Truncated")).toBe("1");
    expect(res.headers.get("X-Other")).toBeNull(); // only the named page marker crosses
    expect(localHits).toEqual([]);
    expect(calls).toHaveLength(1);
    const forwarded = new URL(calls[0]!.url);
    expect(`${forwarded.origin}${forwarded.pathname}`).toBe("http://paired-1:7433/api/queue/list");
    expect(forwarded.searchParams.has("host")).toBe(false);
    expect(forwarded.searchParams.get("destinationSession")).toBe("dev-impl@team");
    expect(forwarded.searchParams.get("state")).toBe("pending,blocked");
    expect(forwarded.searchParams.getAll("tag")).toEqual(["a", "b"]);
    expect(forwarded.searchParams.get("limit")).toBe("1");
    expect(forwarded.searchParams.get("sort")).toBe("updated");
    // No seat identity rides the forward, so the paired machine never counts this read as its seat checking in.
    expect(calls[0]!.session).toBeNull();
  });

  it("an unreachable host reads as unavailable, never as an empty queue", async () => {
    const { app, localHits } = makeApp(() => { throw new TypeError("fetch failed: ECONNREFUSED"); });
    const res = await app.request("/api/queue/list?host=paired-1&destinationSession=dev-impl%40team");
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toMatchObject({ error: "remote_read_failed", hostId: "paired-1", failureClass: "unreachable" });
    expect(Array.isArray(body)).toBe(false);
    expect(localHits).toEqual([]); // the local queue is never shown in its place
  });

  it("an unknown host is refused before any dial", async () => {
    const { app, calls } = makeApp(listOrigin);
    const res = await app.request("/api/queue/list?host=not-paired");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_read_failed", failureClass: "unknown-host" });
    expect(calls).toEqual([]);
  });

  it("the local list is unchanged without a host", async () => {
    const { app, calls, localHits } = makeApp(listOrigin);
    expect((await app.request("/api/queue/list?destinationSession=x")).status).toBe(200);
    expect(localHits).toHaveLength(1);
    expect(calls).toEqual([]);
  });
});

describe("one row of a paired seat's queue", () => {
  it("forwards the row read and returns the origin's answer, its 404 included", async () => {
    const detail = { ...ROW, decisionRevision: "rev-7" };
    const { app, calls, localHits } = makeApp((url) => url.pathname.endsWith("/qitem-remote-1")
      ? new Response(JSON.stringify(detail), { status: 200, headers: { "Content-Type": "application/json" } })
      : new Response(JSON.stringify({ error: "qitem_not_found" }), { status: 404, headers: { "Content-Type": "application/json" } }));
    const res = await app.request("/api/queue/qitem-remote-1?host=paired-1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(detail);
    const missing = await app.request("/api/queue/qitem-gone?host=paired-1");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "qitem_not_found" });
    expect(calls.map((call) => call.url)).toEqual(["http://paired-1:7433/api/queue/qitem-remote-1", "http://paired-1:7433/api/queue/qitem-gone"]);
    expect(localHits).toEqual([]);
  });
});

it("forwards a paired host's scoped commit-transition read unchanged", async () => {
  const commit = "a".repeat(40);
  const result = { rig: "team", targetRepo: "app", tag: "review", commit, limit: 2, truncated: false, matches: [] };
  const { app, calls, localHits } = makeApp(() => Response.json(result));
  const query = `rig=team&targetRepo=app&tag=review&commit=${commit}&limit=2`;
  const response = await app.request(`/api/queue/commit-transitions?host=paired-1&${query}`);

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(result);
  expect(calls).toEqual([{ url: `http://paired-1:7433/api/queue/commit-transitions?${query}`, method: "GET", session: null }]);
  expect(localHits).toEqual([]);
});

it("forwards a paired host's medians (/usual) unchanged, and this machine's own stay local", async () => {
  const usual = { since: "2026-12-15T00:00:00.000Z", days: 7, minSamples: 5, agents: [{ agent: "dev-impl@team", pickupMs: 60000, pickupN: 6, finishMs: null, finishN: 2 }], teams: [] };
  const { app, calls, localHits } = makeApp(() => Response.json(usual));
  const response = await app.request("/api/queue/usual?host=paired-1");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(usual);
  expect(calls).toEqual([{ url: "http://paired-1:7433/api/queue/usual", method: "GET", session: null }]);
  expect(localHits).toEqual([]);
  await app.request("/api/queue/usual");
  expect(calls).toHaveLength(1);
});

describe("an action on a listed row keeps its host", () => {
  it("the row listed from the paired host is acted on there, and nothing is written here", async () => {
    const { app, calls, localActs } = makeApp((url) => url.pathname === "/api/queue/list"
      ? listOrigin()
      : new Response(JSON.stringify({ ok: true, actionId: "origin-act" }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const listed = (await (await app.request("/api/queue/list?host=paired-1&destinationSession=dev-impl%40team")).json()) as Array<{ qitemId: string }>;
    const res = await app.request("/api/mission-control/action", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "person@primary" },
      body: JSON.stringify({ verb: "resolve", qitemId: listed[0]!.qitemId, actorSession: "person@primary", hostId: "paired-1" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, actionId: "origin-act" });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET http://paired-1:7433/api/queue/list?destinationSession=dev-impl%40team",
      "POST http://paired-1:7433/api/mission-control/action",
    ]);
    expect(JSON.parse(calls[1]!.body!)).toMatchObject({ verb: "resolve", qitemId: "qitem-remote-1" });
    expect(localActs).toEqual([]);
  });
});

describe("what stays refused", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("%s with a host is never forwarded", async (method) => {
    const { app, calls } = makeApp(listOrigin);
    const res = await app.request("/api/queue/list?host=paired-1", { method });
    expect(res.status).toBe(405);
    expect(await res.json()).toMatchObject({ error: "cross_host_write_refused", hostId: "paired-1" });
    expect(calls).toEqual([]);
  });

  it.each([
    ...READ_THROUGH_EXCLUDED.filter((path) => path !== "/api/queue/attention-aggregate"),
    "/api/queue/qitem-remote-1/transitions",
    "/api/queue/qitem-remote-1/lineage",
    "/api/queue/by-sender/qitem-remote-1",
    "/api/queue/inbox/list",
    "/api/queue/outbox/list",
    "/api/queue/pull/staged",
  ])("GET %s with a host is refused and never forwarded", async (path) => {
    const { app, calls } = makeApp(listOrigin);
    const res = await app.request(`${path}?host=paired-1`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "read_through_path_not_allowed", hostId: "paired-1", path });
    expect(calls).toEqual([]);
  });

  // The row pattern's `:qitemId` matches any one segment, so every other single-segment GET the queue router serves must
  // be explicitly allowlisted or excluded. Read from the router's source, so a new
  // queue GET can't start forwarding without a decision here.
  it("every single-segment queue GET is either allowlisted or excluded, and every exclusion is a real route", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/routes/queue.ts"), "utf8");
    const check = (text: string) => {
      const literals = [...text.matchAll(/\bapp\s*\.\s*get\s*\(\s*(["'\x60])\/([^/"'\x60]+)\1/g)].map((match) => "/api/queue/" + match[2]);
      expect(literals.length).toBeGreaterThan(5);
      const allowed = READ_THROUGH_ALLOWLIST.filter((pattern) => pattern.startsWith("/api/queue/"));
      for (const path of literals) {
        expect([...allowed, ...READ_THROUGH_EXCLUDED], path).toContain(path);
        expect(isReadThroughPath(path), path).toBe((allowed as readonly string[]).includes(path));
      }
      for (const path of READ_THROUGH_EXCLUDED) expect(literals, path).toContain(path);
    };
    check(source);
    for (const declaration of [
      'app.get("/future.queue", handler);',
      "app.get('/future.queue', handler);",
      "app . get (\x60/future.queue\x60, handler);",
    ]) {
      expect(() => check(source + "\n" + declaration)).toThrow("/api/queue/future.queue");
    }
  });
});
