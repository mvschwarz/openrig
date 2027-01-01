// An ssh-registered host's topology reads cross over ssh's own stdio forward (`ssh -W`) to that machine's loopback daemon.
// The fake ssh below joins the child's stdio to a real HTTP server, so the request and answer are real HTTP framing.

import { afterEach, describe, expect, it, vi } from "vitest";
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

const DEFAULT_BODY = JSON.stringify([{ name: "build", nodeKind: "agent" }]);

async function remoteDaemon(seen: IncomingMessage[], status?: number, body = DEFAULT_BODY, headers: Record<string, string> = {}): Promise<number> {
  server = createServer((req, res) => {
    seen.push(req);
    res.writeHead(status ?? (req.url?.startsWith("/api/rigs/r1/") ? 404 : 200), { "content-type": "application/json", ...headers });
    res.end(body);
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
    expect(await res.json()).toEqual([{ name: "build" }]);
    expect(seen.map((r) => [r.method, r.url, r.headers.host, r.headers.authorization])).toEqual([["GET", "/api/rigs/summary", "127.0.0.1:7433", undefined]]);
    expect(ssh.calls).toEqual([{ command: "ssh", args: ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-l", "me", "-W", "127.0.0.1:7433", "--", "laptop.example"] }]);
    expect(ssh.kills()).toBe(1);
  });

  it("passes a rig's seats read through with the remote status as it answered", async () => {
    const ssh = fakeSsh(await remoteDaemon([]));
    const res = await makeApp(ssh.spawn).request("/api/rigs/r1/nodes?host=laptop");
    expect(res.status).toBe(404);
  });

  // A seat as the remote daemon serves it, with a marker in every place a path, resume ID, command or credential can sit.
  const SECRET = "SECRET";
  const SEAT = {
    nodeId: "n1", logicalId: "dev.impl", podNamespace: "dev", nodeKind: "agent", canonicalSessionName: "dev-impl@build",
    runtime: "codex", model: "gpt-é", effort: "high", effortSource: "authored", sessionStatus: "running", startupStatus: "ready",
    lifecycleState: "running", terminalActive: true, attachmentType: "tmux", needsAttention: false, arbitratedNeedsInput: null,
    hasAssignedWork: true, assignedWorkCount: 2, pendingWorkCount: 1, inProgressWorkCount: 1, blockedWorkCount: 0,
    cwd: SECRET, workspaceRoot: SECRET, resumeToken: SECRET, resumeType: SECRET, resumeCommand: SECRET, resumeCommandLabel: SECRET,
    tmuxAttachCommand: SECRET, tmuxCommand: SECRET, tmuxServerArgs: [SECRET], launchWrapper: SECRET, latestError: SECRET,
    recoveryGuidance: { commands: [SECRET] }, currentQitems: [{ bodyExcerpt: SECRET }], conversationUnverified: { detail: SECRET },
    aFieldAddedLater: SECRET,
    contextUsage: { availability: "known", usedPercentage: 40, fresh: false, compactionUsedPercentage: 62, sessionId: SECRET, transcriptPath: SECRET, sessionName: SECRET },
    activityState: { activity: "idle", display: "idle", decidedBy: "hook", needsInput: { count: 1, reason: SECRET },
      usageLimit: { rung: "hook", observedAt: "2026-01-01T00:00:00Z", resetsAt: null }, lastSwap: { generation: SECRET } },
    agentActivity: { state: "idle", reason: SECRET, evidence: SECRET, hookSessionId: SECRET },
    identityVerdict: { verdict: "mismatch", reason: "process_identity_mismatch", evidence: { observedCommand: SECRET }, sessionName: SECRET },
    communityHarness: { harness: "x", community: true, limits: [SECRET] },
    // An allowed name with an unexpected shape is dropped, not passed through.
    effortNote: SECRET, configuredAccount: SECRET, resolvedSpecName: SECRET,
  };

  it("returns only the named seat fields, never a working directory, resume ID, command or token", async () => {
    const ssh = fakeSsh(await remoteDaemon([], 200, JSON.stringify([SEAT, { ...SEAT, model: { cwd: SECRET }, contextUsage: SECRET }])));
    const res = await makeApp(ssh.spawn).request("/api/rigs/r2/nodes?host=laptop&full=true");
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).not.toContain(SECRET);
    const [seat, odd] = JSON.parse(text) as Record<string, unknown>[];
    expect(seat).toEqual({
      nodeId: "n1", logicalId: "dev.impl", podNamespace: "dev", nodeKind: "agent", canonicalSessionName: "dev-impl@build",
      runtime: "codex", model: "gpt-é", effort: "high", effortSource: "authored", sessionStatus: "running", startupStatus: "ready",
      lifecycleState: "running", terminalActive: true, attachmentType: "tmux", needsAttention: false, arbitratedNeedsInput: null,
      hasAssignedWork: true, assignedWorkCount: 2, pendingWorkCount: 1, inProgressWorkCount: 1, blockedWorkCount: 0,
      contextUsage: { availability: "known", usedPercentage: 40, fresh: false, compactionUsedPercentage: 62 },
      activityState: { activity: "idle", display: "idle", decidedBy: "hook", needsInput: { count: 1 }, usageLimit: { rung: "hook" } },
      agentActivity: { state: "idle" },
      identityVerdict: { verdict: "mismatch", reason: "process_identity_mismatch" },
      communityHarness: { community: true },
    });
    expect(odd).not.toHaveProperty("model");
    expect(odd).not.toHaveProperty("contextUsage");
  });

  it("returns only a rig's id, name, lifecycle and live-agent presence from the summary", async () => {
    const rig = { id: "r1", name: "build", lifecycleState: "running", hasLiveAgents: true, cwd: SECRET, nodeCount: 3 };
    const ssh = fakeSsh(await remoteDaemon([], 200, JSON.stringify([rig])));
    const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");
    expect(await res.json()).toEqual([{ id: "r1", name: "build", lifecycleState: "running", hasLiveAgents: true }]);
  });

  it.each([404, 500])("keeps a remote %d status but none of its body", async (status) => {
    const ssh = fakeSsh(await remoteDaemon([], status, JSON.stringify({ error: SECRET })));
    const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");
    expect(res.status).toBe(status);
    const text = await res.text();
    expect(text).not.toContain(SECRET);
    expect(JSON.parse(text)).toMatchObject({ error: "remote_read_failed", hostId: "laptop", remoteStatus: status });
  });

  it.each([`not json ${SECRET}`, JSON.stringify({ cwd: SECRET }), JSON.stringify([SECRET])])(
    "a 200 answer that isn't a list of records is a failed read and nothing of it crosses: %s", async (body) => {
      const ssh = fakeSsh(await remoteDaemon([], 200, body));
      const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      expect(JSON.parse(text)).toMatchObject({ error: "remote_read_failed", failureClass: "bad-answer" });
    });

  // These statuses carry no body; `Response` refuses even an empty one.
  it.each([204, 205, 304])("passes a %d through without a body", async (status) => {
    const ssh = fakeSsh(await remoteDaemon([], status, DEFAULT_BODY,
      { "content-type": "text/SECRET", "x-openrig-limit": "SECRET", "x-openrig-truncated": "SECRET" }));
    const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");
    expect(res.status).toBe(status);
    expect(await res.text()).toBe("");
    expect([...res.headers].join()).not.toContain("SECRET");
    expect(ssh.kills()).toBe(1);
  });

  it("an answer that can't be passed on is a failed read, not a throw outside the request", async () => {
    const ssh = fakeSsh(await remoteDaemon([], 999));
    const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "remote_read_failed", failureClass: "unreachable" });
    expect(ssh.kills()).toBe(1);
  });

  // ssh's stderr can carry a server's banner and local paths: it goes to this daemon's log, and the answer only classifies it.
  it.each([
    ["me@laptop.example: Permission denied (publickey).", "ssh authentication was refused"],
    ["Host key verification failed.", "ssh did not accept the host key"],
    ["ssh: connect to host laptop.example port 22: Operation timed out", "ssh did not complete the read"],
  ])("an ssh failure is a structured unreachable read that carries none of ssh's text: %s", async (line, detail) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ssh = fakeSsh(null, `SECRET banner\n${line}\n`);
    const res = await makeApp(ssh.spawn).request("/api/rigs/summary?host=laptop");
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("laptop.example");
    expect(JSON.parse(text)).toEqual({ error: "remote_read_failed", hostId: "laptop", failureClass: "unreachable", detail });
    expect(warn.mock.calls.join()).toContain(line);
    warn.mockRestore();
  });

  // This daemon answers the tailnet without a token, and these reads use its owner's ssh key.
  it.each(["100.64.0.9", "192.168.1.20", null])("a caller at %s is refused and starts no ssh", async (peer) => {
    const ssh = fakeSsh(null);
    const res = await makeApp(ssh.spawn).request("/api/rigs/r1/nodes?host=laptop", undefined, peer);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ failureClass: "local-caller-only" });
    expect(ssh.calls).toEqual([]);
  });

  // A proxy on this machine (tailscale serve, a tunnel) connects from loopback for someone else.
  it.each(["x-forwarded-for", "forwarded", "x-real-ip", "via"])("a loopback caller carrying %s is refused and starts no ssh", async (header) => {
    const ssh = fakeSsh(null);
    const res = await makeApp(ssh.spawn).request("/api/rigs/r1/nodes?host=laptop", { headers: { [header]: "100.64.0.9" } });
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
