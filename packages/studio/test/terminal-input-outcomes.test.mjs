import test from "node:test";
import assert from "node:assert/strict";
import { termConnection, sendKeysOnce, pressUnstick } from "../web/places/agents/term-socket.mjs";
import { unstickRow } from "../web/places/agents/index.mjs";

function socket() {
  return { readyState: 0, sent: [], closed: false, send(frame) { this.sent.push(JSON.parse(frame)); }, close() { this.closed = true; } };
}
const answer = (ws, frame) => ws.onmessage({ data: new TextEncoder().encode(JSON.stringify(frame)).buffer });

test("a nonempty connecting flush notifies input once after opening, so the callback can send its fit", () => {
  const ws = socket(); let typed, conn, inputs = 0;
  const term = { options: {}, onData(fn) { typed = fn; }, write() {}, focus() {}, blur() {} };
  conn = termConnection({ connect: () => ws, term, typing: true, onState() {}, onInput() {
    inputs++; assert.equal(conn.state, "open"); conn.send({ type: "fit", cols: 40, rows: 20 });
  } });
  typed("a"); typed("b");
  ws.readyState = 1; ws.onopen();
  assert.equal(inputs, 1);
  assert.deepEqual(ws.sent, [{ type: "keys", keys: ["a", "b"] }, { type: "fit", cols: 40, rows: 20 }]);
  conn.close();
});

test("empty, overflowed and failed connecting flushes never claim input was sent", () => {
  for (const kind of ["empty", "overflow", "failed"]) {
    const ws = socket(); let typed, inputs = 0;
    if (kind === "failed") ws.send = () => { throw new Error("closed"); };
    const term = { options: {}, onData(fn) { typed = fn; }, write() {}, focus() {}, blur() {} };
    const conn = termConnection({ connect: () => ws, term, typing: true, onState() {}, onInput() { inputs++; } });
    if (kind !== "empty") typed(kind === "overflow" ? "a".repeat(5000) : "a");
    ws.readyState = 1; ws.onopen();
    assert.equal(inputs, 0, kind); conn.close();
  }
});

test("an attachment near its deadline gets a separate bounded write-acknowledgement phase", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  const ws = socket(); let outcome = "pending";
  const p = sendKeysOnce({ connect: () => ws, keys: ["C-c"], timeoutMs: 1000, deliveryTimeoutMs: 2000 }).then((value) => { outcome = value; return value; });
  t.mock.timers.tick(900); ws.onmessage({ data: "attached screen" });
  t.mock.timers.tick(101); await Promise.resolve();
  assert.equal(outcome, "pending"); assert.equal(ws.closed, false);
  const id = ws.sent[0].id; assert.equal(typeof id, "string");
  answer(ws, { type: "input", sent: true, id });
  assert.equal(await p, true); assert.equal(ws.closed, true);
});

test("elapsed linger never reports a queued key written or closes its last viewer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  const ws = socket(); let outcome = "pending";
  const p = sendKeysOnce({ connect: () => ws, keys: ["C-c"], deliveryTimeoutMs: 2000 }).then((value) => { outcome = value; return value; });
  ws.onmessage({ data: "attached screen" });
  t.mock.timers.tick(500); await Promise.resolve();
  assert.equal(outcome, "pending"); assert.equal(ws.closed, false);
  answer(ws, { type: "input", sent: true, id: "another-key" });
  await Promise.resolve(); assert.equal(outcome, "pending");
  answer(ws, { type: "input", sent: true, id: ws.sent[0].id });
  assert.equal(await p, true); assert.equal(ws.sent.length, 1);
});

test("one-shot keys distinguish refusal, uncertain disconnect and delivery timeout without replay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  for (const end of ["refused", "disconnect", "timeout"]) {
    const ws = socket();
    const p = sendKeysOnce({ connect: () => ws, keys: ["C-c"], deliveryTimeoutMs: 1000 });
    ws.onmessage({ data: "attached screen" });
    if (end === "refused") answer(ws, { type: "input", sent: false, why: "talk_quit", id: ws.sent[0].id, uncertain: false });
    else if (end === "disconnect") ws.onclose();
    t.mock.timers.tick(5000);
    assert.equal(await p, end === "refused" ? false : "uncertain", end);
    assert.equal(ws.sent.length, 1, "no key replay");
  }
});

test("an uncertain key outcome is never announced as sent", async () => {
  assert.deepEqual(await pressUnstick({ name: "interrupt", readAgent: async () => null, sendKeys: async () => "uncertain" }),
    { outcome: "uncertain", keepRow: true });
});

test("Interrupt stays pending across replacement rows and only one key is written", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  const saved = { document: globalThis.document, location: globalThis.location, WebSocket: globalThis.WebSocket };
  const children = () => ({ children: [], dataset: {}, setAttribute() {}, append(child) { this.children.push(child); }, querySelectorAll() { return this.children; } });
  globalThis.document = { createElement: () => children() };
  globalThis.location = { protocol: "http:", host: "example.test" };
  const writes = [];
  globalThis.WebSocket = class {
    constructor() { queueMicrotask(() => this.onmessage({ data: "screen" })); }
    send(data) { const frame = JSON.parse(data); writes.push(frame); queueMicrotask(() => answer(this, { type: "input", sent: true, id: frame.id })); }
    close() {}
  };
  let release, reads = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const state = {}, ctx = { api: async () => { reads++; return pending; } }, agent = { id: "seat@team", name: "Agent" };
  const button = (row) => row.children.find((b) => b.dataset.unstick === "interrupt");
  try {
    button(unstickRow(agent, ctx, () => {}, () => {}, state)).onclick();
    const replacement = unstickRow(agent, ctx, () => {}, () => {}, state);
    assert.equal(button(replacement).disabled, true, "a replacement row sees the pending press");
    button(replacement).onclick();
    assert.equal(reads, 1, "even a stale click handler cannot start another key");
    release({ ws: "/terminal" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes.length, 1);
    assert.equal(state.unstickPending, false);
    assert.equal(button(unstickRow(agent, ctx, () => {}, () => {}, state)).disabled, true, "settlement starts the shared cooldown");
  } finally {
    release({ ws: "/terminal" }); await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(6000); await new Promise((resolve) => setImmediate(resolve));
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete globalThis[name]; else globalThis[name] = value; }
  }
});
