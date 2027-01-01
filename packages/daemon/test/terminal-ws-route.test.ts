import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import http from "node:http";
import * as fs from "node:fs";
import { browserBoundary } from "../src/middleware/browser-boundary.js";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";

const TOKEN = "test-ws-route-token";
const PORT = 19876;

let server: ServerType;

beforeAll(async () => {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("tmuxAdapter" as never, {
      hasSession: async () => true,
      setWindowOption: async () => ({ ok: true }),
      startPipePane: async () => ({ ok: true }),
      stopPipePane: async () => ({ ok: true }),
      sendKeys: async () => ({ ok: true }),
      getPaneCommand: async () => "claude",

      sendText: async () => ({ ok: true }),
      resizeWindow: async () => ({ ok: true }),
    });
    await next();
  });
  app.use("/api/*", browserBoundary({ webUiEnabled: true, bearerTokens: [TOKEN], warn: () => {} }));
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: TOKEN });
  server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
  injectWebSocket(server);
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
});

afterAll(() => {
  server?.close();
});

function rawUpgrade(path: string, extraHeaders?: Record<string, string>): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: PORT,
      path,
      method: "GET",
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": Buffer.from("test-key-12345678").toString("base64"),
        "Sec-WebSocket-Version": "13",
        ...extraHeaders,
      },
    });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body }));
    });
    req.on("upgrade", (_res, _socket, _head) => {
      resolve({ statusCode: 101, body: "" });
      _socket.destroy();
    });
    req.on("error", reject);
    req.end();
  });
}

describe("terminal WebSocket route (production path)", () => {
  it("valid token WS upgrade does NOT return 404 (the QA blocker regression)", async () => {
    const result = await rawUpgrade(
      `/api/terminal/test-session?token=${TOKEN}`,
      { Origin: `http://127.0.0.1:${PORT}` },
    );
    expect(result.statusCode, `expected non-404, got ${result.statusCode}: ${result.body}`).not.toBe(404);
  });

  it("missing token returns 401", async () => {
    const result = await rawUpgrade(
      "/api/terminal/test-session",
      { Origin: `http://127.0.0.1:${PORT}` },
    );
    expect(result.statusCode).toBe(401);
  });

  it("bad Origin returns 403", async () => {
    const result = await rawUpgrade(
      `/api/terminal/test-session?token=${TOKEN}`,
      { Origin: "http://evil.example.com" },
    );
    expect(result.statusCode).toBe(403);
  });

  it("wrong token returns 401", async () => {
    const result = await rawUpgrade(
      `/api/terminal/test-session?token=wrong`,
      { Origin: `http://127.0.0.1:${PORT}` },
    );
    expect(result.statusCode).toBe(401);
  });
});

describe("terminal WebSocket DNS rebinding and origin protection", () => {
  const NO_AUTH_PORT = 19879;
  let noAuthServer: ServerType;

  beforeAll(async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, {
        hasSession: async () => true,
        setWindowOption: async () => ({ ok: true }),
        startPipePane: async () => ({ ok: true }),
        stopPipePane: async () => ({ ok: true }),
        sendKeys: async () => ({ ok: true }),
        getPaneCommand: async () => "claude",

        sendText: async () => ({ ok: true }),
        resizeWindow: async () => ({ ok: true }),
      });
      await next();
    });
    app.use("/api/*", browserBoundary({
      webUiEnabled: true, bearerTokens: [], warn: () => {},
      allowedOrigins: "https://custom-dashboard.corp,https://custom-dashboard.corp:8443",
    }));
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
    registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: null });
    noAuthServer = serve({ fetch: app.fetch, port: NO_AUTH_PORT, hostname: "127.0.0.1" });
    injectWebSocket(noAuthServer);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  });

  afterAll(() => {
    noAuthServer?.close();
  });

  function noAuthUpgrade(path: string, extraHeaders?: Record<string, string>): Promise<{ statusCode: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: NO_AUTH_PORT,
        path,
        method: "GET",
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": Buffer.from("test-key-12345678").toString("base64"),
          "Sec-WebSocket-Version": "13",
          ...extraHeaders,
        },
      });
      req.on("response", (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
        res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body }));
      });
      req.on("upgrade", (_res, _socket, _head) => {
        resolve({ statusCode: 101, body: "" });
        _socket.destroy();
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("blocks DNS rebinding attempt where origin and host match an untrusted external domain in no-auth mode", async () => {
    const result = await noAuthUpgrade(
      "/api/terminal/test-session",
      {
        Origin: "http://rebind.attacker.com",
        Host: `rebind.attacker.com:${NO_AUTH_PORT}`,
      },
    );
    expect(result.statusCode).toBe(403);
  });

  it("allows each loopback address at its own UI origin in no-auth mode", async () => {
    for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "[::1]"]) {
      const result = await noAuthUpgrade(
        "/api/terminal/test-session",
        { Host: `${host}:${NO_AUTH_PORT}`, Origin: `http://${host}:${NO_AUTH_PORT}` },
      );
      expect(result.statusCode).not.toBe(403);
    }
  });

  it("rejects domains starting with 127. that are not valid loopback IPs", async () => {
    const result = await noAuthUpgrade(
      "/api/terminal/test-session",
      {
        Origin: "http://127.attacker.com",
        Host: `127.attacker.com:${NO_AUTH_PORT}`,
      },
    );
    expect(result.statusCode).toBe(403);
  });

  it("allows origins configured in OPENRIG_ALLOWED_ORIGINS", async () => {
    const result = await noAuthUpgrade(
      "/api/terminal/test-session",
      { Origin: "https://custom-dashboard.corp" },
    );
    expect(result.statusCode).not.toBe(403);
  });

  it("enforces protocol and port boundaries for full URL origins in OPENRIG_ALLOWED_ORIGINS", async () => {
    const match = await noAuthUpgrade(
      "/api/terminal/test-session",
      { Origin: "https://custom-dashboard.corp:8443" },
    );
    expect(match.statusCode).not.toBe(403);

    const wrongPort = await noAuthUpgrade(
      "/api/terminal/test-session",
      { Origin: "https://custom-dashboard.corp:9000" },
    );
    expect(wrongPort.statusCode).toBe(403);

    const wrongScheme = await noAuthUpgrade(
      "/api/terminal/test-session",
      { Origin: "http://custom-dashboard.corp:8443" },
    );
    expect(wrongScheme.statusCode).toBe(403);
  });
});

