// Every tile could read 'not checked' or 'slow' on the first screen when EVERY generation-record read
// takes about the wall's whole 1.5 s batch budget. Bounded completion must still read every visible tile.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const SEATS = Array.from({ length: 10 }, (_, i) => `agent${String(i).padStart(2, "0")}@ops`);
const slowMs = (seat) => 1600 + (Number(seat.slice(5, 7)) * 100) % 900;   // 1.6-2.5 s, invented

test("every bound read 1.6-2.5 s, 10 visible tiles: every tile shows its messages within a few batches, and none stays 'slow'", async (t) => {
  const reads = new Map();
  const chat = { handle: async (req, verb) => {
    if (verb === "roster") return [200, { groups: [{ agents: SEATS.map((seat, i) => ({ key: "k" + i, seat, runtime: "claude-code", logicalId: "ops.a" + i, available: true, conversation: "c" + i, state: "running" })) }] }];
    const seat = SEATS[Number(verb.slice(1))]; reads.set(seat, (reads.get(seat) ?? 0) + 1);
    await pause(slowMs(seat)); return [200, { messages: [{ from: "agent", text: "Invented answer from " + seat }] }];
  } };
  const fetchImpl = async (input) => {
    const m = new URL(input).pathname.match(/^\/api\/sessions\/([^/]+)\/generation-record$/);
    if (m) { const seat = decodeURIComponent(m[1]); await pause(slowMs(seat)); return new Response(JSON.stringify({ generationId: "g-" + seat, totalBytes: 10 })); }
    return new Response("[]");
  };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "b", workspace: "Invented slow desk", lead: "agent00@ops", customer: "p@ops", owner: { name: "P" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { h.close?.(); s.closeAllConnections(); s.close(); });
  cfg.port = s.address().port;   // the host answers only at its own address
  const cursors = new Map(), shown = new Map();
  // The wall: one 10-id batch, start to start every 3 s (POLL_MS), each tile sending back the cursor it has.
  let batches = 0;
  for (; batches < 8 && shown.size < SEATS.length; batches++) {
    const started = Date.now();
    const q = `?ids=${SEATS.map(encodeURIComponent).join(",")}&c=${SEATS.map((x) => encodeURIComponent(cursors.get(x) ?? "")).join(",")}`;
    const r = await (await fetch(`http://127.0.0.1:${s.address().port}/api/studio/agents/latest${q}`)).json();
    assert.ok(Array.isArray(r.agents), JSON.stringify(r).slice(0, 300));
    for (const a of r.agents) {
      if (a.chat?.cursor) cursors.set(a.id, a.chat.cursor);
      if (a.chat?.changed && a.chat.messages?.some((m) => m.text === "Invented answer from " + a.id)) shown.set(a.id, batches + 1);
    }
    await pause(Math.max(0, 3000 - (Date.now() - started)));
  }
  assert.equal(shown.size, SEATS.length, `tiles shown ${shown.size}/10 after ${batches} batches: ${SEATS.filter((x) => !shown.has(x)).join(", ")}`);
  assert.ok(Math.max(...shown.values()) <= 6, `every tile within 6 batches (${JSON.stringify(Object.fromEntries(shown))})`);
  assert.ok([...reads.values()].every((n) => n <= 3), `bounded: at most a few bound reads per seat (${JSON.stringify(Object.fromEntries(reads))})`);
  // A budget miss is marked transient, so the wall keeps a drawn tile's messages without a 'slow' notice.
  const last = await (await fetch(`http://127.0.0.1:${s.address().port}/api/studio/agents/latest?ids=${SEATS.map(encodeURIComponent).join(",")}&c=${SEATS.map((x) => encodeURIComponent(cursors.get(x) ?? "")).join(",")}`)).json();
  assert.ok(last.agents.filter((a) => a.chat?.unavailable === "unreadable").every((a) => a.chat.transient === true), "every budget miss is transient");
});
