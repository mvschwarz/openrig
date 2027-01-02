import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const CFG = {
  port: 0,
  daemon: "http://daemon.invalid",
  bearer: "",
  workspace: "Northwind",
  lead: "lead@team",
  customer: "maya@team",
  owner: { name: "Maya" },
  writes: true,
  appsRoot: null,
  roots: {},
  paneGeometry: async () => null,
  origins: [],
  dataDir: null,
};

const AGENTS = [
  { key: "agent-lead", seat: "lead@team", runtime: "claude-code", logicalId: "lead.orch", available: true, conversation: "conv-1", state: "running" },
];

async function serve(t) {
  const daemonPaths = [];
  const chatCalls = [];
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    daemonPaths.push(`${u.pathname}${u.search}`);
    if (u.pathname === "/api/queue/list") return new Response(JSON.stringify([]), { status: 200 });
    if (u.pathname === "/api/ps") return new Response(JSON.stringify([]), { status: 200 });
    return new Response("{}", { status: 404 });
  };
  const boxChat = {
    handle: async (req, verb, body) => {
      chatCalls.push({ method: req.method, verb, body });
      if (verb === "roster") return [200, { groups: [{ agents: AGENTS }] }];
      if (req.method === "GET" && verb === "agent-lead") return [200, { messages: [] }];
      if (req.method === "POST" && verb === "agent-lead") return [200, { result: "accepted", delivery: "delivered" }];
      return [404, {}];
    },
  };
  const cfg = { ...CFG };
  const handler = await createHost(cfg, { boxChat, fetchImpl });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  cfg.port = server.address().port;
  const req = (p, init = {}) => fetch(base + p, {
    redirect: "manual",
    ...init,
    headers: {
      ...(init.method && init.method !== "GET" ? { "content-type": "application/json", origin: base } : {}),
      ...(init.headers ?? {}),
    },
  });
  return { req, daemonPaths, chatCalls };
}

test("/api/studio/agents/:id/* returns 400 instead of 500 on malformed percent-encoding", async (t) => {
  const { req, daemonPaths, chatCalls } = await serve(t);
  const routes = [
    { method: "GET", suffix: "work" },
    { method: "GET", suffix: "conversation" },
    { method: "GET", suffix: "picture/pasted-20260101T000000-abc123.png" },
    { method: "POST", suffix: "send", body: JSON.stringify({ text: "hello" }) },
  ];

  for (const badId of ["%E0%A4%A", "%ZZ", "%"]) {
    for (const route of routes) {
      const res = await req(`/api/studio/agents/${badId}/${route.suffix}`, {
        method: route.method,
        ...(route.body ? { body: route.body } : {}),
      });
      assert.equal(res.status, 400, `${route.method} /api/studio/agents/${badId}/${route.suffix}`);
      assert.deepEqual(await res.json(), { ok: false, why: "Not a valid address." });
    }
  }
  assert.deepEqual(daemonPaths, []);
  assert.deepEqual(chatCalls, []);
});

test("/api/studio/agents/:id/* still decodes valid percent-encoded agent addresses normally", async (t) => {
  const { req, daemonPaths, chatCalls } = await serve(t);
  const encoded = encodeURIComponent("lead@team");

  const work = await req(`/api/studio/agents/${encoded}/work`);
  assert.equal(work.status, 200);
  assert.deepEqual(await work.json(), { items: [] });
  assert.ok(daemonPaths.some((p) => p.includes("destinationSession=lead%40team")));

  const conv = await req(`/api/studio/agents/${encoded}/conversation`);
  assert.equal(conv.status, 200);

  const send = await req(`/api/studio/agents/${encoded}/send`, {
    method: "POST",
    body: JSON.stringify({ text: "ping" }),
  });
  assert.equal(send.status, 200);
  assert.deepEqual(await send.json(), { delivered: true, outcome: "delivered" });
  assert.ok(chatCalls.some((c) => c.method === "POST" && c.verb === "agent-lead"));
});