describe("terminal WebSocket input ordering", () => {
  const ORDER_PORT = 19878;
  const ORDER_TOKEN = "order-test-token";
  let orderServer: ServerType;
  const textCompletions: string[] = [];

  beforeAll(async () => {
    const app3 = new Hono();
    app3.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, {
        humanInput: async (name: string, write: () => Promise<void>) => {
          if (name === "unknown-target") throw Object.assign(new Error("no managed target"), { code: "guard_target_unknown" });
          await write();
        },
        hasSession: async () => true,
        setWindowOption: async () => ({ ok: true }),
        startPipePane: async () => ({ ok: true }),
        stopPipePane: async () => ({ ok: true }),
        sendKeys: async (name: string) => name === "failed-target"
          ? { ok: false, code: "guard_target_changed", message: "target changed" } : { ok: true },
        getPaneCommand: async () => "claude",

        sendText: async (_name: string, text: string) => {
          await new Promise((resolve) => setTimeout(resolve, text === "e" ? 30 : 0));
          textCompletions.push(text);
          return { ok: true };
        },
        resizeWindow: async () => ({ ok: true }),
      });
      await next();
    });
    const { injectWebSocket: inject3, upgradeWebSocket: upgrade3 } = createNodeWebSocket({ app: app3 });
    registerTerminalWs(app3, upgrade3 as never, { bearerToken: ORDER_TOKEN });
    orderServer = serve({ fetch: app3.fetch, port: ORDER_PORT, hostname: "127.0.0.1" });
    inject3(orderServer);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  });

  afterAll(() => {
    orderServer?.close();
  });

  it.each([
    ["unknown-target", { type: "text", text: "typed private text" }, "guard_target_unknown"],
    ["failed-target", { type: "keys", keys: ["Enter"] }, "guard_target_changed"],
  ])("reports undelivered input to the viewer of %s", async (name, frame, reason) => {
    const ws = new WebSocket(`ws://127.0.0.1:${ORDER_PORT}/api/terminal/${name}?token=${ORDER_TOKEN}`);
    try {
      const response = new Promise<string>((resolve, reject) => {
        ws.onmessage = event => { if (String(event.data).includes("terminal input was not sent")) resolve(String(event.data)); };
        ws.onerror = () => reject(new Error("websocket failed"));
      });
      await new Promise<void>(resolve => { ws.onopen = () => resolve(); });
      ws.send(JSON.stringify(frame));
      const message = await Promise.race([response, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("input failure was silent")), 1000))]);
      expect(message).toContain(`terminal input was not sent (${reason})`);
      expect(message).not.toContain("typed private text");
    } finally { ws.close(); }
  });

  it("serializes rapid text messages before calling tmux", async () => {
    textCompletions.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${ORDER_PORT}/api/terminal/order-test?token=${ORDER_TOKEN}`);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("websocket failed to open"));
    });

    for (const text of ["e", "c", "h", "o"]) {
      ws.send(JSON.stringify({ type: "text", text }));
    }

    await vi.waitFor(() => {
      expect(textCompletions.join("")).toBe("echo");
    }, { timeout: 1000 });
    ws.close();
  });
});

describe("terminal WebSocket lifecycle (session death)", () => {
  const LIFECYCLE_PORT = 19877;
  const LIFECYCLE_TOKEN = "lifecycle-test-token";
  let lifecycleServer: ServerType;
  let sessionAlive = true;
  const stopPipePaneCalls: string[] = [];

  beforeAll(async () => {
    const app2 = new Hono();
    app2.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, {
        hasSession: async () => sessionAlive,
        setWindowOption: async () => ({ ok: true }),
        startPipePane: async () => ({ ok: true }),
        stopPipePane: async (name: string) => { stopPipePaneCalls.push(name); return { ok: true }; },
        sendKeys: async () => ({ ok: true }),
        getPaneCommand: async () => "claude",

        sendText: async () => ({ ok: true }),
        resizeWindow: async () => ({ ok: true }),
      });
      await next();
    });
    const { injectWebSocket: inject2, upgradeWebSocket: upgrade2 } = createNodeWebSocket({ app: app2 });
    registerTerminalWs(app2, upgrade2 as never, { bearerToken: LIFECYCLE_TOKEN, livenessIntervalMs: 100 });
    lifecycleServer = serve({ fetch: app2.fetch, port: LIFECYCLE_PORT, hostname: "127.0.0.1" });
    inject2(lifecycleServer);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  });

  afterAll(() => {
    lifecycleServer?.close();
  });

  it("session death closes the WebSocket with code 1001", async () => {
    sessionAlive = true;
    stopPipePaneCalls.length = 0;

    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${LIFECYCLE_PORT}/api/terminal/death-test?token=${LIFECYCLE_TOKEN}`);
      ws.onopen = () => {
        sessionAlive = false;
      };
      ws.onclose = (evt) => {
        resolve({ code: evt.code, reason: evt.reason });
      };
      ws.onerror = () => {
        resolve({ code: 0, reason: "error" });
      };
    });

    const result = await closePromise;
    expect(result.code).toBe(1001);
    expect(result.reason).toContain("tmux session terminated");
    await vi.waitFor(() => {
      expect(stopPipePaneCalls).toContain("death-test");
    }, { timeout: 2000 });
  }, 10000);
});

