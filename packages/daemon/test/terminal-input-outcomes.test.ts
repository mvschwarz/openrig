import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]).toString("base64");
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of cleanup.splice(0)) await stop(); });
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };

async function fixture(overrides: Record<string, unknown> = {}, mode: "talk" | "full" = "full", geometry = true) {
  const calls: string[] = [], frames: Record<string, unknown>[] = [];
  let handlers: any;
  const tmux = {
    hasSession: async () => true,
    setWindowOption: async () => ({ ok: true }), resizeWindow: async () => ({ ok: true }),
    startPipePane: vi.fn(async () => ({ ok: true })), stopPipePane: async () => ({ ok: true }),
    capturePaneScreen: async () => "screen", capturePaneContent: async () => "screen",
    getPaneCursorPosition: async () => null, getPaneCommand: async () => "claude",
    humanInput: async (_name: string, fn: () => Promise<void>) => fn(),
    sendText: async (_name: string, text: string) => { calls.push(`text:${text}`); return { ok: true }; },
    sendKeys: async (_name: string, keys: string[]) => { if (keys.some(Boolean)) calls.push(`keys:${keys.join(",")}`); return { ok: true }; },
    ...overrides,
  };
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("tmuxAdapter" as never, tmux); await next(); });
  const stop = registerTerminalWs(app, ((create: any) => (c: any) => { handlers = create(c); return new Response(null, { status: 426 }); }) as never,
    { bearerToken: null, terminalMode: () => mode });
  cleanup.push(stop);
  await app.request(`/api/terminal/seat?geometry=${geometry ? 1 : 0}`);
  const ws = { send(data: string | Uint8Array) { if (typeof data !== "string") frames.push(JSON.parse(new TextDecoder().decode(data))); }, close() {} };
  const input = (value: unknown) => handlers.onMessage({ data: JSON.stringify(value) }, ws);
  const image = () => app.request("/api/terminal/seat/image", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data: PNG }) });
  return { tmux, calls, frames, input, image, open: () => handlers.onOpen({}, ws), close: () => handlers.onClose() };
}

describe("terminal input ordering and outcomes", () => {
  it("the one-shot client keeps a real socket open until the delayed broker write is acknowledged", async () => {
    const { sendKeysOnce } = await import("../../studio/web/places/agents/term-socket.mjs");
    const started = deferred(), release = deferred();
    let writes = 0;
    const ok = async () => ({ ok: true });
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, {
        hasSession: async () => true, setWindowOption: ok, resizeWindow: ok, startPipePane: ok, stopPipePane: ok,
        sendText: ok, capturePaneScreen: async () => "attached screen", capturePaneContent: async () => "screen", getPaneCursorPosition: async () => null,
        sendKeys: async (_name: string, keys: string[]) => {
          if (keys.includes("C-c")) { started.resolve(); await release.promise; writes++; }
          return { ok: true };
        },
      });
      await next();
    });
    const sockets = createNodeWebSocket({ app });
    const stop = registerTerminalWs(app, sockets.upgradeWebSocket as never, { bearerToken: null, terminalMode: () => "full" });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    sockets.injectWebSocket(server);
    await once(server, "listening");
    let result: unknown = "pending", socket!: WebSocket;
    const sent = sendKeysOnce({ connect: () => (socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/terminal/seat`)),
      keys: ["C-c"], timeoutMs: 3000, deliveryTimeoutMs: 3000 }).then((value: unknown) => { result = value; return value; });
    try {
      await started.promise;
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(result).toBe("pending"); expect(socket.readyState).toBe(WebSocket.OPEN); expect(writes).toBe(0);
      release.resolve();
      expect(await sent).toBe(true); expect(writes).toBe(1);
    } finally {
      release.resolve(); socket?.close(); await sent;
      for (const client of sockets.wss.clients) client.terminate();
      await stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([true, false])("ignores null and non-object frames, then accepts valid input (early=%s)", async (early) => {
    const f = await fixture();
    if (!early) await f.open();
    for (const value of [null, [], "text", 1, true]) await expect(f.input(value)).resolves.toBeUndefined();
    if (early) await expect(f.open()).resolves.toBeUndefined();
    await f.input({ type: "keys", keys: ["Enter"] });
    expect(f.calls).toEqual(["keys:Enter"]);
  });

  it("keeps a later HTTP image outside an earlier submit, including while Enter waits", async () => {
    const entering = deferred(), release = deferred(), calls: string[] = [];
    const f = await fixture({
      sendText: async (_name: string, text: string) => { calls.push(`text:${text}`); return { ok: true }; },
      sendKeys: async (_name: string, keys: string[]) => {
        if (keys.includes("Enter")) { entering.resolve(); await release.promise; calls.push("Enter"); }
        return { ok: true };
      },
    });
    await f.open();
    const submit = f.input({ type: "text", text: "earlier", submit: true, pictures: 0 });
    await entering.promise;
    const image = f.image();
    try {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls).toEqual(["text:earlier"]);
    } finally { release.resolve(); await submit; await image; }
    expect(calls[1]).toBe("Enter");
    expect(calls[2]).toMatch(/^text:/);
  });

  it("delivers an image without attaching or opening a terminal pipe", async () => {
    const f = await fixture();
    const response = await f.image();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ delivered: true });
    expect(f.calls).toHaveLength(1);
    expect(f.tmux.startPipePane).not.toHaveBeenCalled();
  });

  it("acknowledges a requested key only after its write resolves", async () => {
    const started = deferred(), release = deferred();
    const f = await fixture({ sendKeys: async (_name: string, keys: string[]) => {
      if (keys.includes("C-c")) { started.resolve(); await release.promise; }
      return { ok: true };
    } }, "full", false);
    await f.open();
    const input = f.input({ type: "keys", keys: ["C-c"], id: "key1" });
    await started.promise;
    expect(f.frames.filter((frame) => frame.type === "input")).toEqual([]);
    release.resolve(); await input;
    expect(f.frames.filter((frame) => frame.type === "input")).toEqual([{ type: "input", sent: true, id: "key1" }]);
  });

  it("reports Talk's refusal of a one-shot key without typing it", async () => {
    const f = await fixture({ getPaneCommand: async () => "zsh" }, "talk", false);
    await f.open();
    await f.input({ type: "keys", keys: ["C-c"], id: "key3" });
    expect(f.calls).toEqual([]);
    expect(f.frames.filter((frame) => frame.type === "input")).toEqual([{ type: "input", sent: false, why: "talk_plain", id: "key3", uncertain: false }]);
  });

  it.each(["input_guard_refused", "unknown"])("reports key failure %s with its own id and honest uncertainty", async (code) => {
    const f = await fixture({ sendKeys: async (_name: string, keys: string[]) => keys.includes("C-c") ? { ok: false, code, message: "not confirmed" } : { ok: true } });
    await f.open();
    await f.input({ type: "keys", keys: ["C-c"], id: "key2" });
    expect(f.frames.filter((frame) => frame.type === "input")).toEqual([{ type: "input", sent: false, why: code, id: "key2", uncertain: code === "unknown" }]);
  });
});
