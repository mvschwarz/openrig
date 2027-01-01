import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";

// Talk's cleanup of a refused line, through the real socket and the pane's shared input queue, with two viewers on one seat. The stand-in
// pane keeps what it has taken in, in order ("applied"), apart from what it has drawn so far ("drawn"): a write succeeds before the agent
// redraws it, and a screen read shows only what's drawn. Cleanup's authority is the draft being this viewer's alone since its line began:
// another viewer's write since then ends it, however long ago that write was and whether or not it's drawn (no echo timer decides it).
const TOKEN = "talk-authority-token";
const PORT = 19898;
const RULE = "─".repeat(60);
let applied = "";
let drawn = "";
const redraw = () => { drawn = applied; };
const press = (k: string) => {
  if (k === "C-u") { applied = ""; return; }
  if (k === "BSpace") { applied = applied.slice(0, -1); return; }
  if (k === "Enter" || k === "C-m" || k === "C-e" || k === "") return;
  if (/^[A-Z][a-z]|^[CMS]-/.test(k)) return;
  applied += k;
};
const screen = () => ["  ● Done.", "", RULE, `❯ ${drawn}`, RULE, "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n");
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
      getPaneCommand: async () => "claude",
      capturePaneContent: async () => screen(),
      // Core's composer reader reads the drawn screen, as it reads tmux's capture.
      captureSessionComposerSnapshot: async () => ({ screen: screen(), cursor: { x: 2 + drawn.length, y: 3, width: 80, height: 24 }, inMode: false }),
      sendKeys: async (_n: string, keys: string[]) => { for (const k of keys) press(k); return { ok: true }; },
      sendText: async (_n: string, text: string) => { applied += text; return { ok: true }; },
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
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/terminal/seat-a?token=${TOKEN}&talk=1`);
  ws.binaryType = "arraybuffer";
  const frames: Record<string, unknown>[] = [];
  ws.onmessage = (e) => { if (typeof e.data !== "string") frames.push(JSON.parse(new TextDecoder().decode(e.data as ArrayBuffer))); };
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("open failed")); });
  return { ws, frames };
}
const typed = async (ws: WebSocket, ch: string, draw = true) => {
  const before = applied;
  ws.send(JSON.stringify({ type: "text", text: ch }));
  await vi.waitFor(() => expect(applied).toBe(before + ch), { timeout: 2000 });
  if (draw) redraw();
};

describe("Talk's cleanup authority is the draft's ownership, not an echo timer", () => {
  it("another viewer's write before the refusal, older than the echo window and never drawn: no cleanup key follows it", async () => {
    applied = ""; drawn = "";
    const a = await open(), b = await open();
    try {
      for (const ch of "/exit") await typed(a.ws, ch);
      // B's keystroke is taken in by the pane but not drawn yet; the screen still shows "/exit".
      await typed(b.ws, "x", false);
      expect(drawn).toBe("/exit");
      await new Promise((r) => setTimeout(r, 700));   // well past the half second an echo timer would have waited
      a.ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      await vi.waitFor(() => expect(a.frames.some((f) => f.type === "talk" && f.why === "leave")).toBe(true), { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 300));
      // B's "x" is still in the pane's input: nothing erased it.
      expect(applied).toBe("/exitx");
      const line = String(a.frames.find((f) => f.type === "talk" && f.why === "leave")?.line ?? "");
      expect(line).toContain("Someone else typed into the agent's input");
    } finally { a.ws.close(); b.ws.close(); }
  });

  it("control: with no other viewer writing during the draft, the refused line is cleared through the queue", async () => {
    applied = ""; drawn = "";
    const a = await open();
    try {
      for (const ch of "/exit") await typed(a.ws, ch);
      // The stand-in redraws as soon as cleanup's keys are taken in.
      const redrawing = setInterval(redraw, 20);
      try {
        a.ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
        await vi.waitFor(() => expect(a.frames.some((f) => f.type === "talk" && f.why === "leave")).toBe(true), { timeout: 3000 });
      } finally { clearInterval(redrawing); }
      expect(applied).toBe("");
      const line = String(a.frames.find((f) => f.type === "talk" && f.why === "leave")?.line ?? "");
      expect(line).toContain("That line is cleared from the agent's input");
    } finally { a.ws.close(); }
  });
});
