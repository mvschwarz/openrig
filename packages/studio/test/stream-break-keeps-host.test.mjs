// An app's answer that breaks after its headers are out (its 30 s timeout, or the apps runtime closing mid-body) ends that one answer and
// never the host. Before, the apps proxy's body read rejected with nothing to catch it, and Node exits on an unhandled rejection: one
// slow app page took the whole Studio down until its service manager restarted it. Invented records; real sockets on 127.0.0.1.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, attachHost, pipeBody } from "../server/host.mjs";
import { studioServer } from "../server/http-server.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Harbor", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {} };

/** An apps runtime whose /api/slow sends its headers and one chunk, then drops the connection mid-body. */
async function brokenRuntime(t) {
  const s = http.createServer((req, res) => {
    if (req.url?.startsWith("/api/slow")) { res.writeHead(200, { "content-type": "text/plain" }); res.write("first part "); setTimeout(() => res.socket?.destroy(), 30); return; }
    res.writeHead(200, { "content-type": "text/plain" }); res.end("whole");
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  return `http://127.0.0.1:${s.address().port}`;
}

async function studio(t, sdkRuntime) {
  const cfg = { origins: [], dataDir: null, ...CFG, sdkRuntime };
  const h = await createHost(cfg, {});
  const s = attachHost(studioServer(), h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  cfg.port = s.address().port;
  return `http://127.0.0.1:${s.address().port}`;
}

/** Records unhandled rejections while `fn` runs (node:test would otherwise only see the process die). */
async function noUnhandled(fn) {
  const seen = []; const on = (e) => seen.push(e);
  process.on("unhandledRejection", on);
  try { await fn(); await new Promise((r) => setTimeout(r, 100)); } finally { process.off("unhandledRejection", on); }
  return seen;
}

test("an app answer cut off mid-body ends that answer only: no unhandled rejection, and the Studio answers the next request", async (t) => {
  const base = await studio(t, await brokenRuntime(t));
  const seen = await noUnhandled(async () => {
    const r = await fetch(`${base}/api/slow`);
    assert.equal(r.status, 200, "the headers went out before the break");
    await assert.rejects(r.text(), "the browser sees a cut-off answer, not a whole one");
  });
  assert.deepEqual(seen.map(String), [], "nothing escaped to the process");
  const again = await fetch(`${base}/api/whole`);
  assert.equal(again.status, 200); assert.equal(await again.text(), "whole", "the host is still up and still proxies");
});

test("a request whose handler rejects gets a 500 (or a closed connection once headers are out), never an unhandled rejection", async (t) => {
  const failing = Object.assign(async (req, res) => {
    if (req.url === "/after-headers") { res.writeHead(200); res.write("x"); }
    throw new Error("boom");
  }, { upgrade: async () => { throw new Error("boom"); } });
  const s = attachHost(studioServer(), failing);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => { s.closeAllConnections?.(); s.close(); });
  const base = `http://127.0.0.1:${s.address().port}`;
  const seen = await noUnhandled(async () => {
    const r = await fetch(`${base}/before-headers`);
    assert.equal(r.status, 500); assert.equal((await r.json()).why, "This machine hit a problem.");
    await assert.rejects((async () => (await fetch(`${base}/after-headers`)).text())(), "headers were out: the connection closes, never a whole answer");
  });
  assert.deepEqual(seen.map(String), []);
});

test("pipeBody: a whole body is written and ended; a body that errors destroys the response without throwing", async () => {
  const sink = () => { const out = { chunks: [], ended: false, destroyed: false, listeners: {} };
    return Object.assign(out, { write: (c) => out.chunks.push(Buffer.from(c).toString()), end: () => { out.ended = true; }, destroy: () => { out.destroyed = true; },
      once: (e, f) => { out.listeners[e] = f; }, off: (e) => { delete out.listeners[e]; } }); };
  const whole = sink();
  await pipeBody(whole, new Response("abc").body);
  assert.deepEqual([whole.chunks.join(""), whole.ended, whole.destroyed], ["abc", true, false]);
  const broken = sink();
  const body = new ReadableStream({ n: 0, pull(c) { if (this.n++ === 0) c.enqueue(new TextEncoder().encode("a")); else c.error(new DOMException("The operation was aborted due to timeout", "TimeoutError")); } });
  await pipeBody(broken, body);
  assert.deepEqual([broken.chunks.join(""), broken.ended, broken.destroyed], ["a", false, true], "the timeout's TimeoutError, as on the crashed host, is caught");
});

// A browser that left before the bytes began (a seek abandoned while that machine's answer started): its close has already fired, so
// the read is cancelled at once, never left running unread.
test("pipeBody: a browser already gone is never written to, and the read it would have taken is cancelled", async () => {
  let cancelled = false;
  const gone = { destroyed: true, chunks: [], write: (c) => gone.chunks.push(c), end: () => {}, destroy: () => {}, once: () => {}, off: () => {} };
  const body = new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode("x")); }, cancel() { cancelled = true; } });
  await pipeBody(gone, body);
  assert.equal(cancelled, true, "the read is cancelled"); assert.equal(gone.chunks.length, 0);
});
