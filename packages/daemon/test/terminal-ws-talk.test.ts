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
      // The broker's own read before a composer Send (an empty prompt: nothing waiting there).
      capturePaneScreen: async () => ["", RULE, "❯ ", RULE, "  ? for shortcuts"].join("\n"),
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
      // The rest of a refused ! line is held back too (it reached the agent as a request, and the agent ran it); its Enter ends it unsent.
      ws.send(JSON.stringify({ type: "text", text: "!" }));
      ws.send(JSON.stringify({ type: "text", text: "touch /tmp/x" }));
      ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      ws.send(JSON.stringify({ type: "text", text: "hi there" }));
      ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      ws.send(JSON.stringify({ type: "keys", keys: ["C-d"] }));
      await vi.waitFor(() => expect(sent).toEqual(["text:hi there", "keys:Enter"]), { timeout: 1000 });
      await vi.waitFor(() => expect(got.join("")).toContain(TALK_WORDS.leave("Ctrl-D")), { timeout: 1000 });
      expect(got.join("")).toContain("Talk doesn't send lines that start with !");
    } finally { ws.close(); }
  });

  it("Talk with ?talk=1: lines come as binary JSON frames beside the terminal, never written into it, and the front is said", async () => {
    mode = "talk"; fg = "claude"; sent.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/terminal/seat-a?token=${TOKEN}&talk=1`);
    ws.binaryType = "arraybuffer";
    const text: string[] = [], frames: Record<string, unknown>[] = [];
    ws.onmessage = (e) => { if (typeof e.data === "string") text.push(e.data); else frames.push(JSON.parse(new TextDecoder().decode(e.data as ArrayBuffer))); };
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("open failed")); });
    try {
      await vi.waitFor(() => expect(frames).toContainEqual({ type: "talk-front", shell: false }), { timeout: 1000 });
      ws.send(JSON.stringify({ type: "text", text: "!" }));
      ws.send(JSON.stringify({ type: "text", text: "x" }));
      // The held "x" is told again here (the line beside the terminal just stays), never in the stream.
      await vi.waitFor(() => expect(frames.filter((f) => f.type === "talk").map((f) => f.why)).toEqual(["bang", "bang"]), { timeout: 1000 });
      expect(String(frames.find((f) => f.type === "talk")?.line)).toMatch(/^Talk doesn't send lines that start with ! \(they'd run on .+ directly\)\./);
      expect(text.join("")).not.toContain("Talk doesn't send");
      expect(sent).toEqual([]);
      fg = "zsh";
      await vi.waitFor(() => expect(frames).toContainEqual({ type: "talk-front", shell: true, why: "quit", line: TALK_WORDS.quit }), { timeout: 5000 });
    } finally { ws.close(); fg = "claude"; }
  }, 10_000);

  it("Talk judges a composer Send with its Enter, and a Send it refuses comes back to the composer, so its words aren't lost", async () => {
    mode = "talk"; fg = "claude"; sent.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/terminal/seat-a?token=${TOKEN}&talk=1&geometry=1`);
    ws.binaryType = "arraybuffer";
    const frames: Record<string, unknown>[] = [];
    ws.onmessage = (e) => { if (typeof e.data !== "string") frames.push(JSON.parse(new TextDecoder().decode(e.data as ArrayBuffer))); };
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("open failed")); });
    try {
      await vi.waitFor(() => expect(frames).toContainEqual({ type: "talk-front", shell: false }), { timeout: 1000 });
      ws.send(JSON.stringify({ type: "text", text: "!ls", submit: true, id: "s9", pictures: 0 }));
      await vi.waitFor(() => expect(frames.filter((f) => f.type === "input")).toEqual([{ type: "input", sent: false, why: "talk_bang", staged: false, id: "s9" }]), { timeout: 1000 });
      expect(frames.some((f) => f.type === "talk" && f.why === "bang")).toBe(true);   // and Talk's own line beside the terminal
      expect(sent).toEqual([]);
      // Ordinary words go, with their Enter; Talk's line is empty again after it, so the next "!" starts a line and is refused.
      ws.send(JSON.stringify({ type: "text", text: "hello there", submit: true, id: "s10", pictures: 0 }));
      await vi.waitFor(() => expect(sent).toEqual(["text:hello there", "keys:Enter"]), { timeout: 1000 });
      ws.send(JSON.stringify({ type: "text", text: "!" }));
      await vi.waitFor(() => expect(frames.filter((f) => f.type === "talk" && f.why === "bang")).toHaveLength(2), { timeout: 1000 });
      expect(sent).toEqual(["text:hello there", "keys:Enter"]);
    } finally { ws.close(); }
  }, 10_000);

  it("Talk: a plain terminal (a shell in front) is view-only, and says so", async () => {
    mode = "talk"; fg = "zsh"; sent.length = 0;
    const { ws, got } = await open();
    try {
      ws.send(JSON.stringify({ type: "text", text: "ls" }));
      await vi.waitFor(() => expect(got.join("")).toContain("A plain terminal is view-only in Talk. Full terminal lets you type."), { timeout: 1000 });
      expect(sent).toEqual([]);
    } finally { ws.close(); fg = "claude"; }
  });

  it("CodeRabbit on #5770: in Full terminal the front is still said as it is (an agent that quit reads as quit)", async () => {
    mode = "full"; fg = "claude"; sent.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/terminal/seat-a?token=${TOKEN}&talk=1`);
    ws.binaryType = "arraybuffer";
    const frames: Record<string, unknown>[] = [];
    ws.onmessage = (e) => { if (typeof e.data !== "string") frames.push(JSON.parse(new TextDecoder().decode(e.data as ArrayBuffer))); };
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("open failed")); });
    try {
      await vi.waitFor(() => expect(frames).toContainEqual({ type: "talk-front", shell: false }), { timeout: 1000 });
      fg = "zsh";
      await vi.waitFor(() => expect(frames).toContainEqual({ type: "talk-front", shell: true, why: "quit", line: TALK_WORDS.quit }), { timeout: 5000 });
    } finally { ws.close(); fg = "claude"; mode = "talk"; }
  }, 10_000);

  it("CodeRabbit on #5770: a ! line held in Talk is let go once input went through Full terminal", async () => {
    mode = "talk"; fg = "claude"; sent.length = 0;
    const { ws } = await open();
    try {
      ws.send(JSON.stringify({ type: "text", text: "!" }));
      await new Promise((r) => setTimeout(r, 50));
      mode = "full";
      ws.send(JSON.stringify({ type: "keys", keys: ["C-u"] }));
      await vi.waitFor(() => expect(sent).toEqual(["keys:C-u"]), { timeout: 1000 });
      mode = "talk";
      ws.send(JSON.stringify({ type: "text", text: "hello" }));
      await vi.waitFor(() => expect(sent).toEqual(["keys:C-u", "text:hello"]), { timeout: 1000 });
    } finally { ws.close(); mode = "talk"; }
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