// OPR.0.4.0.38 - the broker behaviors at the real WebSocket route: multiple
// subscribers of one session share ONE pipe and a fanned-out stream, and a
// client resize message never reaches the pane (FR-7 fixed geometry).
describe("terminal WebSocket broker (multi-subscriber route)", () => {
  const BROKER_PORT = 19879;
  const BROKER_TOKEN = "broker-test-token";
  let brokerServer: ServerType;
  const startPipePaneCalls: string[] = [];
  const resizeWindowCalls: Array<{ cols: number; rows: number }> = [];
  let capturedOutputPath: string | null = null;
  let fixedGeometry = false;

  beforeAll(async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, {
        hasSession: async () => true,
        readWindow: async (name: string) => ({ id: name, userOption: "" }),
        getWindowLocalOption: async () => null,
        setWindowOption: async () => ({ ok: true }),
        resizeWindow: async (_n: string, cols: number, rows: number) => {
          resizeWindowCalls.push({ cols, rows });
          return { ok: true };
        },
        startPipePane: async (name: string, outputPath: string) => {
          startPipePaneCalls.push(name);
          capturedOutputPath = outputPath;
          return { ok: true };
        },
        stopPipePane: async () => ({ ok: true }),
        sendKeys: async () => ({ ok: true }),
        getPaneCommand: async () => "claude",

        sendText: async () => ({ ok: true }),
        capturePaneScreen: async () => null,
        getPaneCursorPosition: async () => null,
      });
      await next();
    });
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
    registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: BROKER_TOKEN, fixedGeometry: () => fixedGeometry });
    brokerServer = serve({ fetch: app.fetch, port: BROKER_PORT, hostname: "127.0.0.1" });
    injectWebSocket(brokerServer);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  });

  afterAll(() => {
    brokerServer?.close();
  });

  function openWs(session: string): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${BROKER_PORT}/api/terminal/${session}?token=${BROKER_TOKEN}`);
    return new Promise((resolve, reject) => {
      ws.onopen = () => resolve(ws);
      ws.onerror = () => reject(new Error("ws failed to open"));
    });
  }

  it("two subscribers of one session share ONE pipe-pane and both receive fanned-out output", async () => {
    startPipePaneCalls.length = 0;
    capturedOutputPath = null;
    const aRecv: string[] = [];
    const bRecv: string[] = [];

    const a = await openWs("fanout-session");
    a.onmessage = (e) => { if (typeof e.data === "string") aRecv.push(e.data); };
    const b = await openWs("fanout-session");
    b.onmessage = (e) => { if (typeof e.data === "string") bRecv.push(e.data); };

    // Give the second attach a beat to register on the existing broker.
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(startPipePaneCalls.filter((n) => n === "fanout-session")).toHaveLength(1);
    expect(capturedOutputPath).toBeTruthy();

    fs.appendFileSync(capturedOutputPath!, "FANOUT-BYTES");
    await vi.waitFor(() => {
      expect(aRecv.join("")).toContain("FANOUT-BYTES");
      expect(bRecv.join("")).toContain("FANOUT-BYTES");
    }, { timeout: 1500 });

    a.close();
    b.close();
  }, 10000);

  it("default browser traffic never pins the PTY; a newly opted-in broker uses fixed geometry", async () => {
    resizeWindowCalls.length = 0;
    const ws = await openWs("resize-session");
    ws.send(JSON.stringify({ type: "resize", cols: 200, rows: 9 }));
    await new Promise<void>((r) => setTimeout(r, 120));
    expect(resizeWindowCalls).toEqual([]);
    ws.close();

    fixedGeometry = true;
    const opted = await openWs("fixed-session");
    await vi.waitFor(() => expect(resizeWindowCalls).toEqual([{ cols: 90, rows: 27 }]));
    opted.send(JSON.stringify({ type: "resize", cols: 200, rows: 9 }));
    await new Promise<void>((r) => setTimeout(r, 120));
    expect(resizeWindowCalls).toEqual([{ cols: 90, rows: 27 }]);
    opted.close();
  }, 10000);
});

// OPR.0.4.0.38 - the detach-during-attach race (dev1-guard watchpoint #4): a
// WebSocket that closes WHILE the async broker attach is still in flight must
// not leave a phantom subscriber holding the pipe open.
describe("terminal WebSocket detach-during-attach race", () => {
  const RACE_PORT = 19880;
  const RACE_TOKEN = "race-test-token";
  let raceServer: ServerType;
  const stopPipePaneCalls: string[] = [];
  let capturedOutputPath: string | null = null;

  beforeAll(async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, {
        hasSession: async () => true,
        setWindowOption: async () => ({ ok: true }),
        resizeWindow: async () => ({ ok: true }),
        // Slow pipe-start widens the attach window so the client close lands
        // while attach is still pending.
        startPipePane: async (_name: string, outputPath: string) => {
          capturedOutputPath = outputPath;
          await new Promise((r) => setTimeout(r, 120));
          return { ok: true };
        },
        stopPipePane: async (name: string) => { stopPipePaneCalls.push(name); return { ok: true }; },
        sendKeys: async () => ({ ok: true }),
        getPaneCommand: async () => "claude",

        sendText: async () => ({ ok: true }),
        capturePaneScreen: async () => null,
        getPaneCursorPosition: async () => null,
      });
      await next();
    });
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
    registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: RACE_TOKEN });
    raceServer = serve({ fetch: app.fetch, port: RACE_PORT, hostname: "127.0.0.1" });
    injectWebSocket(raceServer);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  });

  afterAll(() => {
    raceServer?.close();
  });

  it("closing the WS mid-attach still tears the broker down (stops pipe, deletes temp - no leak)", async () => {
    stopPipePaneCalls.length = 0;
    capturedOutputPath = null;

    const ws = new WebSocket(`ws://127.0.0.1:${RACE_PORT}/api/terminal/race-session?token=${RACE_TOKEN}`);
    // Close immediately on open - while the server's attach is still awaiting the
    // 120ms startPipePane.
    ws.onopen = () => { ws.close(); };
    await new Promise<void>((resolve) => { ws.onclose = () => resolve(); });

    // Once attach resolves, the route must re-detach the closed subscriber, which
    // (being the last/only one) tears the broker down: stop pipe + unlink temp.
    await vi.waitFor(() => {
      expect(stopPipePaneCalls).toContain("race-session");
      expect(capturedOutputPath).toBeTruthy();
      expect(fs.existsSync(capturedOutputPath!)).toBe(false);
    }, { timeout: 2000 });
  }, 10000);
});

