// #4637 follow-up: the three requests made outside DaemonClient (the kernel-ready wait, rig stream watch and the chat watch) carry
// OPENRIG_URL's door headers (OPENRIG_HEADERS_FILE) as every DaemonClient request does, follow no redirect with them, and say a
// door's redirect means its pass needs renewal. With no applicable file they are unchanged.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { DaemonClient } from "../src/client.js";
import { waitForKernelReady, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { chatroomCommand } from "../src/commands/chatroom.js";
import { streamCommand, type StreamDeps } from "../src/commands/stream.js";

let server: http.Server;
let base = "";
let redirect = false;
const seen: Array<{ path: string; pass: string | undefined }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "";
    seen.push({ path: url, pass: req.headers["openrig-door-pass"] as string | undefined });
    if (url === "/api/rigs/summary") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify([{ id: "rig-1", name: "my-rig", nodeCount: 1 }])); return; }
    const watched = url.startsWith("/api/kernel/status") || url.startsWith("/api/stream/sse") || url.includes("/chat/watch");
    if (watched && redirect) { res.writeHead(302, { location: "https://login.example/" }); res.end(); return; }
    if (url.startsWith("/api/kernel/status")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ kernel_state: "ready", variant: "v" })); return; }
    if (url.startsWith("/api/stream/sse")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ streamItemId: "s-1", tsEmitted: "2026-12-07T00:00:00.000Z", sourceSession: "a@r", body: "hi" })}\n\n`);
      return;
    }
    if (url.includes("/chat/watch")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "m-1", sender: "alice", kind: "message", body: "streamed", createdAt: "2026-12-07T00:00:00Z" })}\n\n`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => { server.close(); });

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "door-raw-"));
  for (const key of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_HEADERS_FILE", "OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME"]) vi.stubEnv(key, undefined);
  vi.stubEnv("OPENRIG_HOME", path.join(root, "home")); fs.mkdirSync(path.join(root, "home"));
  vi.stubEnv("OPENRIG_TRANSPORT_LOCAL_USER_GUARD", "false");
  vi.stubEnv("OPENRIG_URL", base);
  seen.length = 0; redirect = false;
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); process.exitCode = undefined; });

const door = () => { const file = path.join(root, "door.headers"); fs.writeFileSync(file, "Openrig-Door-Pass: p1\n", { mode: 0o600 }); vi.stubEnv("OPENRIG_HEADERS_FILE", file); };
// Status is probed through these deps (never the network): the daemon answers healthy at OPENRIG_URL.
const deps = (): StreamDeps => ({
  lifecycleDeps: { fetch: vi.fn(async () => ({ ok: true })), spawn: vi.fn() as never, kill: vi.fn(() => true), readFile: vi.fn(() => null),
    writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true) } as LifecycleDeps,
  clientFactory: (url: string) => new DaemonClient(url),
});
async function run(cmd: Command, args: string[]): Promise<string[]> {
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  const prog = new Command(); prog.exitOverride(); prog.addCommand(cmd);
  await prog.parseAsync(["node", "rig", ...args]);
  return out;
}
const passOn = (prefix: string) => seen.filter((s) => s.path.includes(prefix)).map((s) => s.pass);

describe("the requests outside DaemonClient carry OPENRIG_URL's door headers", () => {
  it("the kernel wait, rig stream watch and the chat watch each send the pass", async () => {
    door();
    expect(await waitForKernelReady(base, 2_000, 20)).toMatchObject({ ok: true, kernelState: "ready" });
    await run(streamCommand(deps()), ["stream", "watch", "--json"]);
    expect(await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"])).toContain("[alice] streamed");
    expect(passOn("/api/kernel/status")).toEqual(["p1"]);
    expect(passOn("/api/stream/sse")).toEqual(["p1"]);
    expect(passOn("/chat/watch")).toEqual(["p1"]);
  });

  it("a door's redirect isn't followed: the kernel wait stops at once and each watch says the pass may need renewal", async () => {
    door(); redirect = true;
    const started = Date.now();
    const kernel = await waitForKernelReady(base, 5_000, 20);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(kernel).toMatchObject({ ok: false });
    expect(kernel.entrance).toMatch(/^kernel status redirected \(HTTP 302\); not followed.*the pass in OPENRIG_HEADERS_FILE may need renewal$/);
    expect(passOn("/api/kernel/status")).toHaveLength(1);
    expect((await run(streamCommand(deps()), ["stream", "watch"])).join("\n")).toMatch(/Watch failed: redirected \(HTTP 302\).*may need renewal/);
    expect((await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"])).join("\n")).toMatch(/Watch failed: redirected \(HTTP 302\).*may need renewal/);
    expect(seen.some((s) => s.path.includes("login"))).toBe(false);
  });

  it("with no headers file nothing changes: no pass is sent", async () => {
    expect(await waitForKernelReady(base, 2_000, 20)).toMatchObject({ ok: true });
    await run(streamCommand(deps()), ["stream", "watch", "--json"]);
    await run(chatroomCommand(deps()), ["chatroom", "watch", "my-rig"]);
    expect(seen.filter((s) => s.pass !== undefined)).toEqual([]);
  });

  it("a headers file that can't be read ends the kernel wait with its reason, before any request goes without it", async () => {
    vi.stubEnv("OPENRIG_HEADERS_FILE", path.join(root, "missing"));
    const kernel = await waitForKernelReady(base, 2_000, 20);
    expect(kernel).toMatchObject({ ok: false });
    expect(kernel.entrance).toMatch(/OPENRIG_HEADERS_FILE/);
    expect(passOn("/api/kernel/status")).toEqual([]);
  });
});
