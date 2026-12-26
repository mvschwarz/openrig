// A paired machine's agent this Studio doesn't type into: its terminal socket still reaches Core (the screen streams), but the viewer's
// keys and text never do, including bytes sent with the upgrade request and on a socket opened before the list changed. Another agent's
// socket passes everything, and so does a local agent's while it is running; one that quit to its shell gets no keys.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { PassThrough } from "node:stream";
import { terminalUpgrade } from "../server/host.mjs";

function frame(obj) {
  const data = Buffer.from(JSON.stringify(obj)), mask = Buffer.from([9, 8, 7, 6]), body = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) body[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, body]);
}
const SCROLL = frame({ type: "scroll", offset: 12 }), TEXT = frame({ type: "text", text: "MARK-TYPE" }), KEYS = frame({ type: "keys", keys: ["Enter"] });
const has = (hay, needle) => hay.indexOf(needle) >= 0;

/** Opens a socket through terminalUpgrade to a fake Core; `typing` decides. Writes `head` with the upgrade and `later` after it.
 *  Returns every byte Core received. */
async function through({ path, typing, head = Buffer.alloc(0), later = [], between = async () => {}, available = async () => true, roster = null }) {
  return await new Promise((resolve, reject) => {
    const got = [];
    const srv = net.createServer((s) => { s.on("data", (d) => got.push(d)); });
    const late = setTimeout(() => { srv.close(); reject(new Error("never reached Core")); }, 4000);
    srv.listen(0, "127.0.0.1", async () => {
      const cfg = { port: 1234, origins: ["http://127.0.0.1:1234"], terminalWs: true, owner: { name: "Fixture" }, daemon: `http://127.0.0.1:${srv.address().port}` };
      let first = true;
      const upgrade = terminalUpgrade(cfg, async () => (first ? (first = false, { list: [{ seat: "lead@lab", available: true }] }) : roster ? await roster() : { list: [{ seat: "lead@lab", available: await available() }] }), undefined,
        async (id, seat) => ({ ok: true, seat, machine: { id } }), typing, { recheckMs: 0, readMs: 60 });
      const client = new PassThrough();
      await upgrade({ url: path, headers: { host: "127.0.0.1:1234", origin: "http://127.0.0.1:1234", "sec-websocket-key": "abcdefghijklmnop" } }, client, head);
      await new Promise((r) => setTimeout(r, 80));
      for (const f of later) { client.write(f); await new Promise((r) => setTimeout(r, 20)); await between(); }
      await new Promise((r) => setTimeout(r, 150));
      clearTimeout(late); client.destroy(); srv.close();
      resolve(Buffer.concat(got));
    });
  });
}
const PAIRED = "/api/studio/machines/box2/agents/helper%40ops/terminal/ws";

test("typing off: Core gets the upgrade and scroll-back, never keys or text, not even those sent with the upgrade", async () => {
  const got = await through({ path: PAIRED, typing: async () => "off", head: TEXT, later: [KEYS, SCROLL, TEXT] });
  assert.match(got.toString("latin1"), /^GET \/api\/terminal\/helper%40ops\?host=box2 HTTP\/1\.1\r\n/);
  assert.ok(has(got, SCROLL), "scroll-back reaches Core");
  assert.ok(!has(got, TEXT) && !has(got, KEYS), "no keys or text reach Core");
});

test("unknown (the list can't be read) is no typing too; an agent this Studio types into gets everything", async () => {
  const unknown = await through({ path: PAIRED, typing: async () => "unknown", later: [TEXT, SCROLL] });
  assert.ok(has(unknown, SCROLL) && !has(unknown, TEXT));
  const on = await through({ path: PAIRED, typing: async () => "on", head: KEYS, later: [TEXT, SCROLL] });
  assert.ok(has(on, KEYS) && has(on, TEXT) && has(on, SCROLL));
});

test("an open socket loses typing the moment the list says so", async () => {
  let state = "on", n = 0;
  const first = frame({ type: "text", text: "BEFORE" }), after = frame({ type: "text", text: "AFTER" });
  const got = await through({ path: PAIRED, typing: async () => state, later: [first, after], between: async () => { if (++n === 1) state = "off"; } });
  assert.ok(has(got, first), "typed while on"); assert.ok(!has(got, after), "refused after the change, on the same socket");
});