// OPR.0.4.4.20 delta-C — the send-at-open race (found by the slice-20 P2 VM
// proof walk): the CHAT initialText frame is sent in the CLIENT's ws.onopen,
// which lands while the server's onOpen is still awaiting the async broker
// attach. Pre-fix, onMessage saw broker===null and silently dropped it — the
// one pre-populated CHAT frame was lost every time attach was slower than the
// client. The route must buffer early frames and drain them post-attach.
describe("terminal WebSocket send-at-open buffering (initialText race)", () => {
  const EARLY_PORT = 19881;
  const EARLY_TOKEN = "early-frame-test-token";
  let earlyServer: ServerType;
  const sentTexts: string[] = [];

  beforeAll(async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, {
        hasSession: async () => true,
        setWindowOption: async () => ({ ok: true }),
        resizeWindow: async () => ({ ok: true }),
        // Slow pipe-start widens the attach window so the client's at-open text
        // frame reliably arrives while attach is still pending.
        startPipePane: async () => {
          await new Promise((r) => setTimeout(r, 120));
          return { ok: true };
        },
        stopPipePane: async () => ({ ok: true }),
        sendKeys: async () => ({ ok: true }),
        getPaneCommand: async () => "claude",

        sendText: async (_name: string, text: string) => { sentTexts.push(text); return { ok: true }; },
        capturePaneScreen: async () => null,
        getPaneCursorPosition: async () => null,
      });
      await next();
    });
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
    registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: EARLY_TOKEN });
    earlyServer = serve({ fetch: app.fetch, port: EARLY_PORT, hostname: "127.0.0.1" });
    injectWebSocket(earlyServer);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  });

  afterAll(() => {
    earlyServer?.close();
  });

  it("a text frame sent at ws-open (attach in flight) is buffered and delivered, not dropped", async () => {
    sentTexts.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${EARLY_PORT}/api/terminal/early-session?token=${EARLY_TOKEN}`);
    const preamble = "[review fixture] Standing contract … user message begins here: ";
    ws.onopen = () => {
      // Exactly what FocusedTerminal does: one text frame, immediately at open.
      ws.send(JSON.stringify({ type: "text", text: preamble }));
    };
    await vi.waitFor(() => {
      expect(sentTexts).toEqual([preamble]);
    }, { timeout: 2000 });
    ws.close();
  }, 10000);

  it("caps pre-attach buffering instead of accepting unbounded early frames", async () => {
    sentTexts.length = 0;
    const ws = new WebSocket(`ws://127.0.0.1:${EARLY_PORT}/api/terminal/early-overflow?token=${EARLY_TOKEN}`);
    const closed = new Promise<{ code: number }>((resolve) => { ws.onclose = (evt) => resolve({ code: evt.code }); });
    ws.onopen = () => {
      for (let i = 0; i < 40; i++) {
        ws.send(JSON.stringify({ type: "text", text: `early-${i}` }));
      }
    };
    const evt = await closed;
    expect(evt.code).toBe(1009);
    expect(sentTexts).toEqual([]);
  }, 10000);

  // Serve the route on its own port with this tmux stub, counting the frames that reach the route's onMessage.
  async function serveCounted(tmux: Record<string, unknown>) {
    let frames = 0;
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, tmux as never);
      await next();
    });
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const counted = (createEvents: (c: any) => any) => (upgradeWebSocket as any)((c: any) => {
      const events = createEvents(c);
      return {
        ...events,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        onMessage: (evt: any, ws: any) => { frames += 1; return events.onMessage(evt, ws); },
      };
    });
    // These are raw-input tests (what reaches the pane, in what order): Full terminal, so Talk's gate (its own tests in
    // terminal-ws-talk.test.ts) doesn't judge the input, and the machine's own setting doesn't decide.
    registerTerminalWs(app, counted as never, { bearerToken: EARLY_TOKEN, terminalMode: () => "full" });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    injectWebSocket(server);
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", resolve);
    });
    const port = (server.address() as { port: number }).port;
    return {
      open: (session: string) => new WebSocket(`ws://127.0.0.1:${port}/api/terminal/${session}?token=${EARLY_TOKEN}`),
      frames: () => frames,
      close: () => server.close(),
    };
  }

  it("a frame that arrives while early frames drain waits behind them", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let releaseAttach!: () => void;
    const attachHeld = new Promise<void>((resolve) => { releaseAttach = resolve; });
    const served = await serveCounted({
      hasSession: async () => true,
      setWindowOption: async () => ({ ok: true }),
      resizeWindow: async () => ({ ok: true }),
      startPipePane: async () => {
        await attachHeld;
        return { ok: true };
      },
      stopPipePane: async () => ({ ok: true }),
      sendKeys: async () => ({ ok: true }),
      getPaneCommand: async () => "claude",

      sendText: async (_name: string, text: string) => {
        order.push(text);
        if (text === "E1") await firstHeld;
        return { ok: true };
      },
      capturePaneScreen: async () => null,
      getPaneCursorPosition: async () => null,
    });
    const ws = served.open("early-drain");
    try {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "text", text: "E1" }));
        ws.send(JSON.stringify({ type: "text", text: "E2" }));
      };
      // The attach is held until the route has both frames, so E1 and E2 are queued as early frames.
      await vi.waitFor(() => { expect(served.frames()).toBe(2); }, { timeout: 2000 });
      expect(order).toEqual([]);
      releaseAttach();
      // E1 is being written: the drain is in progress. A new frame now must not pass E2.
      await vi.waitFor(() => { expect(order).toEqual(["E1"]); }, { timeout: 2000 });
      ws.send(JSON.stringify({ type: "text", text: "N1" }));
      // The route has handled N1 (onMessage queues or forwards it synchronously) before E1 is released.
      await vi.waitFor(() => { expect(served.frames()).toBe(3); }, { timeout: 2000 });
      releaseFirst();
      await vi.waitFor(() => { expect(order).toHaveLength(3); }, { timeout: 2000 });
      expect(order).toEqual(["E1", "E2", "N1"]);
    } finally {
      releaseAttach();
      releaseFirst();
      ws.close();
      served.close();
    }
  }, 10000);

  it("an early frame still waiting for the input queue is dropped when every viewer closes during the drain", async () => {
    const order: string[] = [];
    const stopped: string[] = [];
    let cursorReads = 0;
    let captures = 0;
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let releaseSecondSeed!: () => void;
    const secondSeedHeld = new Promise<void>((resolve) => { releaseSecondSeed = resolve; });
    const served = await serveCounted({
      hasSession: async () => true,
      setWindowOption: async () => ({ ok: true }),
      resizeWindow: async () => ({ ok: true }),
      startPipePane: async () => {
        await new Promise((r) => setTimeout(r, 120));
        return { ok: true };
      },
      stopPipePane: async (name: string) => { stopped.push(name); return { ok: true }; },
      sendKeys: async () => ({ ok: true }),
      getPaneCommand: async () => "claude",

      sendText: async (_name: string, text: string) => {
        order.push(text);
        if (text === "A1") await firstHeld;
        return { ok: true };
      },
      // The second viewer's seed is held, so its at-open frame stays early until the test releases it.
      capturePaneScreen: async () => {
        captures += 1;
        if (captures === 2) await secondSeedHeld;
        return null;
      },
      getPaneCursorPosition: async () => { cursorReads += 1; return null; },
    });
    const a = served.open("early-close");
    let b: WebSocket | null = null;
    try {
      a.onopen = () => { a.send(JSON.stringify({ type: "text", text: "A1" })); };
      // A1 holds the broker's input queue.
      await vi.waitFor(() => { expect(order).toEqual(["A1"]); }, { timeout: 2000 });
      b = served.open("early-close");
      const second = b;
      second.onopen = () => { second.send(JSON.stringify({ type: "text", text: "B1" })); };
      // B's seed is held: B1 reaches the route while B's attach is still in flight, so it is an early frame.
      await vi.waitFor(() => { expect(captures).toBe(2); }, { timeout: 2000 });
      await vi.waitFor(() => { expect(served.frames()).toBe(2); }, { timeout: 2000 });
      releaseSecondSeed();
      // B's seed has read the cursor, its last read: by this later check its drain has queued B1 behind A1.
      await vi.waitFor(() => { expect(cursorReads).toBe(2); }, { timeout: 2000 });
      second.close();
      a.close();
      // Both viewers detached, so the broker tears down while A1 is still held.
      await vi.waitFor(() => { expect(stopped).toEqual(["early-close"]); }, { timeout: 1000 });
      releaseFirst();
      await new Promise((r) => setTimeout(r, 50));
      expect(order).toEqual(["A1"]);
    } finally {
      releaseFirst();
      releaseSecondSeed();
      a.close();
      b?.close();
      served.close();
    }
  }, 10000);

  // Native Windows: a failed text can leave keys in the console, and an Enter after it could run them in the pane's
  // shell. Frames buffered at open, and frames that wait behind them during the drain, are cancelled after it too.
  it("on native Windows, a failed early text cancels the keys buffered and queued behind it", async () => {
    const keys: string[] = [];
    let textStarted = false;
    let failText!: () => void;
    const textHeld = new Promise<void>((resolve) => { failText = resolve; });
    let releaseAttach!: () => void;
    const attachHeld = new Promise<void>((resolve) => { releaseAttach = resolve; });
    const served = await serveCounted({
      isNativeWindows: true,
      hasSession: async () => true,
      setWindowOption: async () => ({ ok: true }),
      resizeWindow: async () => ({ ok: true }),
      startPipePane: async () => {
        await attachHeld;
        return { ok: true };
      },
      stopPipePane: async () => ({ ok: true }),
      sendKeys: async (_name: string, sent: string[]) => { keys.push(...sent); return { ok: true }; },
      sendText: async () => {
        textStarted = true;
        await textHeld;
        return { ok: false, code: "unknown", message: "reader exited", inputIssued: true };
      },
      capturePaneScreen: async () => null,
      getPaneCursorPosition: async () => null,
    });
    const ws = served.open("windows-failed-text");
    const messages: string[] = [];
    ws.onmessage = (event) => { messages.push(String(event.data)); };
    try {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "text", text: "private input" }));
        ws.send(JSON.stringify({ type: "keys", keys: ["Enter"] }));
      };
      await vi.waitFor(() => { expect(served.frames()).toBe(2); }, { timeout: 2000 });
      releaseAttach();
      await vi.waitFor(() => { expect(textStarted).toBe(true); }, { timeout: 2000 });
      // Sent while the drain writes the text, so it waits behind the buffered Enter.
      ws.send(JSON.stringify({ type: "keys", keys: ["C-m"] }));
      await vi.waitFor(() => { expect(served.frames()).toBe(3); }, { timeout: 2000 });
      failText();
      await vi.waitFor(() => { expect(messages.join("").split("terminal_input_cancelled")).toHaveLength(3); }, { timeout: 2000 });
      // Input after the drain goes through. (The empty keys are the broker's redraw nudge at attach.)
      ws.send(JSON.stringify({ type: "keys", keys: ["C-u"] }));
      await vi.waitFor(() => { expect(keys.filter(Boolean)).toEqual(["C-u"]); }, { timeout: 2000 });
      const shown = messages.join("");
      expect(shown).toContain("terminal input may have been typed. Check the pane (unknown)");
      expect(shown).not.toContain("private input");
    } finally {
      releaseAttach();
      failText();
      ws.close();
      served.close();
    }
  }, 10000);

  // After attach too: a live frame keeps the broker's failure count from when it arrived, through the route's own input queue, so an
  // Enter sent while a text write is still in flight is cancelled when that text fails, never sent after it.
  it("on native Windows, after attach, an Enter sent while a text write is in flight is cancelled when the text fails", async () => {
    const keys: string[] = [];
    let textStarted = false;
    let failText!: () => void;
    const textHeld = new Promise<void>((resolve) => { failText = resolve; });
    const served = await serveCounted({
      isNativeWindows: true,
      hasSession: async () => true,
      setWindowOption: async () => ({ ok: true }),
      resizeWindow: async () => ({ ok: true }),
      startPipePane: async () => ({ ok: true }),
      stopPipePane: async () => ({ ok: true }),
      sendKeys: async (_name: string, sent: string[]) => { keys.push(...sent); return { ok: true }; },
      sendText: async () => {
        textStarted = true;
        await textHeld;
        return { ok: false, code: "unknown", message: "reader exited", inputIssued: true };
      },
      capturePaneScreen: async () => null,
      getPaneCursorPosition: async () => null,
    });
    const ws = served.open("windows-live-failed-text");
    const messages: string[] = [];
    ws.onmessage = (event) => { messages.push(String(event.data)); };
    try {
      await new Promise<void>((resolve) => { ws.onopen = () => resolve(); });
      // Attached: the broker's redraw nudge (empty keys) has gone.
      await vi.waitFor(() => { expect(keys.length).toBeGreaterThan(0); }, { timeout: 2000 });
      ws.send(JSON.stringify({ type: "text", text: "private input" }));
      await vi.waitFor(() => { expect(textStarted).toBe(true); }, { timeout: 2000 });
      ws.send(JSON.stringify({ type: "keys", keys: ["C-m"] }));
      await vi.waitFor(() => { expect(served.frames()).toBe(2); }, { timeout: 2000 });
      failText();
      await vi.waitFor(() => { expect(messages.join("")).toContain("terminal_input_cancelled"); }, { timeout: 2000 });
      expect(keys).not.toContain("C-m");
      // A later key still goes through.
      ws.send(JSON.stringify({ type: "keys", keys: ["C-u"] }));
      await vi.waitFor(() => { expect(keys.filter(Boolean)).toEqual(["C-u"]); }, { timeout: 2000 });
      expect(messages.join("")).not.toContain("private input");
    } finally {
      failText();
      ws.close();
      served.close();
    }
  }, 10000);

  // Viewers share the broker's input queue. Red when B's Enter, buffered before A's text fails, is sent after it.
  it("on native Windows, a text that fails while another viewer attaches cancels that viewer's buffered Enter", async () => {
    const keys: string[] = [];
    let captures = 0;
    let textStarted = false;
    let failText!: () => void;
    const textHeld = new Promise<void>((resolve) => { failText = resolve; });
    let releaseSecondSeed!: () => void;
    const secondSeedHeld = new Promise<void>((resolve) => { releaseSecondSeed = resolve; });
    const served = await serveCounted({
      isNativeWindows: true,
      hasSession: async () => true,
      setWindowOption: async () => ({ ok: true }),
      resizeWindow: async () => ({ ok: true }),
      startPipePane: async () => ({ ok: true }),
      stopPipePane: async () => ({ ok: true }),
      sendKeys: async (_name: string, sent: string[]) => { keys.push(...sent); return { ok: true }; },
      sendText: async () => {
        textStarted = true;
        await textHeld;
        return { ok: false, code: "unknown", message: "reader exited", inputIssued: true };
      },
      // The second viewer's seed is held, so its Enter stays buffered until the test releases it.
      capturePaneScreen: async () => {
        captures += 1;
        if (captures === 2) await secondSeedHeld;
        return null;
      },
      getPaneCursorPosition: async () => null,
    });
    const a = served.open("windows-two-viewers");
    let b: WebSocket | null = null;
    const aMessages: string[] = [];
    const bMessages: string[] = [];
    a.onmessage = (event) => { aMessages.push(String(event.data)); };
    try {
      a.onopen = () => { a.send(JSON.stringify({ type: "text", text: "private input" })); };
      await vi.waitFor(() => { expect(textStarted).toBe(true); }, { timeout: 2000 });
      b = served.open("windows-two-viewers");
      const second = b;
      second.onmessage = (event) => { bMessages.push(String(event.data)); };
      second.onopen = () => { second.send(JSON.stringify({ type: "keys", keys: ["Enter"] })); };
      await vi.waitFor(() => { expect(captures).toBe(2); }, { timeout: 2000 });
      await vi.waitFor(() => { expect(served.frames()).toBe(2); }, { timeout: 2000 });
      failText();
      await vi.waitFor(() => { expect(aMessages.join("")).toContain("may have been typed"); }, { timeout: 2000 });
      releaseSecondSeed();
      await vi.waitFor(() => { expect(bMessages.join("")).toContain("terminal_input_cancelled"); }, { timeout: 2000 });
      expect(keys.filter(Boolean)).toEqual([]);
    } finally {
      failText();
      releaseSecondSeed();
      a.close();
      b?.close();
      served.close();
    }
  }, 10000);

  // Red when a key sent after the failure, while an earlier scroll still holds the drain, is cancelled too.
  it("on native Windows, input sent after a failed early text goes through, even while the drain runs", async () => {
    const keys: string[] = [];
    let captured = false;
    let releaseScroll!: () => void;
    const scrollHeld = new Promise<void>((resolve) => { releaseScroll = resolve; });
    let releaseAttach!: () => void;
    const attachHeld = new Promise<void>((resolve) => { releaseAttach = resolve; });
    const served = await serveCounted({
      isNativeWindows: true,
      hasSession: async () => true,
      setWindowOption: async () => ({ ok: true }),
      resizeWindow: async () => ({ ok: true }),
      startPipePane: async () => {
        await attachHeld;
        return { ok: true };
      },
      stopPipePane: async () => ({ ok: true }),
      sendKeys: async (_name: string, sent: string[]) => { keys.push(...sent); return { ok: true }; },
      sendText: async () => ({ ok: false, code: "unknown", message: "reader exited", inputIssued: true }),
      capturePaneScreen: async () => null,
      capturePaneContent: async () => {
        captured = true;
        await scrollHeld;
        return null;
      },
      getPaneCursorPosition: async () => null,
    });
    const ws = served.open("windows-after-failure");
    const messages: string[] = [];
    ws.onmessage = (event) => { messages.push(String(event.data)); };
    try {
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "text", text: "private input" }));
        ws.send(JSON.stringify({ type: "scroll", offset: 5 }));
      };
      await vi.waitFor(() => { expect(served.frames()).toBe(2); }, { timeout: 2000 });
      releaseAttach();
      await vi.waitFor(() => { expect(messages.join("")).toContain("may have been typed"); }, { timeout: 2000 });
      await vi.waitFor(() => { expect(captured).toBe(true); }, { timeout: 2000 });
      // The drain is still on the scroll: this key waits behind it, sent after the failure.
      ws.send(JSON.stringify({ type: "keys", keys: ["C-u"] }));
      await vi.waitFor(() => { expect(served.frames()).toBe(3); }, { timeout: 2000 });
      releaseScroll();
      await vi.waitFor(() => { expect(keys.filter(Boolean)).toEqual(["C-u"]); }, { timeout: 2000 });
      expect(messages.join("")).not.toContain("terminal_input_cancelled");
    } finally {
      releaseAttach();
      releaseScroll();
      ws.close();
      served.close();
    }
  }, 10000);

  // Elsewhere a failed text keeps main's wording. Red when it reads "may have been typed" off Windows.
  it("off native Windows, a failed text is reported as not sent, as before", async () => {
    const served = await serveCounted({
      hasSession: async () => true,
      setWindowOption: async () => ({ ok: true }),
      resizeWindow: async () => ({ ok: true }),
      startPipePane: async () => ({ ok: true }),
      stopPipePane: async () => ({ ok: true }),
      sendKeys: async () => ({ ok: true }),
      sendText: async () => ({ ok: false, code: "unknown", message: "paste lost", inputIssued: true }),
      capturePaneScreen: async () => null,
      getPaneCursorPosition: async () => null,
    });
    const ws = served.open("posix-failed-text");
    const messages: string[] = [];
    ws.onmessage = (event) => { messages.push(String(event.data)); };
    try {
      ws.onopen = () => { ws.send(JSON.stringify({ type: "text", text: "private input" })); };
      await vi.waitFor(() => { expect(messages.join("")).toContain("(unknown)"); }, { timeout: 2000 });
      expect(messages.join("")).toContain("[OpenRig: terminal input was not sent (unknown).]");
    } finally {
      ws.close();
      served.close();
    }
  }, 10000);
});

