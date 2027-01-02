// A seat's terminal on a registered (paired) machine, through this daemon's own terminal socket: GET /api/terminal/:session
// with `?host=<id>`. A real primary daemon app relays to a real second app standing in for that machine's terminal socket,
// both over loopback. That machine's frames and closes pass through unchanged; why a terminal didn't open is a close a
// client can tell apart; the registry's credential is sent there and never to the client.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createNodeWebSocket } from "@hono/node-ws";
import { serve, type ServerType } from "@hono/node-server";
import net from "node:net";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";
import { hostReadThrough } from "../src/domain/hosts/read-through.js";
import { loadHostRegistry, type HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { updateHostEntry } from "../src/domain/hosts/hosts-registry-writer.js";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TARGET_TOKEN = "target-terminal-token-not-a-secret";
// A credential the transport carries as it is (a space, a tab, a Latin-1 byte), which the target's own check takes.
const SPACED_TOKEN = "target token with spaces\tand a tab and é";
const servers: ServerType[] = [];
const listen = (app: Hono, inject: (s: ServerType) => void) => new Promise<number>((resolve) => {
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port));
  inject(server);
  servers.push(server);
});

// That machine's terminal socket: its own token check, a first screen, an echo of each input frame, the geometry frame when
// asked, and the broker's own close for a seat that isn't running.
const seen: { authorization: string | undefined; path: string }[] = [];
// That machine's seat status (#4692 r1): a listed seat known by its address and its tmux session, and an unlisted one.
const LEAD_SEAT = { rig_name: "team", logical_id: "lead.desk", current_occupant: "lead-tmux" };
const SEATS: Record<string, Record<string, unknown>> = { "lead-tmux": LEAD_SEAT, "lead-desk@team": LEAD_SEAT,
  "worker-tmux": { rig_name: "team", logical_id: "worker.a", current_occupant: "worker-tmux" } };
async function targetMachine(token: string | null, basePath = ""): Promise<number> {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  app.get(`${basePath}/api/seat/status/:ref`, (c) => {
    const seat = SEATS[decodeURIComponent(c.req.param("ref"))];
    return seat ? c.json(seat) : c.json({ ok: false, code: "seat_not_found" }, 404);
  });
  app.get(`${basePath}/api/terminal/:session`, async (c, next) => {
    seen.push({ authorization: c.req.header("authorization"), path: c.req.url.replace(/^https?:\/\/[^/]+/, "") });
    if (token && c.req.header("authorization") !== `Bearer ${token}`) return c.json({ error: "unauthorized" }, 401);
    const upgrade = c.req.header("upgrade")?.toLowerCase() === "websocket";
    // A route that takes the credential but fails the upgrade itself, and one whose plain GET is a server error.
    if (c.req.param("session") === "noupgrade" && upgrade) return c.text("upgrade failed", 500);
    if (c.req.param("session") === "busy" && !upgrade) return c.text("busy", 503);
    // One that answers the check but never the upgrade.
    if (c.req.param("session") === "hang" && upgrade) return new Promise<Response>(() => {});
    // One whose upgrade is answered late, so a client's first frames wait on this side.
    if (c.req.param("session") === "late@team" && upgrade) await new Promise((r) => setTimeout(r, 400));
    await next();
  }, upgradeWebSocket((c) => ({
    onOpen(_evt, ws) {
      const session = c.req.param("session");
      if (session === "stopped") { ws.close(1011, "terminal attach failed"); return; }
      ws.send(`screen of ${session}`);
      if (c.req.query("geometry") === "1") ws.send(new TextEncoder().encode(JSON.stringify({ type: "geometry", cols: 120, rows: 40 })));
    },
    onMessage(evt, ws) { ws.send(`typed ${String(evt.data)}`); },
  })));
  return listen(app, injectWebSocket as never);
}

let primaryPort = 0;
let registry: HostRegistry;
// Set to read a real hosts.yaml (the typing_off cases); otherwise the in-memory registry above.
let registryFile: string | null = null;
async function primaryDaemon(): Promise<number> {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("hostRegistryLoader" as never, (() => registryFile ? loadHostRegistry(registryFile) : ({ ok: true, registry })) as never);
    await next();
  });
  app.use("/api/*", hostReadThrough());
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  registerTerminalWs(app, upgradeWebSocket as never, { bearerToken: null, remoteOpenTimeoutMs: 1_000 });
  app.get("/api/terminal/status", (c) => c.json({ local: true }));
  return listen(app, injectWebSocket as never);
}

