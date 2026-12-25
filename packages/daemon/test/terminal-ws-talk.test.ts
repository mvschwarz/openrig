import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { TALK_WORDS, type TerminalMode } from "../src/terminal/talk-gate.js";

// The agent terminal's socket in Talk (the default) and Full terminal: a refused key gets one line to this viewer and never reaches
// tmux; Full terminal passes it, as before; a mode change applies to an open socket at its next frame.
const TOKEN = "talk-test-token";
const PORT = 19893;
const RULE = "─".repeat(60);
let mode: TerminalMode = "talk";
let fg = "claude";
const sent: string[] = [];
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
      getPaneCommand: async () => fg,
      capturePaneContent: async () => ["", RULE, "❯ ", RULE, "  ? for shortcuts"].join("\n"),
      // The broker's own empty refresh on attach (sendKeys ["", ""]) isn't a viewer's input.
      sendKeys: async (_n: string, keys: string[]) => { if (keys.some((k) => k !== "")) sent.push(`keys:${keys.join(",")}`); return { ok: true }; },
      sendText: async (_n: string, text: string) => { sent.push(`text:${text}`); return { ok: true }; },
    });
    await next();
  });
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: TOKEN, terminalMode: () => mode });
  server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
  injectWebSocket(server);
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
});
afterAll(() => { server?.close(); });

async function open() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/terminal/seat-a?token=${TOKEN}`);
  const got: string[] = [];
  ws.onmessage = (e) => { got.push(String(e.data)); };
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("open failed")); });
  return { ws, got };
}

describe("agent terminal: Talk and Full terminal", () => {
  it("Talk: a ! that starts a line never reaches tmux, and the viewer is told why; ordinary words do", async () => {
    mode = "talk"; fg = "claude"; sent.length = 0;
    const { ws, got } = await open();
    try {
      ws.send(JSON.stringify({ type: "text", text: "!" }));
      ws.send(JSON.stringify({ type: "text", text: "hi there" }));
      ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      ws.send(JSON.stringify({ type: "keys", keys: ["C-d"] }));
      await vi.waitFor(() => expect(sent).toEqual(["text:hi there", "keys:Enter"]), { timeout: 1000 });
      await vi.waitFor(() => expect(got.join("")).toContain(TALK_WORDS.leave), { timeout: 1000 });
      expect(got.join("")).toContain(TALK_WORDS.bang);
    } finally { ws.close(); }
  });

  it("Talk: a plain terminal (a shell in front) is view-only, and says so", async () => {
    mode = "talk"; fg = "zsh"; sent.length = 0;
    const { ws, got } = await open();
    try {
      ws.send(JSON.stringify({ type: "text", text: "ls" }));
      await vi.waitFor(() => expect(got.join("")).toContain("A plain terminal is view-only in Talk. Full terminal lets you type."), { timeout: 1000 });
      expect(sent).toEqual([]);
    } finally { ws.close(); fg = "claude"; }
  });

  it("Full terminal passes everything, and a change applies to an open socket at its next frame", async () => {
    mode = "talk"; fg = "claude"; sent.length = 0;
    const { ws } = await open();
    try {
      ws.send(JSON.stringify({ type: "text", text: "!" }));
      await new Promise((r) => setTimeout(r, 50));
      mode = "full";
      ws.send(JSON.stringify({ type: "text", text: "!" }));
      ws.send(JSON.stringify({ type: "keys", keys: ["C-d"] }));
      await vi.waitFor(() => expect(sent).toEqual(["text:!", "keys:C-d"]), { timeout: 1000 });
    } finally { ws.close(); mode = "talk"; }
  });
});
