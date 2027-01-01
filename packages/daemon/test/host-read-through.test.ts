// OPR.0.4.6.MH2 FR-2 + FR-7 — the single-host read-through edge.
//
// Pins the three arch rulings on the seam: P1 the NAMED closed allowlist +
// both refusal classes structured and NEVER forwarded; P2 strip-is-total +
// registry-validated-before-dial; P3 verbatim passthrough = status +
// content-type + body (the origin's own 404 IS the answer). Plus the FR-2
// zero-regression negative: absent/local host param reaches the existing
// handler with no forward attempted.

import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import {
  READ_THROUGH_ALLOWLIST,
  READ_THROUGH_RECORD_TIMEOUT_MS,
  READ_THROUGH_TIMEOUT_MS,
  hostReadThrough,
  isReadThroughPath,
} from "../src/domain/hosts/read-through.js";
import { remoteRawRequest } from "../src/domain/hosts/remote-daemon-http.js";
import type { HostRegistry, HttpHostEntry } from "../src/domain/hosts/hosts-registry-reader.js";

const REGISTRY: HostRegistry = {
  hosts: [
    { id: "vps-a", transport: "http", url: "http://vps-a:7433", bearer_env: "VPS_A_TOKEN" },
    { id: "vm-ssh", transport: "ssh", target: "vm.local" },
  ],
};

interface FetchCall {
  url: string;
  method: string;
  authorization: string | null;
}

function makeApp(opts: { fetchResponse?: () => Response; env?: Record<string, string>; terminalToken?: string | null } = {}) {
  const fetchCalls: FetchCall[] = [];
  const localHits: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    fetchCalls.push({
      url: String(input),
      method: init?.method ?? "GET",
      authorization: headers.get("authorization"),
    });
    return opts.fetchResponse
      ? opts.fetchResponse()
      : new Response(JSON.stringify({ rigs: ["remote-rig"] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
  }) as typeof fetch;

  // The bearer resolves from process.env inside the transport; the tests
  // that reach a dial set the env var themselves (and restore after).
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (key: string, value: unknown) => void;
    set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
    set("remoteFetchImpl", fakeFetch);
    if (opts.terminalToken !== undefined) set("terminalBearerToken", opts.terminalToken);
    await next();
  });
  app.use("/api/*", hostReadThrough());
  app.get("/api/rigs/summary", (c) => {
    localHits.push(c.req.path);
    return c.json({ rigs: ["local-rig"] });
  });
  app.get("/api/slices", (c) => {
    localHits.push(`${c.req.path}?${new URL(c.req.url).searchParams.toString()}`);
    return c.json({ slices: [] });
  });
  app.post("/api/slices/refresh", (c) => {
    localHits.push(c.req.path);
    return c.json({ refreshed: true });
  });
  app.get("/api/config", (c) => {
    localHits.push(c.req.path);
    return c.json({ config: true });
  });
  return { app, fetchCalls, localHits };
}

function withBearerEnv<T>(fn: () => Promise<T>): Promise<T> {
  process.env["VPS_A_TOKEN"] = "test-token";
  return fn().finally(() => {
    delete process.env["VPS_A_TOKEN"];
  });
}

