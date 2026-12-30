// OPR.0.4.4.15 S15-3 — GET /api/queue/attention-aggregate (FR-1 route leg).
//
// The zero-config negative is the load-bearing pin here (arch ruling 3):
// the aggregate lives on a NEW sibling endpoint and the existing
// /list?attention=1 wire is byte-preserved — same repo query, same bare
// array, no hostId, no hosts[]. Fan-out depth is owned by the aggregator
// unit tests; this file pins the route wiring + payload contract shape.

import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { queueRoutes } from "../src/routes/queue.js";
import { LOCAL_HOST_ID } from "../src/domain/hosts/fanout-contract.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { ReverseChannelHub, reverseChannelContext, reverseHostUrl, type HomeChannel } from "../src/domain/hosts/reverse-channel.js";

const REGISTRY: HostRegistry = {
  hosts: [{ id: "vps-b", transport: "ssh", target: "b.local" }], // ssh → unsupported-transport, no network needed
};

const LOCAL_ATTENTION_ROW = { qitemId: "q-1", priority: "urgent", tier: "human-gate", destinationSession: "human-founder@external" };

function makeApp(opts: { subscriptions?: Array<{ hostId: string; enabled: boolean }>; withStore?: boolean; registry?: HostRegistry; fetchImpl?: typeof fetch } = {}) {
  const attentionCalls: unknown[] = [];
  let registryCalls = 0;
  let subscriptionCalls = 0;
  const repo = {
    listAttention: (query: unknown) => {
      attentionCalls.push(query);
      return [LOCAL_ATTENTION_ROW];
    },
  };
  const store = {
    listFeedHostSubscriptions: () => { subscriptionCalls += 1; return opts.subscriptions ?? []; },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (key: string, value: unknown) => void;
    set("queueRepo", repo);
    if (opts.withStore !== false) set("settingsStore", store);
    set("hostRegistryLoader", () => { registryCalls += 1; return { ok: true, registry: opts.registry ?? REGISTRY }; });
    // The request's remote fetch: reverseChannelContext sets it, so a machine that dialed in is reached over its channel.
    if (opts.fetchImpl) set("remoteFetchImpl", opts.fetchImpl);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return { app, attentionCalls, reads: () => ({ registryCalls, subscriptionCalls }) };
}

describe("GET /api/queue/attention-aggregate", () => {
  it("zero-config: local items stamped + [local ok] hosts row; the SAME repo query + open-state default as /list", async () => {
    const { app, attentionCalls } = makeApp({ subscriptions: [] });
    const res = await app.request("/api/queue/attention-aggregate");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [{ ...LOCAL_ATTENTION_ROW, hostId: LOCAL_HOST_ID }],
      hosts: [{ hostId: LOCAL_HOST_ID, status: "ok" }],
    });
    expect(attentionCalls).toEqual([{ state: ["pending", "in-progress", "blocked"] }]);
  });

  it("missing settings store degrades to zero-config (no throw, local-only payload)", async () => {
    const { app } = makeApp({ withStore: false });
    const res = await app.request("/api/queue/attention-aggregate");
    expect(res.status).toBe(200);
    const data = (await res.json()) as { hosts: unknown[] };
    expect(data.hosts).toEqual([{ hostId: LOCAL_HOST_ID, status: "ok" }]);
  });

  it("a subscribed host flows through the aggregator (ssh entry → structured unsupported-transport, local intact)", async () => {
    const { app } = makeApp({ subscriptions: [{ hostId: "vps-b", enabled: true }] });
    const res = await app.request("/api/queue/attention-aggregate");
    const data = (await res.json()) as { items: Array<Record<string, unknown>>; hosts: Array<Record<string, unknown>> };
    expect(data.items.map((i) => i["qitemId"])).toEqual(["q-1"]);
    expect(data.hosts).toHaveLength(2);
    expect(data.hosts[1]).toMatchObject({ hostId: "vps-b", status: "unsupported-transport" });
  });

  // A computer linked without Tailscale dials this daemon and holds a channel; the request's registry projects it as an http host at
  // its channel URL (registryVia), which only the request's own fetch can reach. Its people's questions come over that channel too.
  it("a machine that dialed in is read over its channel: the request's remote fetch, never a direct dial", async () => {
    const asked: string[] = [];
    const channel = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return new Response(JSON.stringify([{ qitemId: "q-mac", destinationSession: "human-owner@external", state: "pending" }]), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const { app } = makeApp({ subscriptions: [{ hostId: "mac", enabled: true }], registry: { hosts: [{ id: "mac", transport: "http", url: reverseHostUrl("mac") }] }, fetchImpl: channel });
    const data = (await (await app.request("/api/queue/attention-aggregate")).json()) as { items: Array<Record<string, unknown>>; hosts: Array<Record<string, unknown>> };
    expect(data.hosts).toEqual([{ hostId: LOCAL_HOST_ID, status: "ok" }, { hostId: "mac", status: "ok" }]);
    expect(data.items.map((i) => [i["qitemId"], i["hostId"]])).toEqual([["q-1", LOCAL_HOST_ID], ["q-mac", "mac"]]);
    expect(asked).toEqual([`${reverseHostUrl("mac")}/api/queue/list?attention=1`]);
  });

  it("the same over a real channel: a Mac that dialed this daemon brings its people's questions, read with its pairing token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "attention-reverse-"));
    try {
      const token = join(dir, "host-mac.token");
      writeFileSync(token, "pairing-token-not-a-secret\n", { mode: 0o600 });
      const hub = new ReverseChannelHub();
      const asked: Array<{ path: string; authorization?: string }> = [];
      let channel!: HomeChannel;
      const wire = {
        readyState: 1,
        send(data: string) {
          const f = JSON.parse(data) as { t: string; id: string; path: string; headers: Record<string, string> };
          if (f.t !== "req") return;
          asked.push({ path: f.path, authorization: f.headers.authorization });
          const body = [{ qitemId: "q-mac", destinationSession: "human-owner@external", state: "pending" }];
          queueMicrotask(() => channel.onFrame(JSON.stringify({ t: "res", id: f.id, status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(body) })));
        },
        close() { wire.readyState = 3; },
      };
      channel = hub.attach("mac", wire);
      const app = new Hono();
      app.use("*", async (c, next) => {
        const set = c.set.bind(c) as (key: string, value: unknown) => void;
        set("queueRepo", { listAttention: () => [LOCAL_ATTENTION_ROW] });
        set("settingsStore", { listFeedHostSubscriptions: () => [{ hostId: "mac", enabled: true }] });
        set("hostRegistryLoader", () => ({ ok: true, registry: { hosts: [], reverseHosts: [{ id: "mac", transport: "reverse", bearer_file: token }] } }));
        await next();
      });
      app.use("*", reverseChannelContext(hub));   // production's own wiring (server.ts)
      app.route("/api/queue", queueRoutes());
      const data = (await (await app.request("/api/queue/attention-aggregate")).json()) as { items: Array<Record<string, unknown>>; hosts: Array<Record<string, unknown>> };
      expect(data.hosts).toEqual([{ hostId: LOCAL_HOST_ID, status: "ok" }, { hostId: "mac", status: "ok" }]);
      expect(data.items.find((i) => i["hostId"] === "mac")).toMatchObject({ qitemId: "q-mac", destinationSession: "human-owner@external" });
      expect(asked).toEqual([{ path: "/api/queue/list?attention=1", authorization: "Bearer pairing-token-not-a-secret" }]);
      hub.detach("mac");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("ZERO-CONFIG WIRE PARITY: /list?attention=1 stays the bare array — no hostId, no hosts[] (byte-preserved route)", async () => {
    const { app } = makeApp({ subscriptions: [] });
    const res = await app.request("/api/queue/list?attention=1");
    expect(res.status).toBe(200);
    const data = (await res.json()) as unknown;
    expect(data).toEqual([LOCAL_ATTENTION_ROW]); // exactly the repo rows, unwrapped, unstamped
  });
});


describe("GET /api/queue/attention-aggregate?host=", () => {
  it("explicit local target does not read subscriptions or registry", async () => {
    const { app, attentionCalls, reads } = makeApp({ subscriptions: [{ hostId: "vps-b", enabled: true }] });
    const res = await app.request("/api/queue/attention-aggregate?host=local");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [{ ...LOCAL_ATTENTION_ROW, hostId: "local" }], hosts: [{ hostId: "local", status: "ok" }] });
    expect(attentionCalls).toHaveLength(1);
    expect(reads()).toEqual({ registryCalls: 0, subscriptionCalls: 0 });
  });

  it("registered unsubscribed target excludes local and subscribed hosts", async () => {
    const { app, attentionCalls, reads } = makeApp({ subscriptions: [{ hostId: "unrelated", enabled: true }] });
    const res = await app.request("/api/queue/attention-aggregate?host=vps-b");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.items).toEqual([]);
    expect(data.hosts).toEqual([{ hostId: "vps-b", status: "unsupported-transport", error: expect.any(String) }]);
    expect(attentionCalls).toEqual([]);
    expect(reads()).toEqual({ registryCalls: 1, subscriptionCalls: 0 });
  });

  it("unknown target returns one unreachable status with no fallback", async () => {
    const { app, attentionCalls, reads } = makeApp({ subscriptions: [{ hostId: "vps-b", enabled: true }] });
    const res = await app.request("/api/queue/attention-aggregate?host=ghost");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [], hosts: [{ hostId: "ghost", status: "unreachable", error: expect.stringContaining("ghost") }] });
    expect(attentionCalls).toEqual([]);
    expect(reads()).toEqual({ registryCalls: 1, subscriptionCalls: 0 });
  });
});