// Exercise the real WebSocket callback: node-ws does not await async onOpen.
describe("terminal WebSocket attach rejection", () => {
  it.each(["probe", "pipe"])("closes a rejected %s viewer and accepts a later viewer", async (stage) => {
    let fail = true;
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, {
        hasSession: async () => {
          if (fail && stage === "probe") throw new Error("probe unavailable");
          return true;
        },
        setWindowOption: async () => ({ ok: true }),
        resizeWindow: async () => ({ ok: true }),
        startPipePane: async () => {
          if (fail && stage === "pipe") throw new Error("pipe unavailable");
          return { ok: true };
        },
        stopPipePane: async () => ({ ok: true }),
        sendKeys: async () => ({ ok: true }),
        getPaneCommand: async () => "claude",

        sendText,
        capturePaneScreen: async () => "ready",
        getPaneCursorPosition: async () => null,
      });
      await next();
    });
    app.use("/api/*", browserBoundary({ webUiEnabled: true, bearerTokens: [TOKEN], warn: () => {} }));
    app.get("/healthz", (c) => c.text("ok"));
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
    registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: TOKEN });
    const localServer = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    injectWebSocket(localServer);
    await new Promise<void>((resolve) => {
      if (localServer.listening) resolve();
      else localServer.once("listening", resolve);
    });
    const port = (localServer.address() as { port: number }).port;
    const url = `ws://127.0.0.1:${port}/api/terminal/retry@rig?token=${TOKEN}`;
    const viewers: WebSocket[] = [];
    try {
      const failed = new WebSocket(url);
      viewers.push(failed);
      failed.onopen = () => failed.send(JSON.stringify({ type: "text", text: "early input" }));
      const closed = await new Promise<CloseEvent>((resolve) => { failed.onclose = resolve; });
      expect(closed.code).toBe(1011);
      expect(closed.reason).toBe("terminal attach failed");
      expect(sendText).not.toHaveBeenCalled();
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);

      fail = false;
      const retry = new WebSocket(url);
      viewers.push(retry);
      const frame = await new Promise<MessageEvent>((resolve) => { retry.onmessage = resolve; });
      expect(String(frame.data)).toContain("ready");
      const retryClosed = new Promise<void>((resolve) => { retry.onclose = () => resolve(); });
      retry.close();
      await retryClosed;
    } finally {
      for (const ws of viewers) ws.close();
      localServer.close();
    }
  }, 5000);
});