let tokenTarget = 0, openTarget = 0, closedPort = 0, spacedTarget = 0, basePathTarget = 0;
beforeAll(async () => {
  tokenTarget = await targetMachine(TARGET_TOKEN);
  spacedTarget = await targetMachine(SPACED_TOKEN);
  basePathTarget = await targetMachine(null, "/rig-a");
  openTarget = await targetMachine(null);
  primaryPort = await primaryDaemon();
  // A port nothing listens on, taken last: released before the daemon above took its own, it could be handed to that daemon
  // (the kernel reuses a freed port), and "a machine that doesn't answer" would then reach the daemon itself.
  closedPort = await new Promise<number>((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
});
afterAll(() => { for (const s of servers) s.close(); });
afterEach(() => { vi.unstubAllEnvs(); seen.length = 0; registryFile = null; });

function useRegistry(hosts: HostRegistry["hosts"]) { registry = { hosts }; }

/** Opens this daemon's terminal socket and collects what arrives until it closes or `until` holds. */
function openTerminal(path: string, send: string[] = [], until?: (frames: Array<string | Uint8Array>) => boolean) {
  return new Promise<{ frames: Array<string | Uint8Array>; code?: number; reason?: string }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${primaryPort}${path}`);
    ws.binaryType = "arraybuffer";
    const frames: Array<string | Uint8Array> = [];
    const done = (extra: { code?: number; reason?: string } = {}) => { resolve({ frames, ...extra }); };
    ws.onopen = () => { for (const s of send) ws.send(s); };
    ws.onmessage = (e) => {
      frames.push(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
      if (until?.(frames)) { ws.close(); done(); }
    };
    ws.onclose = (e) => done({ code: e.code, reason: e.reason });
  });
}

describe("a seat's terminal on a registered machine", () => {
  it("relays that machine's terminal both ways when its own terminal token equals the registry credential, which never reaches the client", async () => {
    vi.stubEnv("PAIR_BEARER", TARGET_TOKEN);
    useRegistry([{ id: "pair", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER" }]);
    const got = await openTerminal("/api/terminal/dev-impl%40lab?host=pair", [JSON.stringify({ type: "text", text: "hi" })],
      (frames) => frames.length >= 2);
    expect(got.frames).toEqual(["screen of dev-impl@lab", `typed ${JSON.stringify({ type: "text", text: "hi" })}`]);
    expect(seen.filter((s) => s.authorization === `Bearer ${TARGET_TOKEN}`).length).toBeGreaterThan(0);
    expect(JSON.stringify(got.frames)).not.toContain(TARGET_TOKEN);
  });

  it("passes the geometry frame through as binary when asked", async () => {
    vi.stubEnv("PAIR_BEARER", TARGET_TOKEN);
    useRegistry([{ id: "pair", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER" }]);
    const got = await openTerminal("/api/terminal/s1?host=pair&geometry=1", [], (frames) => frames.length >= 2);
    expect(got.frames[0]).toBe("screen of s1");
    expect(got.frames[1]).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(new TextDecoder().decode(got.frames[1] as Uint8Array))).toEqual({ type: "geometry", cols: 120, rows: 40 });
    expect(seen.at(-1)?.path).toContain("geometry=1");
  });

  it("asks the seat's own machine for Talk's frames when this viewer opted in (S5: paired terminals get Talk)", async () => {
    vi.stubEnv("PAIR_BEARER", TARGET_TOKEN);
    useRegistry([{ id: "pair", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER" }]);
    await openTerminal("/api/terminal/s1?host=pair&geometry=1&talk=1", [], (frames) => frames.length >= 1);
    expect(seen.at(-1)?.path).toMatch(/\?geometry=1&talk=1$/);
    await openTerminal("/api/terminal/s1?host=pair&talk=1", [], (frames) => frames.length >= 1);
    expect(seen.at(-1)?.path).toMatch(/\?talk=1$/);
  });

  it("works with no token at all on a tokenless machine with a URL-only entry", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const got = await openTerminal("/api/terminal/s2?host=open", [], (frames) => frames.length >= 1);
    expect(got.frames).toEqual(["screen of s2"]);
    expect(seen.every((s) => s.authorization === undefined)).toBe(true);
  });

  it("sends a credential the transport carries (a space, a tab, a Latin-1 byte) as it is, and that machine's terminal opens", async () => {
    vi.stubEnv("PAIR_BEARER", SPACED_TOKEN);
    useRegistry([{ id: "pair", transport: "http", url: `http://127.0.0.1:${spacedTarget}`, bearer_env: "PAIR_BEARER" }]);
    const got = await openTerminal("/api/terminal/s6?host=pair", [], (frames) => frames.length >= 1);
    expect(got.frames).toEqual(["screen of s6"]);
    expect(seen.filter((s) => s.authorization === `Bearer ${SPACED_TOKEN}`).length).toBe(2); // the check, then the upgrade
  });

  it("keeps a registered base path: the check and the terminal both go under it, and the terminal opens", async () => {
    useRegistry([{ id: "gw", transport: "http", url: `http://127.0.0.1:${basePathTarget}/rig-a` }]);
    const got = await openTerminal("/api/terminal/s8?host=gw", [], (frames) => frames.length >= 1);
    expect(got.frames).toEqual(["screen of s8"]);
    expect(seen.map((s) => s.path)).toEqual(["/rig-a/api/terminal/s8", "/rig-a/api/terminal/s8"]); // the check, then the upgrade
  });

  it("settles at its bound when that machine answers the check but never the upgrade", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const started = Date.now();
    const got = await openTerminal("/api/terminal/hang?host=open", [JSON.stringify({ type: "text", text: "queued" })]);
    const elapsed = Date.now() - started;
    expect({ code: got.code, reason: got.reason, frames: got.frames }).toEqual({ code: 4503, reason: "unavailable", frames: [] });
    expect(elapsed).toBeGreaterThanOrEqual(900); // this primary bounds the upgrade at 1 s
    expect(elapsed).toBeLessThan(5_000);
  });

  it("gives a wrong credential of that kind that machine's own rejection (4403), not a refusal here", async () => {
    vi.stubEnv("PAIR_BEARER", "a wrong token\twith é");
    useRegistry([{ id: "pair", transport: "http", url: `http://127.0.0.1:${spacedTarget}`, bearer_env: "PAIR_BEARER" }]);
    const got = await openTerminal("/api/terminal/s7?host=pair");
    expect({ code: got.code, reason: got.reason }).toEqual({ code: 4403, reason: "refused" });
    expect(seen.length).toBe(1); // that machine's check answered; nothing was refused before it
  });

  it.each([
    ["that machine rejects the credential presented (a different or wrong token)", "pair", 4403, "refused"],
    ["this daemon's credential for that machine is missing here", "nocred", 4401, "credential"],
    ["no registered machine has that id", "nowhere", 4404, "unknown-host"],
    ["that machine doesn't answer", "gone", 4503, "unavailable"],
    ["that machine is registered over ssh only", "ssh", 4409, "ssh-only"],
  ] as const)("closes with a code a client can tell apart when %s", async (_case, host, code, reason) => {
    vi.stubEnv("PAIR_BEARER", "the-wrong-token");
    useRegistry([
      { id: "pair", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER" },
      { id: "nocred", transport: "http", url: `http://127.0.0.1:${tokenTarget}`, bearer_env: "PAIR_BEARER_NOT_SET_HERE" },
      { id: "gone", transport: "http", url: `http://127.0.0.1:${closedPort}` },
      { id: "ssh", transport: "ssh", target: "ssh.test", user: "me" } as never,
    ]);
    const got = await openTerminal(`/api/terminal/s3?host=${host}`);
    expect({ code: got.code, reason: got.reason, frames: got.frames }).toEqual({ code, reason, frames: [] });
  });

  it("passes that machine's own close through (a seat that isn't running)", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const got = await openTerminal("/api/terminal/stopped?host=open");
    expect({ code: got.code, reason: got.reason }).toEqual({ code: 1011, reason: "terminal attach failed" });
  });

  it("settles the client promptly when the check passes but that machine's upgrade fails, keeping no upstream", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const started = Date.now();
    const got = await openTerminal("/api/terminal/noupgrade?host=open", [JSON.stringify({ type: "text", text: "queued" })]);
    expect({ code: got.code, reason: got.reason, frames: got.frames }).toEqual({ code: 4503, reason: "unavailable", frames: [] });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(seen.filter((s) => s.path.startsWith("/api/terminal/noupgrade")).length).toBe(2); // the check, then the one upgrade
  });

  it("still makes the real attempt when the check gets a server error, and the terminal opens", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const got = await openTerminal("/api/terminal/busy?host=open", [], (frames) => frames.length >= 1);
    expect(got.frames).toEqual(["screen of busy"]);
  });

  it.each([
    ["a credential with a line break in it", { id: "pair", transport: "http" as const, url: "TARGET", bearer_env: "PAIR_BEARER" }, "tok-part-one\nsecret-part-two"],
    ["a credential with another control character in it", { id: "pair", transport: "http" as const, url: "TARGET", bearer_env: "PAIR_BEARER" }, "tok-part-one\x01secret-part-two"],
    ["a credential with a character above U+00FF in it", { id: "pair", transport: "http" as const, url: "TARGET", bearer_env: "PAIR_BEARER" }, "tok-part-one€secret-part-two"],
    ["a URL with a user name and password in it", { id: "pair", transport: "http" as const, url: "http://someone:url-secret-part@127.0.0.1:1" }, ""],
    ["a URL that isn't one", { id: "pair", transport: "http" as const, url: "not a url at all: url-secret-part" }, ""],
  ])("closes 4400 invalid-entry for %s, and no credential or URL bytes reach the log", async (_case, entry, credential) => {
    if (credential) vi.stubEnv("PAIR_BEARER", credential);
    useRegistry([{ ...entry, url: entry.url === "TARGET" ? `http://127.0.0.1:${tokenTarget}` : entry.url }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const got = await openTerminal("/api/terminal/s5?host=pair");
      expect({ code: got.code, reason: got.reason }).toEqual({ code: 4400, reason: "invalid-entry" });
      const logged = warn.mock.calls.flat().join(" ");
      expect(logged).toContain("invalid-entry");
      for (const piece of ["tok-part-one", "secret-part-two", "url-secret-part", "someone"]) expect(logged).not.toContain(piece);
    } finally { warn.mockRestore(); }
  });

  it("keeps a plain GET on a terminal path with a remote host refused at the edge", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const res = await fetch(`http://127.0.0.1:${primaryPort}/api/terminal/status?host=open`);
    expect(res.status).not.toBe(200);
    expect(await res.text()).not.toContain('"local":true');
  });
});

