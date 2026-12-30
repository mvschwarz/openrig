// The viewer's half of a terminal socket, read frame by frame: an agent this Studio doesn't type into keeps its screen but never gets keys.
import test from "node:test";
import assert from "node:assert/strict";
import { wsInputFilter } from "../server/places/lib/ws-input-filter.mjs";
import { watchFrame } from "../server/places/lib/protected-seats.mjs";

/** A client (masked) frame, as a browser sends it. */
function frame(payload, { opcode = 1, fin = true, mask = Buffer.from([1, 2, 3, 4]) } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload));
  const len = data.length, head = len < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | len])
    : len < 65536 ? Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126]), Buffer.from([len >> 8, len & 255])])
    : (() => { const h = Buffer.alloc(10); h[0] = (fin ? 0x80 : 0) | opcode; h[1] = 0x80 | 127; h.writeBigUInt64BE(BigInt(len), 2); return h; })();
  const body = Buffer.alloc(len); for (let i = 0; i < len; i++) body[i] = data[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, body]);
}
/** Feed chunks through a filter; what came out, what was dropped, and whether it ended the socket. */
async function run(chunks, allow) {
  const dropped = [], bad = [], out = [];
  const f = wsInputFilter({ allow, onDrop: (p) => dropped.push(p.toString()), onBad: (w) => bad.push(w) });
  f.on("data", (c) => out.push(c)); f.on("error", () => {});
  for (const c of chunks) { if (f.destroyed) break; await new Promise((res) => f.write(c, res)); }
  await new Promise((res) => setImmediate(res));
  return { out: Buffer.concat(out), dropped, bad, destroyed: f.destroyed };
}
const watchOnly = (p) => watchFrame(p);

test("a watcher's scroll passes byte for byte; keys and text are dropped whole; pings and the close pass at once", async () => {
  const scroll = frame({ type: "scroll", offset: 30 }), keys = frame({ type: "keys", keys: ["Enter"] }), text = frame({ type: "text", text: "MARK-1" });
  const ping = frame("", { opcode: 0x9 }), close = frame(Buffer.from([0x03, 0xe8]), { opcode: 0x8 });
  const r = await run([Buffer.concat([scroll, keys, ping, text, scroll, close])], watchOnly);
  assert.deepEqual(r.out, Buffer.concat([scroll, ping, scroll, close]));
  assert.deepEqual(r.dropped, [JSON.stringify({ type: "keys", keys: ["Enter"] }), JSON.stringify({ type: "text", text: "MARK-1" })]);
  assert.equal(r.destroyed, false);
});

test("an agent this Studio types into: every frame passes unchanged", async () => {
  const all = Buffer.concat([frame({ type: "text", text: "hello" }), frame({ type: "keys", keys: ["C-c"] }), frame({ type: "scroll", offset: 1 })]);
  assert.deepEqual((await run([all], () => true)).out, all);
});

test("bytes split anywhere, even one at a time, read the same", async () => {
  const all = Buffer.concat([frame({ type: "text", text: "MARK-2" }), frame({ type: "scroll", offset: 5 })]);
  const r = await run([...all].map((b) => Buffer.from([b])), watchOnly);
  assert.deepEqual(r.out, frame({ type: "scroll", offset: 5 })); assert.deepEqual(r.dropped, [JSON.stringify({ type: "text", text: "MARK-2" })]);
});

test("a message in fragments is decided whole; a ping between its fragments passes first; 16-bit lengths read right", async () => {
  const body = JSON.stringify({ type: "text", text: "x".repeat(300) + "MARK-3" });
  const a = frame(body.slice(0, 200), { fin: false }), b = frame(body.slice(200), { opcode: 0x0 }), ping = frame("p", { opcode: 0x9 });
  const denied = await run([Buffer.concat([a, ping, b])], watchOnly);
  assert.deepEqual(denied.out, ping); assert.deepEqual(denied.dropped, [body]);
  const allowed = await run([Buffer.concat([a, ping, b])], () => true);
  assert.deepEqual(allowed.out, Buffer.concat([ping, a, b]), "the fragments go on as they came, after the ping that passed first");
});