// `?geometry=1` opts a viewer in to the pane's size as a binary frame; terminal output stays in text frames.
describe("terminal WebSocket pane size (?geometry=1)", () => {
  async function serveSized(over: Record<string, unknown> = {}): Promise<{ port: number; close: () => void }> {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, {
        hasSession: async () => true,
        setWindowOption: async () => ({ ok: true }),
        resizeWindow: async () => ({ ok: true }),
        startPipePane: async () => ({ ok: true }),
        stopPipePane: async () => ({ ok: true }),
        sendKeys: async () => ({ ok: true }),
        getPaneCommand: async () => "claude",

        sendText: async () => ({ ok: true }),
        capturePaneScreen: async () => "screen",
        getPaneCursorPosition: async () => ({ x: 0, y: 0, width: 132, height: 41 }),
        ...over,
      });
      await next();
    });
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
    registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: TOKEN });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    injectWebSocket(server);
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", resolve);
    });
    return { port: (server.address() as { port: number }).port, close: () => server.close() };
  }

  /** Every frame a viewer receives until the screen has arrived and the socket has settled. */
  async function framesAt(url: string): Promise<Array<string | ArrayBuffer>> {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    const got: Array<string | ArrayBuffer> = [];
    ws.onmessage = (e) => { got.push(e.data as string | ArrayBuffer); };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("ws failed to open"));
    });
    await vi.waitFor(() => expect(got.some((f) => typeof f === "string" && f.includes("screen"))).toBe(true), { timeout: 1500 });
    await new Promise<void>((r) => setTimeout(r, 150));
    ws.close();
    return got;
  }

  it("without the flag the socket carries text frames only, as before", async () => {
    const s = await serveSized();
    try {
      const got = await framesAt(`ws://127.0.0.1:${s.port}/api/terminal/plain@rig?token=${TOKEN}`);
      expect(got.every((f) => typeof f === "string")).toBe(true);
    } finally {
      s.close();
    }
  }, 5000);

  it("with the flag the first frame is one binary JSON size frame, before any output", async () => {
    const s = await serveSized();
    try {
      const got = await framesAt(`ws://127.0.0.1:${s.port}/api/terminal/sized@rig?token=${TOKEN}&geometry=1`);
      const binary = got.filter((f): f is ArrayBuffer => typeof f !== "string");
      // The size first, then who holds "Fit to my phone" (nobody), so a page that reconnected stops saying it's fitted.
      expect(binary).toHaveLength(2);
      expect(got[0]).toBe(binary[0]);
      expect(JSON.parse(new TextDecoder().decode(binary[0]))).toEqual({ type: "geometry", cols: 132, rows: 41 });
      expect(JSON.parse(new TextDecoder().decode(binary[1]))).toEqual({ type: "fit", holder: null, you: false });
    } finally {
      s.close();
    }
  }, 5000);

  // A composer submit that didn't go, for any reason, comes back to that composer under its own id, with whether its words are already at
  // the prompt: the page puts back only words that never left it.
  it("a failed composer submit comes back as an input frame with its id and whether the words reached the prompt", async () => {
    let enterFails = false;
    const s = await serveSized({
      sendText: async () => (enterFails ? { ok: true } : { ok: false, code: "input_guard_refused", message: "refused" }),
      sendKeys: async (_n: string, keys: string[]) => (keys[0] === "Enter" && enterFails ? { ok: false, code: "unknown", message: "tmux timed out" } : { ok: true }),
    });
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/api/terminal/held@rig?token=${TOKEN}&geometry=1`);
    ws.binaryType = "arraybuffer";
    const frames: unknown[] = [];
    ws.onmessage = (e) => { if (typeof e.data !== "string") frames.push(JSON.parse(new TextDecoder().decode(e.data as ArrayBuffer))); };
    try {
      await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("ws failed to open")); });
      const inputs = () => frames.filter((f) => (f as { type?: string }).type === "input");
      ws.send(JSON.stringify({ type: "text", text: "never typed", submit: true, id: "s1", pictures: 0 }));
      await vi.waitFor(() => expect(inputs()).toHaveLength(1), { timeout: 2000 });
      expect(inputs()[0]).toEqual({ type: "input", sent: false, why: "input_guard_refused", staged: false, id: "s1" });
      enterFails = true;
      ws.send(JSON.stringify({ type: "text", text: "pasted, then no Enter", submit: true, id: "s2", pictures: 0 }));
      await vi.waitFor(() => expect(inputs()).toHaveLength(2), { timeout: 2000 });
      expect(inputs()[1]).toEqual({ type: "input", sent: false, why: "unknown", staged: true, id: "s2" });
    } finally { ws.close(); s.close(); }
  }, 8000);
});
