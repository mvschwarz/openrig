import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, expect, it } from "vitest";
import { keptHubConnect, connectMcpHub } from "../src/domain/network/hub-client.js";

// A kept session's call, when its signal aborts, ends its own HTTP request: the SDK's cancel alone only stops waiting for the answer.
// A small MCP endpoint (JSON answers, no stream) that holds every tools/call open and records when its request closes.
let server: ReturnType<typeof createServer> | null = null;
afterEach(async () => { await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve()); server = null; });

async function hub() {
  const held: Array<{ closed: boolean }> = [];
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const m = JSON.parse(body) as { id?: number; method: string };
      if (m.id === undefined) { res.writeHead(202).end(); return; }
      if (m.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id,
          result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "hub", version: "1" } } }));
        return;
      }
      const call = { closed: false };
      held.push(call);
      res.on("close", () => { call.closed = true; });
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server!.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/mcp`, held };
}

it("a kept view's aborted call ends its HTTP request, and the session stays for the next pass", async () => {
  const { url, held } = await hub();
  const connect = keptHubConnect();
  const ac = new AbortController();
  const view = await connect(url, "tok", ac.signal);
  const call = view.listOwned("pending", 5);
  await expect.poll(() => held.length).toBe(1);
  ac.abort();
  await expect(call).rejects.toBeTruthy();
  await expect.poll(() => held[0]!.closed).toBe(true);
  await view.end();
  expect(connect.size()).toBe(1);
  await connect.closeAll();
});

it("a shared tool-list read ends its HTTP request when its last waiting caller leaves", async () => {
  const { url, held } = await hub();
  const connect = keptHubConnect();
  const first = new AbortController(), second = new AbortController();
  const a = await connect(url, "tok", first.signal), b = await connect(url, "tok", second.signal);
  const readA = a.offers("rig_queue_list"), readB = b.offers("rig_queue_list");
  await expect.poll(() => held.length).toBe(1);
  first.abort();
  await expect(readA).rejects.toBeTruthy();
  // One caller still waits: the read goes on.
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(held[0]!.closed).toBe(false);
  second.abort();
  await expect(readB).rejects.toBeTruthy();
  await expect.poll(() => held[0]!.closed).toBe(true);
  await a.end(); await b.end();
  expect(connect.size()).toBe(1);
  await connect.closeAll();
});

it("a plain connection's signal still closes it, as before", async () => {
  const { url, held } = await hub();
  const ac = new AbortController();
  const hubSession = await connectMcpHub(url, "tok", ac.signal);
  const call = hubSession.listOwned("pending", 5);
  await expect.poll(() => held.length).toBe(1);
  ac.abort();
  await expect(call).rejects.toBeTruthy();
  await expect.poll(() => held[0]!.closed).toBe(true);
  await hubSession.end();
});