test("decisions keep their order even when the check is slow", async () => {
  const m = [1, 2, 3].map((n) => frame({ type: "scroll", offset: n }));
  let n = 0;
  const r = await run([Buffer.concat(m)], async () => { await new Promise((res) => setTimeout(res, 15 - 5 * n++)); return true; });
  assert.deepEqual(r.out, Buffer.concat(m));
});

test("what isn't a client frame ends the socket: unmasked, a reserved opcode, a long or fragmented control frame, a message over the cap", async () => {
  const unmasked = Buffer.from([0x81, 0x02, 0x68, 0x69]);
  for (const [name, bytes] of [["unmasked", unmasked], ["reserved opcode", frame("x", { opcode: 0x3 })], ["fragmented ping", frame("x", { opcode: 0x9, fin: false })],
    ["continuation first", frame("x", { opcode: 0x0 })]]) {
    const r = await run([bytes], () => true);
    assert.equal(r.destroyed, true, name); assert.equal(r.out.length, 0, `${name}: nothing passed`); assert.equal(r.bad.length, 1, name);
  }
  const f = wsInputFilter({ allow: () => true, max: 64 }); f.on("error", () => {});
  await new Promise((res) => f.write(frame("y".repeat(100)), res)); await new Promise((res) => setImmediate(res));
  assert.equal(f.destroyed, true, "over the cap");
});

test("Find reaches Core through every filter a watched seat's socket has, as scroll-back does; keys still don't", async () => {
  const find = frame({ type: "find", text: "error", index: 0 }), keys = frame({ type: "keys", keys: ["Enter"] });
  // host.mjs's two filters: an agent of this machine that isn't running, and a paired machine's seat with typing off or not known.
  const notRunning = async (/** @type {Buffer} */ p) => false || watchFrame(p);
  const typingOff = async (/** @type {Buffer} */ p) => /** @type {string} */ ("unknown") === "on" || watchFrame(p);
  for (const [name, allow] of [["an agent that isn't running", notRunning], ["a paired seat with typing off", typingOff]]) {
    const r = await run([Buffer.concat([find, keys])], allow);
    assert.deepEqual(r.out, find, `${name}: Find passes`); assert.deepEqual(r.dropped, [JSON.stringify({ type: "keys", keys: ["Enter"] })], `${name}: keys don't`);
  }
});

test("revoked while a message is being decided (the sign-in ended): it never goes on, and nothing after it does", async () => {
  let decide; const pending = new Promise((r) => { decide = r; });
  const out = [], f = wsInputFilter({ allow: () => pending });
  f.on("data", (c) => out.push(c)); f.on("error", () => {});
  f.write(frame({ type: "text", text: "rm -rf build" }));
  await new Promise((r) => setImmediate(r));
  f.revoke();
  decide(true);
  await new Promise((r) => setImmediate(r));
  f.write(frame({ type: "text", text: "after" }));
  await new Promise((r) => setImmediate(r));
  assert.equal(Buffer.concat(out).length, 0, "nothing reached the upstream");
});

test("revoked under backpressure: frames already decided but still waiting for a slow upstream never reach it", async () => {
  const { Writable } = await import("node:stream");
  const got = []; let release = null;
  // An upstream that takes one chunk and then waits: the filter's readable side fills behind it.
  const up = new Writable({ highWaterMark: 1, write(chunk, _enc, cb) { got.push(Buffer.from(chunk)); release = cb; } });
  const f = wsInputFilter({ allow: () => true });
  f.pipe(up);
  for (let i = 0; i < 5; i++) f.write(frame({ type: "text", text: `line ${i}` }));
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  const before = got.length;
  assert.ok(before >= 1 && before < 5, `the upstream holds back (${before} taken)`);
  f.revoke();
  for (let i = 0; i < 5 && release; i++) { const cb = release; release = null; cb(); await new Promise((r) => setImmediate(r)); }
  assert.equal(got.length, before, "nothing more reached the upstream after sign-out");
});
