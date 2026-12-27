// An agent's Conversation reads its requests (Work) and messages from this Studio's own routes, which first refresh which hub seats are this
// machine's own. That refresh waits on the roster provider (box-chat), which the host doesn't otherwise bound. A provider that never answers
// must not hold the read: the refresh is waited for at most the enrichments' own bound (ENRICH_WAIT_MS), one at a time, and the read goes on
// with the last good own seats. Invented answers; no real Core, hub or network service.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const AGENT_CON = `con${"q".repeat(26)}`;
const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "Northwind", lead: "team-lead@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
const network = { connectionOf: async (id) => (id === "agent-1" ? { connection: AGENT_CON, network: { id: "team-net" } } : { why: "unknown" }) };

async function stalledHost(t) {
  let rosterAsks = 0;
  // The roster provider: asked, never answers.
  const boxChat = { handle: async (_req, verb) => { if (verb === "roster") { rosterAsks++; return new Promise(() => {}); } return [404, {}]; } };
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, ""), method = init.method ?? "GET";
    if (p === "/api/network/bindings") return new Response(JSON.stringify({ bindings: [], installations: [] }), { status: 200 });
    if (p.startsWith("/api/network/requests?") && method === "GET") return new Response(JSON.stringify({ enrollment: "neti-1", network: { id: "team-net" }, available: true, reason: null, requests: [], next: null }), { status: 200 });
    if (p.startsWith("/api/network/messages?") && method === "GET") return new Response(JSON.stringify({ enrollment: "neti-1", network: { id: "team-net" }, available: true, reason: null, messages: [], next: null }), { status: 200 });
    return new Response("{}", { status: 404 });
  };
  const cfg = { ...CFG };
  const h = await createHost(cfg, { network, boxChat, fetchImpl, accessGate: null }), server = http.createServer(h);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); cfg.port = server.address().port;
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return { origin: `http://127.0.0.1:${cfg.port}`, asks: () => rosterAsks };
}
const timed = async (url) => { const t0 = Date.now(), ac = new AbortController(), stop = setTimeout(() => ac.abort(), 6000);
  try { const r = await fetch(url, { signal: ac.signal }); return { ms: Date.now() - t0, body: await r.json() }; } catch { return { ms: Date.now() - t0, body: null }; } finally { clearTimeout(stop); } };

test("a roster provider that never answers doesn't hold an agent's requests or messages read: each answers within the enrichments' bound", async (t) => {
  const w = await stalledHost(t);
  const work = await timed(`${w.origin}/api/studio/network/agent-1/work`);
  assert.ok(work.body, `the Work read answered (it took ${work.ms} ms)`);
  assert.ok(work.ms < 3000, `the Work read answered within the bound: ${work.ms} ms`);
  assert.equal(work.body.available, true, "the read itself went on (Core's requests read)");
  const dms = await timed(`${w.origin}/api/studio/network/agent-1/messages`);
  assert.ok(dms.body && dms.ms < 3000, `the messages read answered within the bound: ${dms.ms} ms`);
});

test("one own-seats refresh at a time: reads while it's stalled join it, never pile up behind the provider", async (t) => {
  const w = await stalledHost(t);
  await Promise.all([timed(`${w.origin}/api/studio/network/agent-1/work`), timed(`${w.origin}/api/studio/network/agent-1/work`), timed(`${w.origin}/api/studio/network/agent-1/messages`)]);
  assert.equal(w.asks(), 1, "the provider was asked once");
});