describe("READ_THROUGH_ALLOWLIST matcher (arch P1 — the named closed set)", () => {
  it("matches every allowlisted screen read", () => {
    const positives = [
      "/api/files/roots", // a paired machine's shared folders
      "/api/files/list",
      "/api/files/read",
      "/api/files/versions", // a file's saved versions
      "/api/files/asset", // a file's raw bytes
      "/api/rigs/summary",
      "/api/rigs/factory-fleet/graph",
      "/api/rigs/factory-fleet/nodes",
      "/api/rigs/factory-fleet/nodes/orch-lead", // rev1-r2 B2 + arch Option A: the seat-detail leaf
      "/api/ps",
      "/api/ps/resources", // a paired machine's CPU, memory and storage
      "/api/slices",
      "/api/slices/mh2-view-remote-workspace",
      "/api/slices/mh2-view-remote-workspace/doc/PLAN.md",
      "/api/slices/mh2-view-remote-workspace/doc/proof/nested.md",
      "/api/missions/release-0.4.6",
      "/api/specs/library",
      "/api/specs/library/rig-spec-1/review",
      "/api/scopes/slice", // #3093 fleet Projects: a fleet slice's detail keeps its origin host
      "/api/scopes", // a fleet Studio's mission page: the paired machine's slice list
      "/api/scopes/narrative", // ...a slice's PROGRESS narrative
      "/api/views/execution", // ...and the mission's execution view
      "/api/queue/open-human-updates",
      "/api/queue/list", // a paired machine's queue
      "/api/queue/qitem-123", // ...and one of its rows
      "/api/rigs/factory-fleet/nodes/orch-lead/native-sessions", // a paired seat's earlier conversations
      "/api/sessions/orch-lead@factory-fleet/generation-record-session", // ...and one earlier session's record
      "/api/sessions/lead-a@factory-fleet/generation-record", // its current conversation, named
      "/api/sessions/lead-a@factory-fleet/generation-record-expected", // ...and read while it's still the seat's
    ];
    for (const p of positives) expect(isReadThroughPath(p), p).toBe(true);
  });

  it("rejects the deliberate exclusions and everything else", () => {
    const negatives = [
      "/api/queue/qitem-123/transitions", // deeper queue reads stay local
      "/api/queue/qitem-123/lineage",
      "/api/queue/sse", // the queue's other single-segment GETs (READ_THROUGH_EXCLUDED)
      "/api/queue/whoami",
      "/api/files/write", // a save, not a read: it crosses only as a POST (READ_THROUGH_WRITES)
      "/api/files/read/extra", // strict shape: the named reads exactly
      "/api/files/search", // not part of the shared-folder surface
      "/api/files", // the bare prefix is not a read
      "/api/slices/x/proof-asset/img.png", // binary — text transport only
      "/api/specs/library/active-lens/review/extra", // shape mismatch
      "/api/config",
      "/api/hosts",
      "/api/mission-control/action",
      "/api/rigs", // bare collection is not a screen read today
      "/api/rigs/x/graph/extra",
      // THE ARCH TOOTH on the first parameterized seat-detail entry: strict
      // segment-shape only — the deeper ACTION routes under the same prefix
      // stay refused (these are exactly rev1-r2 B1's local action endpoints).
      "/api/rigs/x/nodes/y/focus",
      "/api/rigs/x/nodes/y/open-cmux",
      "/api/rigs/x/nodes/y/anything/deeper",
      "/api/scopes/fleet", // the fleet list is aggregated daemon-side, never re-forwarded
      "/api/scopes/narrative/extra", // strict shape: the narrative read exactly
      "/api/scopes/slice/extra/deeper", // strict shape: exactly mission+slice, nothing deeper
      "/api/views/execution/sse", // a view's stream stays local
      "/api/views/list", // only the execution view crosses
      "/api/views/sse",
      "/api/views/other-view",
    ];
    for (const p of negatives) expect(isReadThroughPath(p), p).toBe(false);
  });

  it("nuance pinned: GET /api/slices/refresh matches :name — harmless by construction", () => {
    // ":name" swallows the literal "refresh", so a GET here IS allowlisted.
    // No mutation can ride it: the refresh WRITE is POST-only and every
    // non-GET with a remote envelope is refused at the method tooth (proven
    // above, on exactly this path); the origin resolves the forwarded GET
    // as a slice-detail lookup for a slice literally named "refresh" → its
    // own 404, passed through verbatim.
    expect(isReadThroughPath("/api/slices/refresh")).toBe(true);
  });

  it("the constant itself is the closed set (additions are deliberate extensions)", () => {
    expect([...READ_THROUGH_ALLOWLIST]).toEqual([
      "/api/rigs/summary",
      "/api/rigs/nodes",
      "/api/rigs/:rigId/graph",
      "/api/rigs/:rigId/nodes",
      "/api/rigs/:rigId/nodes/:logicalId", // rev1-r2 B2, arch-ruled Option A
      "/api/ps",
      "/api/ps/resources", // a paired machine's CPU, memory and storage
      "/api/slices",
      "/api/slices/:name",
      "/api/slices/:name/doc/*",
      "/api/missions/:missionId",
      "/api/specs/library",
      "/api/specs/library/:id/review",
      "/api/scopes/slice", // #3093 fleet Projects read-view
      "/api/scopes", // a fleet Studio's mission page: slice list, narrative, execution view
      "/api/scopes/narrative",
      "/api/views/execution",
      "/api/queue/open-human-updates",
      "/api/queue/list", // a paired machine's queue
      "/api/queue/commit-transitions",
      "/api/queue/usual",
      "/api/queue/:qitemId",
      "/api/transcripts/:session/tail", // Talk: a paired seat's answer is its terminal transcript
      "/api/rigs/:rigId/nodes/:logicalId/native-sessions", // a paired seat's earlier conversations
      "/api/sessions/:sessionName/generation-record-session", // one earlier session's raw record (terminal-class)
      "/api/sessions/:sessionName/generation-record", // its current conversation, named (terminal-class)
      "/api/sessions/:sessionName/generation-record-expected", // ...read while it's still the seat's (terminal-class)
      "/api/files/roots", // a paired machine's shared folders
      "/api/files/list",
      "/api/files/read",
      "/api/files/versions",
      "/api/files/asset",
    ]);
  });
});

