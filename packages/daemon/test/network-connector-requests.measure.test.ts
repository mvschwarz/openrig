// What the connector really sends a hub, measured: a real Streamable HTTP hub (counting every HTTP request by method and RPC), the real
// MCP client, and the connector's own service with its looks and passes, for a few seats: one idle, two holding long-open work. Run on
// demand (CONNECTOR_MEASURE=1), on this branch and on main, to compare requests per seat per pass interval and how soon new work is
// picked up. Intervals run ten times faster than the product's (a pass every 3 s, a look every 1 s), so counts per interval compare as
// they would at 30 s and 10 s.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server as HttpServer } from "node:http";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { NetworkBindingStore } from "../src/domain/network/network-bindings.js";
import { NetworkConnectorService } from "../src/domain/network/network-connector.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEATS = ["alpha", "beta", "gamma"];
const PASS_MS = 3_000;
const LOOK_MS = 1_000;
const RUN_MS = Number(process.env.CONNECTOR_MEASURE_MS ?? 60_000);

type Item = { qitemId: string; state: string; destinationConnection: string; destinationSession: string; sourceSession: string;
  claimedByConnection: string | null; body: string; tsUpdated: string };

async function countingHub() {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const items = new Map<string, Item>();
  const byToken = new Map<string, string>(); // bearer -> connection
  const requests: Array<{ at: number; conn: string; what: string }> = [];
  const tools = [
    { name: "rig_queue_list", inputSchema: { type: "object" as const, properties: { owned: {}, state: {}, limit: {} } } },
    { name: "rig_queue_show", inputSchema: { type: "object" as const, properties: { qitemId: {} } } },
    { name: "rig_queue_claim", inputSchema: { type: "object" as const, properties: { qitemId: {} } } },
    { name: "rig_queue_update", inputSchema: { type: "object" as const, properties: { qitemId: {}, state: {}, note: {} } } },
    { name: "rig_queue_create", inputSchema: { type: "object" as const, properties: { destination: {} } } },
  ];
  const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });
  const http: HttpServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let body: unknown;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
      const conn = byToken.get(String(req.headers.authorization ?? "").replace(/^Bearer /, "")) ?? "?";
      const one = (Array.isArray(body) ? body[0] : body) as { method?: string; params?: { name?: string } } | undefined;
      requests.push({ at: Date.now(), conn, what: `${req.method} ${one?.method ?? "-"}${one?.params?.name ? ` ${one.params.name}` : ""}` });
      if (req.method === "GET") { res.writeHead(405).end(); return; }
      const mcp = new Server({ name: "measure hub", version: "1" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
      mcp.setRequestHandler(CallToolRequestSchema, async (r) => {
        const a = (r.params.arguments ?? {}) as Record<string, unknown>;
        const now = new Date().toISOString();
        switch (r.params.name) {
          case "rig_queue_list": return text([...items.values()].filter((i) => i.destinationConnection === conn && i.state === a.state).slice(0, Number(a.limit) || 20));
          case "rig_queue_show": return text({ item: items.get(String(a.qitemId)) ?? null });
          case "rig_queue_claim": { const i = items.get(String(a.qitemId)); if (i) { i.state = "in-progress"; i.claimedByConnection = conn; i.tsUpdated = now; } return text({ ok: true }); }
          case "rig_queue_update": { const i = items.get(String(a.qitemId)); if (i && typeof a.state === "string") { i.state = a.state; i.tsUpdated = now; } return text({ item: i ?? null }); }
          default: return text({});
        }
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => { void transport.close(); void mcp.close(); });
      void mcp.connect(transport).then(() => transport.handleRequest(req, res, body));
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`;
  return { url, items, byToken, requests, close: () => new Promise<void>((r) => { http.closeAllConnections?.(); http.close(() => r()); }) };
}

describe.skipIf(!process.env.CONNECTOR_MEASURE)("what the connector sends a hub (measured)", () => {
  let home: string;
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "openrig-measure-")); });

  it("requests per seat per pass interval, and how soon new work is picked up", async () => {
    const hub = await countingHub();
    const db = cloneAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    const rig = rigs.createRig("lab").id;
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }), resolveOccupantGeneration: () => "gen-1" });
    const bindings = new NetworkBindingStore(db, home);
    const ids = new Map<string, string>();
    SEATS.forEach((seat, k) => {
      const node = rigs.addNode(rig, seat, { runtime: "claude-code" });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s-${seat}`, node.id, `${seat}@lab`);
      const conn = `con_${seat}`;
      hub.byToken.set(`tok-${seat}`, conn);
      const b = bindings.create({ session: `${seat}@lab`, hubUrl: hub.url, hubSeat: `${seat}@team@host-1a2b3c4d`, token: `tok-${seat}`, connection: conn, network: "net_measure", allowHttp: true });
      ids.set(seat, b.id);
      // beta and gamma hold long-open work: taken before the run, never finished during it.
      if (k > 0) for (let n = 0; n < 3; n++) hub.items.set(`q-${seat}-${n}`, { qitemId: `q-${seat}-${n}`, state: "pending", destinationConnection: conn,
        destinationSession: `${seat}@team@host-1a2b3c4d`, sourceSession: "asker@team@host-1a2b3c4d", claimedByConnection: null, body: "Long-open work.", tsUpdated: new Date().toISOString() });
    });
    // No connect given: the service keeps its own hub sessions (keptHubConnect), as the daemon runs it.
    const service = new NetworkConnectorService({ db, queueRepo: repo, bindings, home }, { intervalMs: PASS_MS, inboundCheckMs: LOOK_MS, random: () => 0.5 });
    service.start();
    try {
      // Let the long-open work be taken, then count from a clean start.
      await new Promise((r) => setTimeout(r, PASS_MS * 3));
      hub.requests.length = 0;
      const t0 = Date.now();
      await new Promise((r) => setTimeout(r, RUN_MS / 2));
      // New work for the idle seat, mid-run: how soon does it become local work?
      const created = Date.now();
      hub.items.set("q-new", { qitemId: "q-new", state: "pending", destinationConnection: "con_alpha", destinationSession: "alpha@team@host-1a2b3c4d",
        sourceSession: "asker@team@host-1a2b3c4d", claimedByConnection: null, body: "New work.", tsUpdated: new Date().toISOString() });
      let pickedMs: number | null = null;
      while (Date.now() - t0 < RUN_MS) {
        if (pickedMs === null && repo.list({ limit: 500 }).some((i) => (i.tags ?? []).includes("network-hub-item:q-new"))) pickedMs = Date.now() - created;
        await new Promise((r) => setTimeout(r, 100));
      }
      const intervals = (Date.now() - t0) / PASS_MS;
      const per = (conn: string) => hub.requests.filter((r) => r.conn === conn);
      const kinds = (rs: Array<{ what: string }>) => Object.entries(rs.reduce<Record<string, number>>((m, r) => { m[r.what] = (m[r.what] ?? 0) + 1; return m; }, {}))
        .sort((x, y) => y[1] - x[1]).map(([w, n]) => `${w} ${(n / intervals).toFixed(2)}`).join("; ");
      const lines = SEATS.map((s) => `${s}: ${(per(`con_${s}`).length / intervals).toFixed(2)} requests per pass interval (${kinds(per(`con_${s}`))})`);
      console.log(`[connector measure] ${intervals.toFixed(1)} pass intervals; pickup of new work ${pickedMs === null ? "NOT within the run" : `${pickedMs} ms`}\n${lines.join("\n")}`);
      expect(pickedMs).not.toBeNull();
    } finally {
      await service.stop();
      db.close();
      await hub.close();
    }
  }, RUN_MS + 60_000);
});
