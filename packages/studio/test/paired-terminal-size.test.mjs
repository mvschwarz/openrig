// A paired machine's agent's terminal at its pane's real size. That pane isn't on this machine, so the
// host can't read tmux for it. Core sends the size as a BINARY geometry frame to a socket opened with ?geometry=1, and home Core's relay
// (0.7.30+) brings it back from that machine (routes/terminal-ws.ts). Studio asks for it, sizes the view to it by font, never resizing the
// agent's pane, and keeps the honest 90-column note when no frame comes (an older Core).
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { PassThrough } from "node:stream";
import { terminalUpgrade } from "../server/host.mjs";
import { termConnection, geometryFrame } from "../web/places/agents/term-socket.mjs";

/** The request line Core receives for a socket opened through terminalUpgrade at `path`. */
async function upstreamLine(path) {
  return await new Promise((resolve, reject) => {
    const got = [];
    const srv = net.createServer((s) => { s.on("data", (d) => got.push(d)); });
    const late = setTimeout(() => { srv.close(); reject(new Error("never reached Core")); }, 4000);
    srv.listen(0, "127.0.0.1", async () => {
      const cfg = { port: 1234, origins: ["http://127.0.0.1:1234"], terminalWs: true, owner: { name: "Fixture" }, daemon: `http://127.0.0.1:${srv.address().port}` };
      const upgrade = terminalUpgrade(cfg, async () => ({ list: [{ seat: "lead@lab", available: true }] }), undefined, async (id, seat) => ({ ok: true, seat, machine: { id } }), null);
      const client = new PassThrough();
      await upgrade({ url: path, headers: { host: "127.0.0.1:1234", origin: "http://127.0.0.1:1234", "sec-websocket-key": "abcdefghijklmnop" } }, client, Buffer.alloc(0));
      await new Promise((r) => setTimeout(r, 120));
      clearTimeout(late); client.destroy(); srv.close();
      resolve(Buffer.concat(got).toString("latin1").split("\r\n")[0]);
    });
  });
}
const PAIRED = "/api/studio/machines/box2/agents/desk%40ops/terminal/ws";

test("the upgrade asks Core for the pane's size only when the viewer did, and passes nothing else of the page's query", async () => {
  assert.equal(await upstreamLine(`${PAIRED}?geometry=1`), "GET /api/terminal/desk%40ops?host=box2&geometry=1 HTTP/1.1");
  assert.equal(await upstreamLine(PAIRED), "GET /api/terminal/desk%40ops?host=box2 HTTP/1.1", "no flag: as before");
  assert.equal(await upstreamLine(`${PAIRED}?host=evil&geometry=1&x=1`), "GET /api/terminal/desk%40ops?host=box2&geometry=1 HTTP/1.1", "only the flag passes");
  assert.equal(await upstreamLine(`${PAIRED}?geometry=0`), "GET /api/terminal/desk%40ops?host=box2 HTTP/1.1");
  assert.equal(await upstreamLine("/api/studio/agents/lead%40lab/terminal/ws?geometry=1"), "GET /api/terminal/lead%40lab?geometry=1 HTTP/1.1", "a local one too");
  // Talk's lines as frames: the one other flag that passes.
  assert.equal(await upstreamLine("/api/studio/agents/lead%40lab/terminal/ws?talk=1&x=1"), "GET /api/terminal/lead%40lab?talk=1 HTTP/1.1");
});

const bytes = (o) => new TextEncoder().encode(typeof o === "string" ? o : JSON.stringify(o));
test("geometryFrame: Core's frame, from an ArrayBuffer or a typed array; anything else is null", () => {
  assert.deepEqual(geometryFrame(bytes({ type: "geometry", cols: 174, rows: 49 }).buffer), { cols: 174, rows: 49 });
  assert.deepEqual(geometryFrame(bytes({ type: "geometry", cols: 80, rows: 24 })), { cols: 80, rows: 24 });
  for (const bad of [{ type: "scroll", cols: 80, rows: 24 }, { type: "geometry", cols: 0, rows: 24 }, { type: "geometry", cols: 80.5, rows: 24 },
    { type: "geometry", cols: 5000, rows: 24 }, { type: "geometry", cols: "80", rows: 24 }, "not json"]) assert.equal(geometryFrame(bytes(bad).buffer), null, JSON.stringify(bad));
  assert.equal(geometryFrame(new Uint8Array(300).buffer), null, "an oversized frame");
  assert.equal(geometryFrame("text"), null);
});

/** A socket stub the connection drives. */
function fakeSocket() {
  const s = { readyState: 1, sent: [], send(d) { s.sent.push(d); }, close() {} };
  return s;
}
const fakeTerm = () => { const t = { written: [], options: {}, write(d) { t.written.push(d); }, onData() {}, focus() {}, blur() {} }; return t; };

test("termConnection: a geometry frame resizes, never writes; text writes as before; with no onGeometry a binary frame is ignored", () => {
  const ws = fakeSocket(), term = fakeTerm(), sizes = [];
  termConnection({ connect: () => ws, term, typing: false, onState: () => {}, onGeometry: (c, r) => sizes.push([c, r]) });
  assert.equal(ws.binaryType, "arraybuffer", "binary frames arrive as ArrayBuffers");
  ws.onopen();
  ws.onmessage({ data: bytes({ type: "geometry", cols: 132, rows: 40 }).buffer });
  ws.onmessage({ data: "hello" });
  ws.onmessage({ data: bytes("garbage").buffer });
  assert.deepEqual(sizes, [[132, 40]]);
  assert.deepEqual(term.written, ["hello"], "only text reaches the terminal");

  const ws2 = fakeSocket(), term2 = fakeTerm();
  termConnection({ connect: () => ws2, term: term2, typing: false, onState: () => {} });
  assert.equal(ws2.binaryType, undefined, "a socket that didn't ask keeps its default");
  ws2.onmessage({ data: bytes({ type: "geometry", cols: 132, rows: 40 }).buffer });
  assert.deepEqual(term2.written, []);
});

test("every terminal asks for the size and refits on each frame (Fit to my phone needs it locally too); the local page keeps its own size read", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("${paired ? withGeometry(r.ws) : withTalk(withGeometry(r.ws))}"), "every terminal opens with ?geometry=1 (paired, and local for Fit to my phone); this machine's with ?talk=1 too");
  assert.ok(src.includes("onGeometry: (cols, rows) =>"), "and resizes on its frames");
  assert.ok(src.includes("if (known && !paired) sizeTimer = setTimeout(followSize, 3000);"), "a local terminal still polls its own size too");
  assert.ok(src.includes('el.querySelector("#tsz")?.remove()'), "the size note goes once the size is known");
});