// A paired machine's shared folders: roots, a folder's entries, a text file, its
// versions and raw bytes cross the edge, and so does a save; the origin's own
// allowlist and path checks answer each, verbatim (files-write-through-edge.test.ts
// pins the save, the versions and the bytes).
describe("hostReadThrough — a paired machine's shared folders", () => {
  it("forwards a file read with its query, answered by the origin", () =>
    withBearerEnv(async () => {
      const body = { root: "work", path: "notes/plan.md", content: "# plan", binary: false, truncated: false };
      const { app, fetchCalls, localHits } = makeApp({
        fetchResponse: () => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } }),
      });
      const res = await app.request("/api/files/read?root=work&path=notes%2Fplan.md&host=vps-a");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(body);
      expect(fetchCalls.map((call) => call.url)).toEqual(["http://vps-a:7433/api/files/read?root=work&path=notes%2Fplan.md"]);
      expect(localHits).toHaveLength(0);
    }));

  it("the origin stays the authority: its own refusal of a path outside its roots comes back verbatim", () =>
    withBearerEnv(async () => {
      const refusal = { error: "path_escape", message: "path resolves outside the allowlisted root" };
      const { app } = makeApp({
        fetchResponse: () => new Response(JSON.stringify(refusal), { status: 400, headers: { "Content-Type": "application/json" } }),
      });
      const res = await app.request("/api/files/read?root=work&path=..%2F..%2Fetc%2Fpasswd&host=vps-a");
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual(refusal);
    }));

  it("an origin sharing no folders: its own empty roots and hint, verbatim", () =>
    withBearerEnv(async () => {
      const none = { roots: [], hint: "No allowlist roots configured. Set OPENRIG_FILES_ALLOWLIST=name1:/abs/path,name2:/abs/path and restart the daemon." };
      const { app, fetchCalls } = makeApp({
        fetchResponse: () => new Response(JSON.stringify(none), { status: 200, headers: { "Content-Type": "application/json" } }),
      });
      const roots = await app.request("/api/files/roots?host=vps-a");
      expect(roots.status).toBe(200);
      expect(await roots.json()).toEqual(none);
      expect((await app.request("/api/files/list?root=work&path=&host=vps-a")).status).toBe(200);
      expect(fetchCalls.map((call) => call.url)).toEqual(["http://vps-a:7433/api/files/roots", "http://vps-a:7433/api/files/list?root=work&path="]);
    }));

  it("a read near the origin's 1 MB cap passes through whole", () =>
    withBearerEnv(async () => {
      const text = JSON.stringify({ root: "work", path: "big.log", content: "x".repeat(1_000_000), truncated: false });
      const { app } = makeApp({ fetchResponse: () => new Response(text, { status: 200, headers: { "Content-Type": "application/json" } }) });
      const res = await app.request("/api/files/read?root=work&path=big.log&host=vps-a");
      expect(res.status).toBe(200);
      expect((await res.text()).length).toBe(text.length);
    }));

  it("a save crosses as a POST and raw bytes cross as a read, each forwarded with the registry's bearer", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls } = makeApp();
      const write = await app.request("/api/files/write?host=vps-a", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
      expect(write.status).toBe(200);
      const asset = await app.request("/api/files/asset?root=work&path=a.png&host=vps-a");
      expect(asset.status).toBe(200);
      expect(fetchCalls).toEqual([
        { url: "http://vps-a:7433/api/files/write", method: "POST", authorization: "Bearer test-token" },
        { url: "http://vps-a:7433/api/files/asset?root=work&path=a.png", method: "GET", authorization: "Bearer test-token" },
      ]);
    }));

  it("every other non-GET on the shared folders stays refused (405) before any dial", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls } = makeApp();
      for (const [method, path] of [["PUT", "/api/files/write"], ["DELETE", "/api/files/write"], ["POST", "/api/files/read"]] as const) {
        const res = await app.request(`${path}?host=vps-a`, { method, body: "{}", headers: { "Content-Type": "application/json" } });
        expect(res.status, `${method} ${path}`).toBe(405);
        expect(await res.json()).toMatchObject({ error: "cross_host_write_refused" });
      }
      expect(fetchCalls).toHaveLength(0);
    }));
});