// this daemon's registry entry for a machine can list seats there whose input this relay doesn't send.
// The choice is read for every frame, before a frame waits for that machine's socket and again as it's forwarded.
const OFF_LINE = "\r\n[OpenRig: typing into this agent is off here. Nothing was sent.]\r\n";
const frame = (o: unknown) => JSON.stringify(o);
const typed = (frames: Array<string | Uint8Array>) => frames.filter((f): f is string => typeof f === "string" && f.startsWith("typed "));

/** A terminal socket held open, for sending over time. */
function holdTerminal(path: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${primaryPort}${path}`);
  const frames: string[] = [];
  const waiters: Array<() => void> = [];
  ws.onmessage = (e) => { frames.push(String(e.data)); for (const w of waiters.splice(0)) w(); };
  const until = (pred: () => boolean, ms = 3000) => new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`timed out; frames: ${JSON.stringify(frames)}`)), ms);
    const check = () => { if (pred()) { clearTimeout(deadline); resolve(); } else waiters.push(check); };
    check();
  });
  const opened = new Promise<void>((resolve) => { ws.onopen = () => resolve(); });
  return { ws, frames, until, opened };
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a listed seat on a registered machine: typing off from this relay", () => {
  const listed = (seats: string[]) => useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}`, typing_off: seats }]);

  it("sends a listed seat no keys, text or other frame, tells the viewer once, and still passes scroll and the screen", async () => {
    listed(["lead-desk@team"]);
    const got = await openTerminal("/api/terminal/lead-desk%40team?host=open", [
      frame({ type: "text", text: "private words" }), frame({ type: "keys", keys: ["Enter"] }),
      frame({ type: "resize", cols: 10, rows: 5 }), "not json", frame({ type: "scroll", offset: 3 }),
    ], (frames) => frames.some((f) => typeof f === "string" && f.startsWith("typed ")));
    // The line can come before that machine's first screen: it's this side's answer to the first refused frame.
    expect(got.frames).toContain("screen of lead-desk@team");
    expect(got.frames.filter((f) => f === OFF_LINE)).toHaveLength(1);
    expect(typed(got.frames)).toEqual([`typed ${frame({ type: "scroll", offset: 3 })}`]);
    expect(JSON.stringify(got.frames)).not.toContain("private words");
  });

  it("leaves an unlisted seat on the same machine as it was", async () => {
    listed(["lead-desk@team"]);
    const got = await openTerminal("/api/terminal/worker-a%40team?host=open", [frame({ type: "text", text: "hi" })],
      (frames) => typed(frames).length >= 1);
    expect(typed(got.frames)).toEqual([`typed ${frame({ type: "text", text: "hi" })}`]);
    expect(got.frames).not.toContain(OFF_LINE);
  });

  it("doesn't send input that waited for that machine's socket when typing was turned off before it opened", async () => {
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    const t = holdTerminal("/api/terminal/late%40team?host=open");
    await t.opened;
    t.ws.send(frame({ type: "text", text: "queued while allowed" }));
    await pause(100);
    listed(["late@team"]); // before the late upgrade (400 ms) is answered
    await t.until(() => t.frames.includes("screen of late@team"));
    await pause(300);
    expect(typed(t.frames)).toEqual([]);
    expect(t.frames).toContain(OFF_LINE);
    // Turned on again: the refused input isn't replayed, and new input goes.
    useRegistry([{ id: "open", transport: "http", url: `http://127.0.0.1:${openTarget}` }]);
    t.ws.send(frame({ type: "text", text: "after" }));
    await t.until(() => typed(t.frames).length >= 1);
    expect(typed(t.frames)).toEqual([`typed ${frame({ type: "text", text: "after" })}`]);
    t.ws.close();
  });

  it("applies the supported update and a hand edit of hosts.yaml to the same open socket, off and on", async () => {
    const dir = mkdtempSync(join(tmpdir(), "typing-off-"));
    try {
      const file = join(dir, "hosts.yaml");
      const yaml = (seats: string[]) => `hosts:\n  - id: open\n    transport: http\n    url: http://127.0.0.1:${openTarget}\n${seats.length ? `    typing_off: [${seats.join(", ")}]\n` : ""}`;
      writeFileSync(file, yaml([]));
      registryFile = file;
      const t = holdTerminal("/api/terminal/infra-admin%40team?host=open");
      await t.until(() => t.frames.includes("screen of infra-admin@team"));
      const say = async (text: string) => { t.ws.send(frame({ type: "text", text })); await pause(150); };
      await say("one");                                                                 // on
      expect(updateHostEntry("open", { typing_off: ["infra-admin@team"] }, file)).toMatchObject({ ok: true });
      await say("two");                                                                 // off, by the supported update
      expect(updateHostEntry("open", { typing_off: "" }, file)).toMatchObject({ ok: true });
      await say("three");                                                               // on again
      writeFileSync(`${file}.tmp`, yaml(["infra-admin@team"])); renameSync(`${file}.tmp`, file);
      await say("four");                                                                // off, by an atomic hand edit
      writeFileSync(`${file}.tmp`, yaml([])); renameSync(`${file}.tmp`, file);
      await say("five");                                                                // on
      await t.until(() => typed(t.frames).length >= 3);
      expect(typed(t.frames)).toEqual(["one", "three", "five"].map((text) => `typed ${frame({ type: "text", text })}`));
      expect(t.frames.filter((f) => f === OFF_LINE)).toHaveLength(2);
      t.ws.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("sends no typing to a listed seat opened under the other name that machine knows it by, whichever name the list has", async () => {
    for (const [list, path, screen] of [
      [["lead-desk@team"], "/api/terminal/lead-tmux?host=open", "screen of lead-tmux"],
      [["lead-tmux"], "/api/terminal/lead-desk%40team?host=open", "screen of lead-desk@team"],
    ] as const) {
      listed([...list]);
      const t = holdTerminal(path);
      await t.opened;
      t.ws.send(frame({ type: "text", text: "private early" }));   // waits for that machine's socket, checked at the flush
      await t.until(() => t.frames.includes(screen));
      t.ws.send(frame({ type: "text", text: "private later" }));
      await t.until(() => t.frames.includes(OFF_LINE));
      await pause(150);
      expect(typed(t.frames)).toEqual([]);
      t.ws.close();
    }
  });

  it("still types into an unlisted seat opened by its tmux session name", async () => {
    listed(["lead-desk@team"]);
    const got = await openTerminal("/api/terminal/worker-tmux?host=open", [frame({ type: "text", text: "hi" })], (frames) => typed(frames).length >= 1);
    expect(typed(got.frames)).toEqual([`typed ${frame({ type: "text", text: "hi" })}`]);
    expect(got.frames).not.toContain(OFF_LINE);
  });

  it("doesn't read an unreadable registry as typing off: input passes as before, and the daemon says it couldn't read the choice", async () => {
    listed(["lead-desk@team"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t = holdTerminal("/api/terminal/lead-desk%40team?host=open");
      await t.until(() => t.frames.includes("screen of lead-desk@team"));
      const dir = mkdtempSync(join(tmpdir(), "typing-off-bad-"));
      writeFileSync(join(dir, "hosts.yaml"), "hosts: [ {");
      registryFile = join(dir, "hosts.yaml");
      t.ws.send(frame({ type: "text", text: "hi" }));
      await t.until(() => typed(t.frames).length >= 1);
      expect(t.frames).not.toContain(OFF_LINE);
      expect(warn.mock.calls.flat().join(" ")).toContain("typing_off");
      t.ws.close();
      rmSync(dir, { recursive: true, force: true });
    } finally { warn.mockRestore(); }
  });
});
