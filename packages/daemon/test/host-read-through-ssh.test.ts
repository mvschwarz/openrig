// An ssh-registered host's topology reads cross over ssh's own stdio forward (`ssh -W`) to that machine's loopback daemon.
// The fake ssh below joins the child's stdio to a real HTTP server, so the request and answer are real HTTP framing.

import { afterEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";
import { PassThrough } from "node:stream";
import { Hono } from "hono";
import { hostReadThrough } from "../src/domain/hosts/read-through.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";

const REGISTRY: HostRegistry = {
  hosts: [{ id: "laptop", transport: "ssh", target: "laptop.example", user: "me" }],
};

let server: Server | null = null;
afterEach(() => { server?.close(); server = null; });

async function remoteDaemon(seen: IncomingMessage[], status?: number): Promise<number> {
  server = createServer((req, res) => {
    seen.push(req);
    res.writeHead(status ?? (req.url?.startsWith("/api/rigs/r1/") ? 404 : 200), { "content-type": "application/json" });
    res.end(JSON.stringify([{ name: "build", note: "é" }]));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return (server!.address() as { port: number }).port;
}

function makeApp(spawn: (command: string, args: string[]) => unknown) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (key: string, value: unknown) => void;
    set("hostRegistryLoader", () => ({ ok: true, registry: REGISTRY }));
    set("sshSpawnImpl", spawn);
    await next();
  });
  app.use("/api/*", hostReadThrough());
  // The socket address the Node server puts on each request; `null` is a request with no socket at all.
  return { request: (path: string, init?: RequestInit, peer: string | null = "127.0.0.1") =>
    app.request(path, init, peer === null ? undefined : { incoming: { socket: { remoteAddress: peer } } }) };
}

/** A stand-in for the ssh child: its stdio is a connection to `port`, or it exits with `failure` without connecting. */
function fakeSsh(port: number | null, failure?: string) {
  const calls: { command: string; args: string[] }[] = [];
  let kills = 0;
  const spawn = (command: string, args: string[]) => {
    calls.push({ command, args });
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill: () => { kills += 1; socket?.destroy(); return true; },
    });
    const socket = port === null ? null : connect({ host: "127.0.0.1", port });
    if (socket) { child.stdin.pipe(socket); socket.pipe(child.stdout); }
    else setImmediate(() => { child.stderr.end(failure); child.stdout.end(); child.emit("close", 255); });
    return child;
  };
  return { spawn, calls, kills: () => kills };
}

describe("hostReadThrough — ssh-registered host", () => {
  it("reads the rig summary from that machine's loopback daemon over ssh, then ends the ssh child", async () => {
    const seen: IncomingMessage[] = [];
    const ssh = fakeSsh(await remoteDaemon(seen));
    const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ name: "build", note: "é" }]);
    expect(seen.map((r) => [r.method, r.url, r.headers.host, r.headers.authorization])).toEqual([["GET", "/api/rigs/summary", "127.0.0.1:7433", undefined]]);
    expect(ssh.calls).toEqual([{ command: "ssh", args: ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-l", "me", "-W", "127.0.0.1:7433", "--", "laptop.example"] }]);
    expect(ssh.kills()).toBe(1);
  });

  it("passes a rig's seats read through with the remote status as it answered", async () => {
    const ssh = fakeSsh(await remoteDaemon([]));
    const res = await makeApp(ssh.spawn).request("/api/rigs/r1/nodes?host=laptop");
    expect(res.status).toBe(404);
  });

  // These statuses carry no body; `Response` refuses even an empty one.
  it.each([204, 205, 304])("passes a %d through without a body", async (status) => {
    const ssh = fakeSsh(await remoteDaemon([], status));
    const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");
    expect(res.status).toBe(status);
    expect(await res.text()).toBe("");
    expect(ssh.kills()).toBe(1);
  });

  it("an answer that can't be passed on is a failed read, not a throw outside the request", async () => {
    const ssh = fakeSsh(await remoteDaemon([], 999));
    const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_read_failed", failureClass: "unreachable" });
    expect(ssh.kills()).toBe(1);
  });

  it("an ssh failure is a structured unreachable read that names ssh's own reason", async () => {
    const ssh = fakeSsh(null, "Permission denied (publickey).\n");
    const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_read_failed", hostId: "laptop", failureClass: "unreachable",
      detail: expect.stringContaining("Permission denied (publickey)") });
  });

  // This daemon answers the tailnet without a token, and these reads use its owner's ssh key.
  it.each(["100.64.0.9", "192.168.1.20", null])("a caller at %s is refused and starts no ssh", async (peer) => {
    const ssh = fakeSsh(null);
    const res = await makeApp(ssh.spawn).request("/api/rigs/r1/nodes?host=laptop", undefined, peer);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ failureClass: "local-caller-only" });
    expect(ssh.calls).toEqual([]);
  });

  it.each([
    ["GET", "/api/files/read?host=laptop&path=x"],
    ["GET", "/api/queue/list?host=laptop"],
    ["POST", "/api/files/write?host=laptop"],
  ])("%s %s stays http-only and starts no ssh", async (method, path) => {
    const ssh = fakeSsh(null);
    const res = await makeApp(ssh.spawn).request(path, { method });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ failureClass: "unsupported-transport" });
    expect(ssh.calls).toEqual([]);
  });
});
