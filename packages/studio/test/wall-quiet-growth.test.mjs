// A record grows for writes no Conversation shows (file snapshots, request logs). The Agents wall must not re-read a tile's conversation
// for those: its cursor stays while only such lines were added, and moves for a message, an attachment, or anything it can't confirm.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";

const SEAT = "agent00@ops";
const line = (row) => JSON.stringify(row) + "\n";
const snap = (n) => line({ type: "file-history-snapshot", messageId: `f${n}`, snapshot: { files: "x".repeat(4000) } });
const said = (n) => line({ type: "assistant", uuid: `a${n}`, sessionId: "s", message: { role: "assistant", content: [{ type: "text", text: `answer ${n}` }] } });

for (const core of ["with omit and untilBytes", "an older Core that serves every line to the end"]) {
  test(`the wall keeps a tile's cursor while its record only gains snapshot and request lines (${core})`, async (t) => {
    let record = said(0), reads = 0;
    const queries = [];
    const chat = { handle: async (req, verb) => {
      if (verb === "roster") return [200, { groups: [{ agents: [{ key: "k0", seat: SEAT, runtime: "claude-code", logicalId: "ops.a0", available: true, conversation: "c0", state: "running" }] }] }];
      reads++; return [200, { messages: [{ from: "agent", text: `read ${reads}` }] }];
    } };
    const fetchImpl = async (input) => {
      const u = new URL(input), m = u.pathname.match(/^\/api\/sessions\/([^/]+)\/generation-record$/);
      if (!m) return new Response("[]");
      queries.push(u.search);
      const total = Buffer.byteLength(record);
      if (!u.searchParams.has("sinceBytes")) return new Response(JSON.stringify({ generationId: "g0", totalBytes: total }));
      const since = Number(u.searchParams.get("sinceBytes")), modern = core.startsWith("with");
      const end = modern && u.searchParams.has("untilBytes") ? Math.min(total, Number(u.searchParams.get("untilBytes"))) : total;
      let suffix = Buffer.from(record).subarray(since, end).toString("utf8");
      if (modern && u.searchParams.has("omit")) {
        const types = new Set(u.searchParams.get("omit").split(","));
        suffix = suffix.split("\n").map((l) => { try { const tp = JSON.parse(l).type; return types.has(tp) ? JSON.stringify({ type: "openrig.omitted", omittedType: tp, bytes: Buffer.byteLength(l) }) : l; } catch { return l; } }).join("\n");
      }
      return new Response(JSON.stringify({ generationId: "g0", totalBytes: total, suffix, truncated: false, ...(modern ? { untilBytes: end, ...(u.searchParams.has("omit") ? { omit: u.searchParams.get("omit").split(",") } : {}) } : {}) }));
    };
    const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "b", workspace: "Invented quiet desk", lead: SEAT, customer: "p@ops", owner: { name: "P" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
    const h = await createHost(cfg, { boxChat: chat, fetchImpl });
    const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { h.close?.(); s.closeAllConnections(); s.close(); });
    cfg.port = s.address().port;
    let cursor = "";
    const batch = async () => {
      const r = await (await fetch(`http://127.0.0.1:${s.address().port}/api/studio/agents/latest?ids=${encodeURIComponent(SEAT)}&c=${encodeURIComponent(cursor)}`)).json();
      const a = r.agents.find((x) => x.id === SEAT); if (a.chat?.cursor) cursor = a.chat.cursor; return a.chat;
    };
    const first = await batch();
    assert.equal(first.changed, true); assert.equal(reads, 1);
    record += snap(1) + line({ type: "api-request", id: "r1", body: "y".repeat(3000) }) + snap(2);
    const quiet = await batch();
    assert.equal(quiet.changed, false, "only snapshots and a request log were added: no re-read");
    assert.equal(reads, 1);
    if (core.startsWith("with")) assert.ok(queries.some((q) => /untilBytes=/.test(q) && /omit=file-history-snapshot/.test(q)), "the new bytes are read with omit and an end bound");
    record += said(3);
    const moved = await batch();
    assert.equal(moved.changed, true, "a new message moves the cursor"); assert.equal(reads, 2);
    record += line({ type: "attachment", sessionId: "s", attachment: { type: "queued_command", humanTurn: true, prompt: "queued" } });
    assert.equal((await batch()).changed, true, "an attachment can be a person's queued message: re-read"); assert.equal(reads, 3);
    record += snap(4) + '{"type":"file-history-snapshot","cut';   // a line still being written
    assert.equal((await batch()).changed, true, "a cut last line can't be confirmed: re-read"); assert.equal(reads, 4);
  });
}
