// A paired machine's file bytes reach the reader as they arrive. The read-through's deadline covers the far answer's headers, then
// a stall guard covers each gap between chunks, so a slow but steady transfer longer than the deadline completes. A reader that goes
// away aborts the far request. Real sockets on both sides: the far daemon is a plain HTTP server that sends its body in timed chunks.
import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve, type ServerType } from "@hono/node-server";
import { hostReadThrough } from "../src/domain/hosts/read-through.js";
import { remoteRawRequest } from "../src/domain/hosts/remote-daemon-http.js";
import type { HttpHostEntry } from "../src/domain/hosts/hosts-registry-reader.js";

const servers: Array<{ close: () => void }> = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });

/** A far daemon whose asset answer is `chunks` pieces of `size` bytes, `gapMs` apart; `hold` keeps the body open after them.
 *  `closed` resolves when the far request's socket closes (the reader's abort reaching it). */
function farServer(opts: { chunks: number; size: number; gapMs: number; hold?: boolean; status?: number; headers?: Record<string, string> }) {
  let closedResolve!: () => void;
  const closed = new Promise<void>((r) => { closedResolve = r; });
  const seen: Array<{ url: string; range: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", range: req.headers.range });
    req.socket.once("close", () => closedResolve());
    res.writeHead(opts.status ?? 206, { "Content-Type": "video/mp4", "Accept-Ranges": "bytes",
      "Content-Range": `bytes 0-${opts.chunks * opts.size - 1}/${opts.chunks * opts.size * 4}`, "Content-Length": String(opts.chunks * opts.size), ...opts.headers });
    let sent = 0;
    const tick = () => {
      if (res.destroyed) return;
      res.write(Buffer.alloc(opts.size, sent % 251));
      sent++;
      if (sent < opts.chunks) setTimeout(tick, opts.gapMs);
      else if (!opts.hold) res.end();
    };
    tick();
  });
  server.listen(0, "127.0.0.1");
  servers.push({ close: () => { server.closeAllConnections(); server.close(); } });
  const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, closed, seen, url };
}

const listening = (s: http.Server) => new Promise<void>((r) => (s.listening ? r() : s.once("listening", () => r())));

async function readAll(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  const reader = body.getReader();
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(Buffer.from(value)); }
  return Buffer.concat(parts);
}

describe("remoteRawRequest streams a file's bytes", () => {
  it("a steady transfer longer than the deadline completes: the deadline covers the headers, a stall guard each gap", async () => {
    const far = farServer({ chunks: 8, size: 16_384, gapMs: 40 });
    await listening(far.server);
    const host: HttpHostEntry = { id: "far", transport: "http", url: far.url() };
    const started = Date.now();
    const res = await remoteRawRequest(host, "/api/files/asset?root=r&path=a.mp4", { timeoutMs: 150, env: {}, as: "stream",
      headers: { Range: "bytes=0-" }, passHeaders: ["Content-Range", "Accept-Ranges", "Content-Length"] });
    expect(res.ok).toBe(true);
    if (!res.ok || !("bodyStream" in res)) throw new Error("no stream");
    expect(res.status).toBe(206);
    expect(res.headers).toMatchObject({ "Content-Range": "bytes 0-131071/524288", "Accept-Ranges": "bytes", "Content-Length": "131072" });
    const bytes = await readAll(res.bodyStream);
    expect(bytes.byteLength).toBe(8 * 16_384);
    expect(Date.now() - started).toBeGreaterThan(250);
    expect(far.seen[0]!.range).toBe("bytes=0-");
  });

  it("a reader that stops taking bytes for longer than the stall span isn't cut: the guard covers the far side, not the reader", async () => {
    const far = farServer({ chunks: 4, size: 16_384, gapMs: 30 });
    await listening(far.server);
    const res = await remoteRawRequest({ id: "far", transport: "http", url: far.url() }, "/api/files/asset", { timeoutMs: 150, env: {}, as: "stream" });
    if (!res.ok || !("bodyStream" in res)) throw new Error("no stream");
    const reader = res.bodyStream.getReader();
    let got = (await reader.read()).value!.byteLength;
    // A paused video, or a player that has buffered ahead: nothing is asked for three times the stall span.
    await new Promise((r) => setTimeout(r, 500));
    for (;;) { const { done, value } = await reader.read(); if (done) break; got += value.byteLength; }
    expect(got).toBe(4 * 16_384);
  });

  it("a far answer that stops sending fails the stream after the stall span, and the far request is closed", async () => {
    // It promises 4 KiB, sends 1 KiB, then nothing more.
    const far = farServer({ chunks: 1, size: 1024, gapMs: 10, hold: true, headers: { "Content-Length": "4096" } });
    await listening(far.server);
    const res = await remoteRawRequest({ id: "far", transport: "http", url: far.url() }, "/api/files/asset", { timeoutMs: 120, env: {}, as: "stream" });
    if (!res.ok || !("bodyStream" in res)) throw new Error("no stream");
    await expect(readAll(res.bodyStream)).rejects.toThrow();
    await far.closed;
  });

  it("a reader that cancels aborts the far request", async () => {
    const far = farServer({ chunks: 1000, size: 16_384, gapMs: 20 });
    await listening(far.server);
    const res = await remoteRawRequest({ id: "far", transport: "http", url: far.url() }, "/api/files/asset", { timeoutMs: 1000, env: {}, as: "stream" });
    if (!res.ok || !("bodyStream" in res)) throw new Error("no stream");
    const reader = res.bodyStream.getReader();
    await reader.read();
    await reader.cancel();
    await far.closed;
  });
});

describe("the read-through passes a paired machine's file bytes as they arrive", () => {
  async function edge(farUrl: string) {
    const app = new Hono();
    app.use("*", async (c, next) => {
      const set = c.set.bind(c) as (key: string, value: unknown) => void;
      set("hostRegistryLoader", () => ({ ok: true, registry: { hosts: [{ id: "far", transport: "http", url: farUrl }] } }));
      await next();
    });
    app.use("/api/*", hostReadThrough());
    const server: ServerType = await new Promise((r) => { const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => r(s)); });
    servers.push({ close: () => { (server as unknown as http.Server).closeAllConnections?.(); server.close(); } });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it("the first bytes and the range headers arrive while the far body is still being sent", async () => {
    // The far answer promises 8 KiB and sends the first 4 KiB, then holds the rest.
    const far = farServer({ chunks: 1, size: 4096, gapMs: 10, hold: true,
      headers: { "Content-Length": "8192", "Content-Range": "bytes 0-8191/32768" } });
    await listening(far.server);
    const base = await edge(far.url());
    const res = await fetch(`${base}/api/files/asset?root=r&path=a.mp4&host=far`, { headers: { Range: "bytes=0-8191" }, signal: AbortSignal.timeout(3000) });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 0-8191/32768");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value!.byteLength).toBeLessThanOrEqual(4096);
    expect(far.seen[0]).toEqual({ url: "/api/files/asset?root=r&path=a.mp4", range: "bytes=0-8191" });
    // The reader leaves: the far request is aborted, not read to its end.
    await reader.cancel();
    await far.closed;
  });
});