// A paired seat's history reads cross the edge, and the raw record keeps
// its terminal guard at this entry, because this edge runs before the route table and its own guard.
describe("hostReadThrough — a paired seat's earlier conversations", () => {
  const record = "/api/sessions/orch-lead@factory-fleet/generation-record-session?nodeId=n1&session=s1";

  it("forwards the native sessions list as the node reads do", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls } = makeApp({ terminalToken: "terminal-secret" });
      const res = await app.request("/api/rigs/factory-fleet/nodes/orch-lead/native-sessions?limit=5&host=vps-a");
      expect(res.status).toBe(200);
      expect(fetchCalls.map((call) => call.url)).toEqual(["http://vps-a:7433/api/rigs/factory-fleet/nodes/orch-lead/native-sessions?limit=5"]);
    }));

  it("forwards GET /api/rigs/nodes with query parameters to the paired machine", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls } = makeApp();
      const res = await app.request("/api/rigs/nodes?ids=rig-1,rig-2&model=false&host=vps-a");
      expect(res.status).toBe(200);
      expect(fetchCalls.map((call) => call.url)).toEqual(["http://vps-a:7433/api/rigs/nodes?ids=rig-1%2Crig-2&model=false"]);
    }));

  it("refuses a raw record read without the local terminal credential, before any dial", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls } = makeApp({ terminalToken: "terminal-secret" });
      expect((await app.request(`${record}&host=vps-a`)).status).toBe(401);
      expect((await app.request(`${record}&host=vps-a`, { headers: { Authorization: "Bearer operator-secret" } })).status).toBe(401);
      expect(fetchCalls).toHaveLength(0);
    }));

  it("forwards a raw record read with the terminal credential, presenting the registry's credential to the paired machine", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls } = makeApp({ terminalToken: "terminal-secret" });
      const res = await app.request(`${record}&host=vps-a`, { headers: { Authorization: "Bearer terminal-secret" } });
      expect(res.status).toBe(200);
      expect(fetchCalls).toEqual([{ url: "http://vps-a:7433/api/sessions/orch-lead@factory-fleet/generation-record-session?nodeId=n1&session=s1",
        method: "GET", authorization: "Bearer test-token" }]);
    }));

  it("forwards a bounded record read's sinceBytes, untilBytes and omit unchanged", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls } = makeApp({ terminalToken: "terminal-secret" });
      const res = await app.request(`${record}&sinceBytes=1048576&untilBytes=2097152&omit=file-history-snapshot,attachment&host=vps-a`, { headers: { Authorization: "Bearer terminal-secret" } });
      expect(res.status).toBe(200);
      expect(fetchCalls.map((call) => call.url)).toEqual([
        "http://vps-a:7433/api/sessions/orch-lead@factory-fleet/generation-record-session?nodeId=n1&session=s1&sinceBytes=1048576&untilBytes=2097152&omit=file-history-snapshot%2Cattachment"]);
    }));

  it("passes the paired machine's own refusal through as it answered", () =>
    withBearerEnv(async () => {
      const refusal = { error: "unauthorized", context: "terminal" };
      const { app } = makeApp({ terminalToken: "terminal-secret",
        fetchResponse: () => new Response(JSON.stringify(refusal), { status: 401, headers: { "Content-Type": "application/json" } }) });
      const res = await app.request(`${record}&host=vps-a`, { headers: { Authorization: "Bearer terminal-secret" } });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(refusal);
    }));
});