test("the open socket asks with stale: true, so a slow list read never holds a key", async () => {
  const asked = [];
  await through({ path: PAIRED, typing: async (id, seat, o) => { asked.push(o); return "on"; }, later: [TEXT] });
  assert.ok(asked.length > 0 && asked.every((o) => o?.stale === true));
});

const LOCAL = "/api/studio/agents/lead%40lab/terminal/ws";
test("a local agent that's running gets every frame (paired typing doesn't apply to it)", async () => {
  const got = await through({ path: LOCAL, typing: async () => "off", head: KEYS, later: [TEXT, SCROLL] });
  assert.match(got.toString("latin1"), /^GET \/api\/terminal\/lead%40lab HTTP\/1\.1\r\n/); assert.ok(has(got, KEYS) && has(got, TEXT) && has(got, SCROLL));
});

test("a local agent that quit to its shell since the socket opened gets no more keys or text; scroll-back still passes", async () => {
  let running = true, n = 0;
  const before = frame({ type: "text", text: "BEFORE" }), after = frame({ type: "text", text: "echo AFTER" });
  const got = await through({ path: LOCAL, available: async () => running, later: [before, after, KEYS, SCROLL],
    between: async () => { if (++n === 1) running = false; } });
  assert.ok(has(got, before), "typed while it ran");
  assert.ok(!has(got, after) && !has(got, KEYS), "nothing typed reaches the shell it left behind");
  assert.ok(has(got, SCROLL), "scroll-back still reaches Core");
});

test("a roster read that fails or is slow keeps the last known state: a busy machine never swallows a running agent's keys", async () => {
  const failed = await through({ path: LOCAL, available: async () => { throw new Error("roster down"); }, later: [TEXT, SCROLL] });
  assert.ok(has(failed, TEXT) && has(failed, SCROLL), "a failed read keeps 'running'");
  const slow = await through({ path: LOCAL, available: () => new Promise(() => {}), later: [KEYS] });
  assert.ok(has(slow, KEYS), "a read that never answers doesn't hold the key past the bound");
});

test("a slow roster is read once at a time: keys during a stalled read all reach Core, in order, with one read", async () => {
  let reads = 0;
  const f = (n) => frame({ type: "text", text: `K${n}` }), frames = [1, 2, 3, 4, 5].map(f);
  const got = await through({ path: LOCAL, later: frames, available: () => { reads++; return new Promise(() => {}); } });
  assert.equal(reads, 1, "one read in flight, however many keys came");
  const at = frames.map((x) => got.indexOf(x));
  assert.ok(at.every((i) => i >= 0), "every key reached Core (the last known state is running)");
  assert.deepEqual([...at].sort((a, b) => a - b), at, "in the order they were typed");
});

test("a roster that answers 'the rig couldn't be read' keeps the last known state; only a readable 'not available' stops keys", async () => {
  const got = await through({ path: LOCAL, later: [TEXT, SCROLL], roster: async () => ({ why: "Core is busy", list: [] }) });
  assert.ok(has(got, TEXT), "an unreadable answer doesn't drop a running agent's keys");
  const rigUnread = await through({ path: LOCAL, later: [KEYS], roster: async () => ({ list: [], unread: [{ rig: "lab", why: "busy" }] }) });
  assert.ok(has(rigUnread, KEYS), "nor does the seat's rig listed as unread");
});

test("after a quit is seen, a failed read keeps 'not running': keys stay out of the shell", async () => {
  let step = 0;
  const before = frame({ type: "text", text: "BEFORE" }), after = frame({ type: "text", text: "echo AFTER" });
  const got = await through({ path: LOCAL, later: [before, KEYS, after],
    available: async () => { step++; if (step === 1) return false; throw new Error("roster down"); } });
  assert.ok(!has(got, before) && !has(got, KEYS) && !has(got, after), "once not running, an unreadable roster never lets keys back in");
});
