import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { terminalRoutes } from "../src/routes/terminal.js";
import { TALK_AVAILABLE, readTerminalMode } from "../src/domain/terminal/terminal-mode.js";

// Talk isn't available in this release (terminal-mode.ts). The socket here is built as the daemon builds it, with no mode injected, so
// it reads the real setting: every frame reaches tmux as typed. No line is refused, and nothing is sent on a person's behalf (no Ctrl-U,
// no Backspace), so a refused line can't stay in the agent's input and join the next message: the path Talk's refusal took isn't run.
const TOKEN = "talk-exclusion-token";
const PORT = 19894;
const RULE = "─".repeat(60);
let composer = "";
let fg = "codex";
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
      capturePaneContent: async () => ["", RULE, `❯ ${composer}`, RULE, "  ? for shortcuts"].join("\n"),
      // The broker's own empty refresh on attach (sendKeys ["", ""]) isn't a viewer's input.
      sendKeys: async (_n: string, keys: string[]) => { if (keys.some((k) => k !== "")) sent.push(`keys:${keys.join(",")}`); return { ok: true }; },
      sendText: async (_n: string, text: string) => { sent.push(`text:${text}`); return { ok: true }; },
    });
    await next();
  });
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: TOKEN });
  server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
  injectWebSocket(server);
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
});
afterAll(() => { server?.close(); });

async function open(talk = true) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/terminal/seat-a?token=${TOKEN}${talk ? "&talk=1" : ""}`);
  ws.binaryType = "arraybuffer";
  const text: string[] = [], frames: Record<string, unknown>[] = [];
  ws.onmessage = (e) => { if (typeof e.data === "string") text.push(e.data); else frames.push(JSON.parse(new TextDecoder().decode(e.data as ArrayBuffer))); };
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("open failed")); });
  return { ws, text, frames };
}
const refusals = (frames: Record<string, unknown>[]) => frames.filter((f) => f.type === "talk");

describe("Talk excluded: this release's terminals are Full terminal", () => {
  it("the setting reads Full terminal, whatever was saved", () => {
    expect(TALK_AVAILABLE).toBe(false);
    expect(readTerminalMode().mode).toBe("full");
  });

  it("a refused line then a delivery: '!ls' and '/exit' reach the agent as typed, and the next message goes as sent, nothing added", async () => {
    composer = ""; fg = "codex"; sent.length = 0;
    const { ws, text, frames } = await open();
    try {
      for (const f of [{ type: "text", text: "!" }, { type: "text", text: "ls" }, { type: "keys", keys: ["Enter"] }, { type: "text", text: "/exit" }, { type: "keys", keys: ["Enter"] }]) ws.send(JSON.stringify(f));
      // A delivery, as a message arrives in the pane: text then Enter.
      ws.send(JSON.stringify({ type: "text", text: "From: ops-lead\nCheck the build." }));
      ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      await vi.waitFor(() => expect(sent).toEqual(["text:!", "text:ls", "keys:Enter", "text:/exit", "keys:Enter", "text:From: ops-lead\nCheck the build.", "keys:Enter"]), { timeout: 1000 });
      expect(refusals(frames)).toEqual([]);
      expect(text.join("")).not.toContain("Talk");
      expect(sent.some((s) => /C-u|BSpace|C-e/.test(s))).toBe(false);
    } finally { ws.close(); }
  });

  it("reconnect with input already there: Enter passes, and that input is left as it is (no keys of Talk's own)", async () => {
    composer = "!ls"; fg = "codex"; sent.length = 0;
    const { ws, frames } = await open();
    try {
      ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      await vi.waitFor(() => expect(sent).toEqual(["keys:Enter"]), { timeout: 1000 });
      expect(refusals(frames)).toEqual([]);
    } finally { ws.close(); composer = ""; }
  });

  it("two viewers, one changing the other's draft: each viewer's frames reach the pane as sent, in order, and nothing else does", async () => {
    composer = ""; fg = "claude"; sent.length = 0;
    const a = await open(), b = await open();
    try {
      a.ws.send(JSON.stringify({ type: "text", text: "/exit" }));
      await vi.waitFor(() => expect(sent).toEqual(["text:/exit"]), { timeout: 1000 });
      b.ws.send(JSON.stringify({ type: "keys", keys: ["C-u"] }));
      await vi.waitFor(() => expect(sent).toEqual(["text:/exit", "keys:C-u"]), { timeout: 1000 });
      b.ws.send(JSON.stringify({ type: "text", text: "a new draft" }));
      await vi.waitFor(() => expect(sent).toEqual(["text:/exit", "keys:C-u", "text:a new draft"]), { timeout: 1000 });
      a.ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      await vi.waitFor(() => expect(sent).toEqual(["text:/exit", "keys:C-u", "text:a new draft", "keys:Enter"]), { timeout: 1000 });
      expect([...refusals(a.frames), ...refusals(b.frames)]).toEqual([]);
    } finally { a.ws.close(); b.ws.close(); }
  });

  it("multiline input, a '!' on a later line included, goes whole, as typed", async () => {
    composer = ""; fg = "claude"; sent.length = 0;
    const { ws, frames } = await open();
    try {
      ws.send(JSON.stringify({ type: "text", text: "first line\\" }));
      ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      ws.send(JSON.stringify({ type: "text", text: "!second line" }));
      ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      await vi.waitFor(() => expect(sent).toEqual(["text:first line\\", "keys:Enter", "text:!second line", "keys:Enter"]), { timeout: 1000 });
      expect(refusals(frames)).toEqual([]);
    } finally { ws.close(); }
  });

  it("an agent that quit is still said (Stopped, Restart), in Full terminal's words; typing into its shell passes, as Full terminal does", async () => {
    composer = ""; fg = "claude"; sent.length = 0;
    const { ws, frames } = await open();
    try {
      await vi.waitFor(() => expect(frames).toContainEqual({ type: "talk-front", shell: false }), { timeout: 1000 });
      fg = "zsh";
      await vi.waitFor(() => expect(frames).toContainEqual({ type: "talk-front", shell: true, why: "quit", line: "The agent has quit, so this is now a plain command line. Restart it to talk to it again." }), { timeout: 5000 });
      ws.send(JSON.stringify({ type: "text", text: "ls" }));
      await vi.waitFor(() => expect(sent).toEqual(["text:ls"]), { timeout: 1000 });
      expect(refusals(frames)).toEqual([]);
    } finally { ws.close(); fg = "claude"; }
  }, 10_000);
});

describe("Talk excluded: the terminal mode route", () => {
  const app = () => { const a = new Hono(); a.route("/api/terminal", terminalRoutes({ bearerToken: TOKEN })); return a; };
  const post = (a: Hono, body: unknown) => a.request("/api/terminal/mode", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });

  it("reads Full terminal, with Talk not available", async () => {
    const r = await app().request("/api/terminal/mode");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, mode: "full", by: null, at: null, talk: false });
  });

  it("turning Talk on is refused in plain words, and nothing changes; Full terminal is accepted as it already is", async () => {
    const a = app();
    const r = await post(a, { mode: "talk", by: "maya" });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ ok: false, code: "talk_unavailable", error: "Talk isn't available in this release. Terminals stay Full terminal." });
    expect((await (await a.request("/api/terminal/mode")).json()).mode).toBe("full");
    const f = await post(a, { mode: "full", by: "maya" });
    expect(f.status).toBe(200);
    expect(await f.json()).toEqual({ ok: true, mode: "full", by: null, at: null, talk: false });
  });
});