// A paired seat's current conversation, read as its own machine's Conversation reads it: the plain record names the bound
// conversation, and the expected-identity record is checked by the seat's own machine. Both are terminal-class.
describe("hostReadThrough — a paired seat's current conversation", () => {
  const named = "/api/sessions/lead-a@factory-fleet/generation-record";
  const expected = "/api/sessions/lead-a@factory-fleet/generation-record-expected?expectedNodeId=n1&expectedRuntime=claude-code&expectedNativeId=s1&sinceBytes=10";

  it("refuses both reads without the local terminal credential, before any dial", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls } = makeApp({ terminalToken: "terminal-secret" });
      for (const path of [`${named}?host=vps-a`, `${expected}&host=vps-a`]) {
        expect((await app.request(path)).status, path).toBe(401);
        expect((await app.request(path, { headers: { Authorization: "Bearer operator-secret" } })).status, path).toBe(401);
      }
      expect(fetchCalls).toHaveLength(0);
    }));

  it("forwards both with the terminal credential: the expected identity and byte offset reach the seat's machine unchanged", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls } = makeApp({ terminalToken: "terminal-secret" });
      const auth = { headers: { Authorization: "Bearer terminal-secret" } };
      expect((await app.request(`${named}?host=vps-a`, auth)).status).toBe(200);
      expect((await app.request(`${expected}&host=vps-a`, auth)).status).toBe(200);
      expect(fetchCalls).toEqual([
        { url: "http://vps-a:7433/api/sessions/lead-a@factory-fleet/generation-record", method: "GET", authorization: "Bearer test-token" },
        { url: "http://vps-a:7433/api/sessions/lead-a@factory-fleet/generation-record-expected?expectedNodeId=n1&expectedRuntime=claude-code&expectedNativeId=s1&sinceBytes=10",
          method: "GET", authorization: "Bearer test-token" },
      ]);
    }));

  it("the seat's machine checks the identity: its refusal of another conversation comes back as it answered", () =>
    withBearerEnv(async () => {
      const refusal = { error: "expected_identity_mismatch", message: "The opened record does not identify the selected native conversation." };
      const { app } = makeApp({ terminalToken: "terminal-secret",
        fetchResponse: () => new Response(JSON.stringify(refusal), { status: 409, headers: { "Content-Type": "application/json" } }) });
      const res = await app.request(`${expected}&host=vps-a`, { headers: { Authorization: "Bearer terminal-secret" } });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(refusal);
    }));
});

// A record read ships up to 8 MiB, so on a slow link between machines it gets a longer deadline than a JSON read; the deadline
// covers the body as well as the headers.
describe("hostReadThrough — a record read's deadline", () => {
  const slowAnswer = (gate: Promise<void>) => () => new Response(new ReadableStream({
    async start(ctl) { await gate; ctl.enqueue(new TextEncoder().encode('{"ok":true}')); ctl.close(); },
  }), { status: 200, headers: { "Content-Type": "application/json" } });

  it("a record answer still arriving after the JSON read class's deadline comes back", () =>
    withBearerEnv(async () => {
      vi.useFakeTimers();
      try {
        let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
        const { app } = makeApp({ terminalToken: "terminal-secret", fetchResponse: slowAnswer(gate) });
        const pending = app.request("/api/sessions/lead-a@factory-fleet/generation-record?sinceBytes=0&host=vps-a",
          { headers: { Authorization: "Bearer terminal-secret" } });
        await vi.advanceTimersByTimeAsync(READ_THROUGH_TIMEOUT_MS + 1_000);
        release();
        const res = await pending;
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true });
      } finally { vi.useRealTimers(); }
    }));

  it("a JSON read answering that late is refused, and a record answer past the record deadline is too", () =>
    withBearerEnv(async () => {
      vi.useFakeTimers();
      try {
        const never = new Promise<void>(() => {});
        const { app } = makeApp({ terminalToken: "terminal-secret", fetchResponse: slowAnswer(never) });
        const json = app.request("/api/rigs/summary?host=vps-a");
        await vi.advanceTimersByTimeAsync(READ_THROUGH_TIMEOUT_MS + 1_000);
        expect((await json).status).not.toBe(200);
        const record = app.request("/api/sessions/lead-a@factory-fleet/generation-record?sinceBytes=0&host=vps-a",
          { headers: { Authorization: "Bearer terminal-secret" } });
        await vi.advanceTimersByTimeAsync(READ_THROUGH_RECORD_TIMEOUT_MS + 1_000);
        expect((await record).status).not.toBe(200);
      } finally { vi.useRealTimers(); }
    }));
});

