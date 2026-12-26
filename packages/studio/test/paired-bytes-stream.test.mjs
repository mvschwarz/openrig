// A paired machine's file bytes (a course video, say) pass through Studio as they arrive. The fetch to Core has a deadline for
// Core's answer to begin, not for the whole body, so a long but steady transfer isn't cut; and the bytes are written to the
// browser only as fast as it takes them, so a slow reader doesn't make Studio hold the file.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { pipeBody, fetchBytesBegun } from "../server/host.mjs";

/** A body sent in pieces that fails, as a real fetch's body does, when its fetch's signal aborts. */
const slowBody = (pieces, gapMs, signal) => new ReadableStream({
  n: 0,
  start(c) { signal?.addEventListener("abort", () => { try { c.error(signal.reason); } catch { /* already closed */ } }, { once: true }); },
  async pull(c) { if (this.n >= pieces) return c.close(); if (this.n++ > 0) await new Promise((r) => setTimeout(r, gapMs)); if (!signal?.aborted) c.enqueue(new Uint8Array(1024)); },
});

test("the fetch for a file's bytes has a deadline for the answer to begin, not for the whole body", async () => {
  // Headers at once, then a body that takes ~300 ms: longer than the 100 ms deadline, and it still arrives whole.
  // The body honours its fetch's abort, so a deadline that still covered the whole body would fail this read.
  const steady = async (_u, init) => new Response(slowBody(7, 50, init.signal), { status: 206, headers: { "content-type": "video/mp4" } });
  const r = await fetchBytesBegun(steady, "http://core/api/files/asset?x", {}, 100);
  assert.equal(r.status, 206);
  assert.equal((await r.arrayBuffer()).byteLength, 7 * 1024);
  // An answer that doesn't begin within the deadline is aborted.
  const silent = (_u, init) => new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const started = Date.now();
  await assert.rejects(fetchBytesBegun(silent, "http://core/api/files/asset?x", {}, 100));
  assert.ok(Date.now() - started < 2000, "aborted at the deadline");
});

test("pipeBody writes no more while the browser's side is full, and goes on when it drains", async () => {
  let reads = 0;
  const body = new ReadableStream({ pull(c) { reads++; if (reads > 3) return c.close(); c.enqueue(new Uint8Array(8)); } }, { highWaterMark: 0 });
  const res = Object.assign(new EventEmitter(), { written: 0, ended: false, destroyed: false,
    write() { this.written++; return false; }, end() { this.ended = true; }, destroy() { this.destroyed = true; } });
  const done = pipeBody(res, body);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(res.written, 1, "one write, then it waits for drain");
  assert.equal(reads, 1, "nothing more is read from Core while it waits");
  res.emit("drain"); await new Promise((r) => setTimeout(r, 20));
  res.emit("drain"); await new Promise((r) => setTimeout(r, 20));
  res.emit("drain");
  await done;
  assert.equal(res.written, 3);
  assert.equal(res.ended, true);
});

test("pipeBody settles at once and cancels Core's answer when the browser left before piping began (an abandoned seek)", async () => {
  let cancelled = false, reads = 0;
  const body = new ReadableStream({ pull(c) { reads++; c.enqueue(new Uint8Array(8)); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  // The browser's request was dropped while Studio waited for Core's answer to begin: its close has already fired.
  const res = Object.assign(new EventEmitter(), { destroyed: true, write() { return false; }, end() {}, destroy() {} });
  const settled = await Promise.race([pipeBody(res, body).then(() => "settled"), new Promise((r) => setTimeout(() => r("still waiting"), 500))]);
  assert.equal(settled, "settled");
  assert.equal(cancelled, true, "Core's answer is cancelled, so its far request is aborted");
  assert.ok(reads <= 1);
});
