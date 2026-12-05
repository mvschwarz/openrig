import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import { WebSocket } from "ws";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { closeHttpServer, closeWebSocketServer, trackHttpServerResponses } from "../src/daemon-shutdown.js";

// The daemon's shutdown with a Terminal view open: the connections phase closes WebSocket clients beside the HTTP server,
// then the terminals' cleanup is awaited, as index.ts orders them. Real route, node-ws and HTTP server; synthetic tmux.

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close().catch(() => {}); });

async function daemonFixture(opts: { startPipe?: Promise<void>; stopPipe?: Promise<void> } = {}) {
  const state = { pipes: [] as string[], stops: 0 };
  const ok = async () => ({ ok: true as const });
  const tmux = {
    hasSession: async () => true, setWindowOption: ok, resizeWindow: ok, sendKeys: ok, sendText: ok,
    startPipePane: async (_name: string, outputPath: string) => { state.pipes.push(outputPath); await opts.startPipe; return { ok: true as const }; },
    stopPipePane: async () => { await opts.stopPipe; state.stops++; return { ok: true as const }; },
    capturePaneScreen: async () => "synthetic terminal", getPaneCursorPosition: async () => null, capturePaneContent: async () => "",
  };
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("tmuxAdapter" as never, tmux as never); await next(); });
  app.get("/slow", async (c) => { await new Promise((r) => setTimeout(r, 400)); return c.text("done"); });
  app.get("/events", () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("data: open\n\n")); },
  }), { headers: { "content-type": "text/event-stream" } }));
  const ws = createNodeWebSocket({ app });
  const closeTerminalSessions = registerTerminalWs(app, ws.upgradeWebSocket as never, { bearerToken: null });
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  ws.injectWebSocket(server);
  trackHttpServerResponses(server as never);
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  const stop = async () => {
    await Promise.all([closeHttpServer(server as never), closeWebSocketServer(ws.wss)]);
    await closeTerminalSessions();
  };
  return { state, port, stop };
}

async function heldTerminal(port: number): Promise<{ client: WebSocket; closed: Promise<number> }> {
  const client = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/drain-fixture`);
  const closed = new Promise<number>((resolve) => client.once("close", (code) => resolve(code)));
  await once(client, "message");
  return { client, closed };
}

describe("daemon shutdown with a Terminal view open", () => {
  it("closes a held terminal with going-away and stops its pipe before the next phase", async () => {
    const daemon = await daemonFixture();
    const { closed } = await heldTerminal(daemon.port);
    const began = Date.now();
    await daemon.stop();
    expect(Date.now() - began).toBeLessThan(2000);
    expect(await closed).toBe(1001);
    expect(daemon.state.stops).toBe(1);
    expect(fs.existsSync(daemon.state.pipes[0]!)).toBe(false);
  });

  it("terminates a client that never answers the close, after the short grace", async () => {
    const daemon = await daemonFixture();
    const socket = net.connect(daemon.port, "127.0.0.1");
    await once(socket, "connect");
    socket.write("GET /api/terminal/drain-fixture HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
      + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
    let received = "";
    socket.on("data", (chunk) => { received += chunk.toString("latin1"); });
    await vi.waitFor(() => expect(received).toContain("synthetic terminal"));
    const gone = once(socket, "close");
    const began = Date.now();
    await daemon.stop();
    await gone;
    expect(Date.now() - began).toBeGreaterThanOrEqual(200);
    expect(Date.now() - began).toBeLessThan(3000);
    expect(daemon.state.stops).toBe(1);
  });

  it("stops a pipe that was still opening when shutdown began", async () => {
    const startPipe = deferred();
    const daemon = await daemonFixture({ startPipe: startPipe.promise });
    const client = new WebSocket(`ws://127.0.0.1:${daemon.port}/api/terminal/drain-fixture`);
    client.on("error", () => {});
    await vi.waitFor(() => expect(daemon.state.pipes).toHaveLength(1));
    let stopped = false;
    const stopping = daemon.stop().then(() => { stopped = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect(stopped).toBe(false);
    startPipe.resolve();
    await stopping;
    expect(daemon.state.stops).toBe(1);
    expect(fs.existsSync(daemon.state.pipes[0]!)).toBe(false);
  });

  it("waits for a viewer's detach that is still stopping its pipe", async () => {
    const stopPipe = deferred();
    const daemon = await daemonFixture({ stopPipe: stopPipe.promise });
    const { client, closed } = await heldTerminal(daemon.port);
    client.close(1000, "viewer left");
    expect(await closed).toBe(1000);
    let stopped = false;
    const stopping = daemon.stop().then(() => { stopped = true; });
    await new Promise((r) => setTimeout(r, 300));
    expect(stopped).toBe(false);
    stopPipe.resolve();
    await stopping;
    expect(daemon.state.stops).toBe(1);
  });

  it("keeps HTTP and SSE draining as before beside a held terminal", async () => {
    const daemon = await daemonFixture();
    const { closed } = await heldTerminal(daemon.port);
    const events = await fetch(`http://127.0.0.1:${daemon.port}/events`);
    const eventsDone = events.text();
    const slow = fetch(`http://127.0.0.1:${daemon.port}/slow`);
    await new Promise((r) => setTimeout(r, 50));
    await daemon.stop();
    const answer = await slow;
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("done");
    expect(await eventsDone).toContain("data: open");
    expect(await closed).toBe(1001);
  });
});