describe("hostReadThrough — local path untouched (FR-2 zero-regression)", () => {
  it("absent host param falls through to the existing handler; no forward", async () => {
    const { app, fetchCalls, localHits } = makeApp();
    const res = await app.request("/api/rigs/summary");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rigs: ["local-rig"] });
    expect(localHits).toEqual(["/api/rigs/summary"]);
    expect(fetchCalls).toEqual([]);
  });

  it("host=local falls through identically; no forward", async () => {
    const { app, fetchCalls, localHits } = makeApp();
    const res = await app.request("/api/rigs/summary?host=local");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rigs: ["local-rig"] });
    expect(localHits).toEqual(["/api/rigs/summary"]);
    expect(fetchCalls).toEqual([]);
  });
});

describe("hostReadThrough — the FR-7 boundary teeth (refused, NEVER forwarded)", () => {
  it("non-GET with a remote envelope → structured MH-3 refusal, zero forwards, local handler untouched", async () => {
    const { app, fetchCalls, localHits } = makeApp();
    const res = await app.request("/api/slices/refresh?host=vps-a", { method: "POST" });
    expect(res.status).toBe(405);
    expect(await res.json()).toMatchObject({
      error: "cross_host_write_refused",
      boundary: "MH-3",
      hostId: "vps-a",
      method: "POST",
    });
    expect(fetchCalls).toEqual([]);
    expect(localHits).toEqual([]);
  });

  it("non-GET refusal fires even on an allowlisted READ path", async () => {
    const { app, fetchCalls } = makeApp();
    const res = await app.request("/api/rigs/summary?host=vps-a", { method: "DELETE" });
    expect(res.status).toBe(405);
    expect(await res.json()).toMatchObject({ error: "cross_host_write_refused", boundary: "MH-3" });
    expect(fetchCalls).toEqual([]);
  });

  it("a GET outside the allowlist with a remote envelope → structured MH-3 refusal, zero forwards", async () => {
    const { app, fetchCalls, localHits } = makeApp();
    const res = await app.request("/api/config?host=vps-a");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: "read_through_path_not_allowed",
      boundary: "MH-3",
      hostId: "vps-a",
      path: "/api/config",
    });
    expect(fetchCalls).toEqual([]);
    expect(localHits).toEqual([]);
  });
});

describe("hostReadThrough — registry validated BEFORE any dial (arch P2)", () => {
  it("unknown host id → structured unknown-host error, zero forwards", async () => {
    const { app, fetchCalls } = makeApp();
    const res = await app.request("/api/rigs/summary?host=nope");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_read_failed", hostId: "nope", failureClass: "unknown-host" });
    expect(fetchCalls).toEqual([]);
  });

  it("ssh-transport host → structured unsupported-transport, zero forwards", async () => {
    const { app, fetchCalls } = makeApp();
    const res = await app.request("/api/rigs/summary?host=vm-ssh");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_read_failed", hostId: "vm-ssh", failureClass: "unsupported-transport" });
    expect(fetchCalls).toEqual([]);
  });
});

