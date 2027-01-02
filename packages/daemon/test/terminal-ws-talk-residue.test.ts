import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";

// After Talk refuses a line, nothing of it may stay in the agent's input: the next message delivered to the agent is typed onto whatever
// is there and submitted with it. Seen on a Codex Operator: "!ls" was refused at its Enter, the "! ls" stayed in Codex's shell mode, and the
// next delivered message ran as shell commands ("/bin/bash: line 1: lsFrom:: command not found"). This pane is a stand-in composer that
// keeps what's typed into it, as the agent's input does, and a delivery that types onto it and presses Enter, as Core's delivery does.
const TOKEN = "talk-residue-token";
const PORT = 19897;
const RULE = "─".repeat(60);
let box = "";
const submitted: string[] = [];
const leases: string[] = [];
// A focus report goes to the agent, which takes it as focus, never as typing.
const type = (s: string) => { box += s.replace(/\x1b\[[IO]/g, ""); };
const press = (k: string) => {
  if (k === "Enter" || k === "C-m") { submitted.push(box); box = ""; return; }
  if (k === "C-u") { box = ""; return; }
  if (k === "BSpace") { box = box.slice(0, -1); return; }
  if (k === "") return;
  if (/^[A-Z][a-z]|^[CMS]-/.test(k)) return;   // other named keys: nothing typed
  type(k);   // a key string that isn't a key name is typed literally (tmux send-keys without -l)
};
// The agent's screen: its input line between two rules; a line starting with "!" is drawn as the harness's shell mode.
const screen = () => ["  ● Done.", "", RULE, box.startsWith("!") ? `! ${box.slice(1)}` : `❯ ${box}`, RULE, "  ? for shortcuts"].join("\n");
let server: ServerType;

beforeAll(async () => {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("tmuxAdapter" as never, {
      hasSession: async () => true,
      setWindowOption: async () => ({ ok: true }),
      startPipePane: async () => ({ ok: true }),
      stopPipePane: async () => ({ ok: true }),
      resizeWindow: async () => ({ ok: true }),
      getPaneCommand: async () => "codex",
      // The seat's delivery lease (SeatDeliveryGuard.exclusive): typed deliveries take it, so a clear run under it can't be typed over.
      deliveryGuard: { maybeTarget: (name: string) => ({ nodeId: `node:${name}` }), exclusive: async <T,>(nodeId: string, fn: () => T | Promise<T>) => { leases.push(nodeId); return fn(); } },
      capturePaneContent: async () => screen(),
      // No composer snapshot: Codex's composer reader often can't say, and Talk reads the screen instead.
      sendKeys: async (_n: string, keys: string[]) => { for (const k of keys) press(k); return { ok: true }; },
      sendText: async (_n: string, text: string) => { type(text); return { ok: true }; },
    });
    await next();
  });
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: TOKEN, terminalMode: () => "talk" });
  server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
  injectWebSocket(server);
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
});
afterAll(() => { server?.close(); });

async function open() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/terminal/seat-op?token=${TOKEN}&talk=1`);
  ws.binaryType = "arraybuffer";
  const frames: Record<string, unknown>[] = [];
  ws.onmessage = (e) => { if (typeof e.data !== "string") frames.push(JSON.parse(new TextDecoder().decode(e.data as ArrayBuffer))); };
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("open failed")); });
  return { ws, frames };
}
const settle = () => new Promise((r) => setTimeout(r, 400));
// Core's delivery of a message from another agent: typed onto the agent's input, then Enter.
const deliver = (text: string) => { type(text); press("Enter"); };

describe("Talk leaves nothing of a refused line in the agent's input", () => {
  it("a ! line typed key by key after a focus report: nothing of it reaches the input, so a delivered message is submitted alone", async () => {
    box = ""; submitted.length = 0;
    const { ws, frames } = await open();
    try {
      // The terminal's focus report (the agent turned focus events on), then "!ls" and Enter, one key per frame as Studio sends them.
      ws.send(JSON.stringify({ type: "text", text: "\x1b[I" }));
      for (const k of ["!", "l", "s", "Enter"]) ws.send(JSON.stringify({ type: "keys", keys: [k] }));
      await vi.waitFor(() => expect(frames.some((f) => f.type === "talk" && f.why === "bang")).toBe(true), { timeout: 2000 });
      await settle();
      expect(box).toBe("");
      deliver("From: operator-human@kernel\nQA hello");
      expect(submitted).toEqual(["From: operator-human@kernel\nQA hello"]);
      expect(submitted.some((s) => s.startsWith("!") || s.includes("lsFrom:"))).toBe(false);
    } finally { ws.close(); }
  });

  it("/exit typed key by key reaches the input (only its Enter would leave): refused at Enter; where the input can't be read it isn't cleared blind, and the viewer is told it may still be there, with the line", async () => {
    box = ""; submitted.length = 0; leases.length = 0;
    const { ws, frames } = await open();
    try {
      for (const k of ["/", "e", "x", "i", "t", "Enter"]) ws.send(JSON.stringify({ type: "keys", keys: [k] }));
      await vi.waitFor(() => expect(frames.some((f) => f.type === "talk" && f.why === "leave")).toBe(true), { timeout: 2000 });
      const line = String(frames.find((f) => f.type === "talk" && f.why === "leave")?.line);
      // This stand-in has no composer reader (as Codex's often can't say): nothing is sent over the input, and nothing is claimed.
      expect(line).toContain("may still be in the agent's input: \"/exit\"");
      expect(line).not.toContain("is cleared");
      expect(box).toBe("/exit");
      // The look ran under the seat's delivery lease: a delivery arriving meanwhile waits for it.
      expect(leases).toContain("node:seat-op");
    } finally { ws.close(); }
  });

});