describe("hostReadThrough — forward mechanics (arch P2 strip-is-total + P3 verbatim)", () => {
  it("happy path: same path forwarded, host param GONE, other params intact, bearer server-side, origin body verbatim", () =>
    withBearerEnv(async () => {
      const { app, fetchCalls, localHits } = makeApp();
      const res = await app.request("/api/slices?filter=current&refresh=1&host=vps-a");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ rigs: ["remote-rig"] });
      expect(localHits).toEqual([]); // the local handler never ran
      expect(fetchCalls).toHaveLength(1);
      const call = fetchCalls[0]!;
      // strip-is-total: no host param in ANY form; the rest of the query rides through.
      expect(call.url).toBe("http://vps-a:7433/api/slices?filter=current&refresh=1");
      expect(call.url).not.toContain("host");
      expect(call.method).toBe("GET");
      expect(call.authorization).toBe("Bearer test-token");
    }));

  it("forwards a paired machine's host measurements and returns its figures verbatim", () =>
    withBearerEnv(async () => {
      const origin = { cpuCount: 8, cpu: { busyPercent: 12.5, from: "2026-12-04T09:00:00.000Z", to: "2026-12-04T09:00:05.000Z", unavailable: null } };
      const { app, fetchCalls, localHits } = makeApp({ fetchResponse: () => new Response(JSON.stringify(origin), { status: 200, headers: { "Content-Type": "application/json" } }) });
      const res = await app.request("/api/ps/resources?host=vps-a");
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(origin);
      expect(localHits).toEqual([]);
      expect(fetchCalls.map((call) => [call.method, call.url])).toEqual([["GET", "http://vps-a:7433/api/ps/resources"]]);
    }));

  it("origin 404 passes through VERBATIM — status, content-type, body; never re-wrapped", () =>
    withBearerEnv(async () => {
      const originBody = JSON.stringify({ error: "mission_not_found", missionId: "nope" });
      const { app } = makeApp({
        fetchResponse: () => new Response(originBody, { status: 404, headers: { "Content-Type": "application/json; charset=utf-8" } }),
      });
      const res = await app.request("/api/missions/nope?host=vps-a");
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(await res.text()).toBe(originBody); // byte-verbatim, not re-shaped
    }));

  it("missing bearer env → structured auth-failed (edge taxonomy is for the FORWARD failing only)", async () => {
    // VPS_A_TOKEN deliberately unset.
    const { app, fetchCalls } = makeApp();
    const res = await app.request("/api/rigs/summary?host=vps-a");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_read_failed", hostId: "vps-a", failureClass: "auth-failed" });
    expect(fetchCalls).toEqual([]); // bearer resolution precedes the dial
  });

  it("network failure → structured unreachable", () =>
    withBearerEnv(async () => {
      const { app } = makeApp({
        fetchResponse: () => {
          throw new TypeError("fetch failed: ECONNREFUSED");
        },
      });
      const res = await app.request("/api/rigs/summary?host=vps-a");
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ error: "remote_read_failed", failureClass: "unreachable" });
    }));
});

describe("remoteRawRequest — the transport leg's own discipline", () => {
  const HOST: HttpHostEntry = { id: "vps-a", transport: "http", url: "http://vps-a:7433", bearer_env: "RAW_TOKEN" };

  it("deadline is required + armed: a hanging origin yields a structured timeout, never a hang", async () => {
    const hangingFetch = ((_: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })) as typeof fetch;
    const res = await remoteRawRequest(HOST, "/api/ps", {
      timeoutMs: 25,
      fetchImpl: hangingFetch,
      env: { RAW_TOKEN: "tok" },
    });
    expect(res).toMatchObject({ ok: false, kind: "timeout", phase: "request" });
  });

  it("non-2xx origin statuses are ok:true passthrough results (P3), with content-type + body text", async () => {
    const fakeFetch = (async () =>
      new Response("<h1>origin 500</h1>", { status: 500, headers: { "Content-Type": "text/html" } })) as typeof fetch;
    const res = await remoteRawRequest(HOST, "/api/ps", { timeoutMs: 1000, fetchImpl: fakeFetch, env: { RAW_TOKEN: "tok" } });
    expect(res).toEqual({ ok: true, status: 500, contentType: "text/html", bodyText: "<h1>origin 500</h1>" });
  });
});
