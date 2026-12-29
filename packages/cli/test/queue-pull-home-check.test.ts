// #4345 item 14: `rig queue pull` checks at its start that the daemon it reached is this home's own, and each accept
// carries the host id it checked, so a daemon of another home that takes over the address during the pull refuses the
// item and the sender keeps it. Real pieces: the `rig queue pull` command and its DaemonClient (the start check reads
// this home's own database), the daemon's queue routes and repository over migrated databases, and loopback HTTP
// servers on one port. Stand-ins: the SSH leg, where a pull waits on the sender and where these tests swap the daemon at
// the address, and /healthz, which answers with the daemon's host id only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb } from "../../daemon/test/helpers/test-app.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";
import { pullPayloadDigest, type StagedPullPayload } from "../../daemon/src/domain/queue-pull.js";
import { DaemonClient } from "../src/client.js";
import { queueCommand } from "../src/commands/queue.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { QUEUE_PULL_PROTOCOL } from "../src/queue-pull.js";
import type { HostEntry } from "../src/host-registry.js";
import type { CrossHostResult } from "../src/cross-host-executor.js";

interface Daemon { hostId: string; db: Database.Database; server: { close: (done: () => void) => void; closeAllConnections?: () => void } }

const ENTRY: HostEntry = { id: "vm-a", transport: "ssh", target: "vm-a.lan", queue_pull: true };
const REGISTRY = { hosts: [ENTRY], pullReceivers: [] };

let dir = "";
let port = 0;
const live: Daemon[] = [];
let accepts: Array<Record<string, unknown>> = [];

function listen(app: Hono, atPort: number): Promise<Daemon["server"]> {
  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: atPort }, (info: { port: number }) => { port = info.port; resolve(server as never); });
  });
}

/** A daemon of the home `hostId` at `atPort` (0: any free port), with the sender's entry opted in for pull. */
async function startDaemon(hostId: string, atPort: number): Promise<Daemon> {
  const db = createFullTestDb();
  db.prepare("INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, ?, 'x', 'x')").run(hostId);
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true });
  const app = new Hono();
  app.get("/healthz", (c) => c.json({ status: "ok", selfHostId: hostId }));
  app.use("*", async (c, next) => {
    if (c.req.path === "/api/queue/pull/accept") accepts.push(await c.req.raw.clone().json() as Record<string, unknown>);
    c.set("eventBus" as never, bus); c.set("queueRepo" as never, repo);
    c.set("hostRegistryLoader" as never, () => ({ ok: true, registry: REGISTRY }));
    await next();
  });
  app.route("/api/queue", queueRoutes());
  const d: Daemon = { hostId, db, server: await listen(app, atPort) };
  live.push(d);
  return d;
}

/** Home `hostId`'s daemon as an older OpenRig answers an accept: it reads no checked host id. A proxy on the address
 *  drops the field and hands the accept to the daemon behind it. */
async function startOlderDaemon(hostId: string): Promise<Daemon> {
  const inner = await startDaemon(hostId, 0);
  const innerUrl = `http://127.0.0.1:${port}`;
  const front = new Hono();
  front.all("*", async (c) => {
    const body = c.req.method === "POST" ? await c.req.json() as Record<string, unknown> : undefined;
    if (body) delete body.checkedHostId;
    const res = await fetch(`${innerUrl}${c.req.path}`, { method: c.req.method, headers: { "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json" } });
  });
  const d: Daemon = { hostId, db: inner.db, server: await listen(front, 0) };
  live.push(d);
  return d;
}

const stop = (d: Daemon) => new Promise<void>((resolve) => { d.server.close(() => resolve()); d.server.closeAllConnections?.(); });
const pulledRows = (d: Daemon) => (d.db.prepare("SELECT qitem_id FROM queue_items WHERE tags LIKE '%pulled-from:vm-a%'").all() as unknown[]).length;
const receipts = (d: Daemon) => (d.db.prepare("SELECT COUNT(*) AS n FROM queue_pull_receipts").get() as { n: number }).n;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pull-home-check-"));
  vi.stubEnv("OPENRIG_HOME", dir);
  for (const key of ["OPENRIG_DB", "RIGGED_DB", "OPENRIG_URL", "RIGGED_URL", "OPENRIG_PORT", "TMUX"]) vi.stubEnv(key, "");
  vi.stubEnv("OPENRIG_SESSION_NAME", "dev@rig-b");
  // This home's own database: the identity the start check compares /healthz with.
  const home = new Database(join(dir, "openrig.sqlite"));
  home.exec("CREATE TABLE self_host_identity (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), host_id TEXT NOT NULL, minted_at TEXT NOT NULL, reconciled_at TEXT NOT NULL)");
  home.prepare("INSERT INTO self_host_identity VALUES (1, 'home-a', 'x', 'x')").run();
  home.close();
  accepts = [];
});
afterEach(async () => {
  // An older daemon's front and the daemon behind it share one database.
  for (const d of live.splice(0)) { await stop(d).catch(() => {}); if (d.db.open) d.db.close(); }
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const payload: StagedPullPayload = {
  create: { qitemId: "qitem-remote-1", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing", nudge: false },
  carriedProvenance: "transport:v1",
};

/** `rig queue pull --json` against the daemon at 127.0.0.1:port; `during` runs while the pull waits on the sender's
 *  listing, after the start check. Returns the printed report, the exit code, and what the sender was told to clear. */
async function pull(during: () => Promise<void> = async () => {}) {
  const cleared: string[] = [];
  const crossHostRun = async (_host: HostEntry, argv: readonly string[], opts?: { stdin?: string }): Promise<CrossHostResult> => {
    if (argv[2] === "staged") {
      await during();
      return { ok: true, failedStep: "none", remoteExitCode: 0, stderr: "", stdout: JSON.stringify({ protocol: QUEUE_PULL_PROTOCOL, senderHostId: "host-sender",
        receiver: "home-a", items: [{ qitemId: "qitem-remote-1", digest: pullPayloadDigest(payload), payload }] }) };
    }
    // The sender clears what the receiver says it accepted, as the real staged-ack does.
    const acks = (JSON.parse(opts!.stdin!) as { acks: Array<{ qitemId: string }> }).acks;
    cleared.push(...acks.map((a) => a.qitemId));
    return { ok: true, failedStep: "none", remoteExitCode: 0, stderr: "", stdout: JSON.stringify({ protocol: QUEUE_PULL_PROTOCOL, senderHostId: "host-sender",
      results: acks.map((a) => ({ qitemId: a.qitemId, outcome: "accepted" })) }) };
  };
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.join(" ")); });
  process.exitCode = undefined;
  try {
    await queueCommand({
      lifecycleDeps: {
        spawn: () => ({ pid: 1, unref() {} }), fetch: async () => ({ ok: true }), kill: () => true,
        readFile: (p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port, host: "127.0.0.1", db: "x", startedAt: "x" }) : null),
        writeFile() {}, removeFile() {}, exists: (p: string) => p === STATE_FILE, mkdirp() {}, openForAppend: () => 3, isProcessAlive: () => true,
      },
      clientFactory: (url: string) => new DaemonClient(url),
      hostRegistryLoader: () => ({ ok: true, registry: REGISTRY }),
      crossHostRun,
      selfHostId: async () => "home-a",
      pullCursorStore: { get: () => undefined, set: () => {} },
    } as never).parseAsync(["node", "rig", "pull", "--json"]);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
  const exit = process.exitCode;
  process.exitCode = undefined;
  return { report: JSON.parse(out.join("\n")) as Record<string, any>, exit, cleared, err: err.join("\n") };
}

describe("#4345 item 14: each pull accept names the home its start check found", () => {
  it("delivers to this home's daemon, which confirms the home, and the sender clears the item", async () => {
    const a = await startDaemon("home-a", 0);
    const { report, exit, cleared } = await pull();

    expect(exit).toBeUndefined();
    expect(report.entries[0]).toMatchObject({ outcome: "pulled", accepted: 1, acked: 1 });
    expect(report.entries[0]).not.toHaveProperty("homeCheckFinding");
    expect(accepts).toEqual([expect.objectContaining({ entry: "vm-a", checkedHostId: "home-a" })]);
    expect(cleared).toEqual(["qitem-remote-1"]);
    expect(pulledRows(a)).toBe(1);
  });

  it("refuses an accept that reaches another home's daemon after the start check, and the sender keeps the item", async () => {
    const a = await startDaemon("home-a", 0);
    let b: Daemon | undefined;
    const { report, exit, cleared } = await pull(async () => { await stop(a); b = await startDaemon("home-b", port); });

    expect(exit).toBe(1);
    expect(report.entries[0]).toMatchObject({ outcome: "pulled", accepted: 0, acked: 0 });
    expect(report.entries[0].items).toEqual([expect.objectContaining({ remoteQitemId: "qitem-remote-1", outcome: "refused", acked: false,
      reason: expect.stringContaining("pull_home_changed") })]);
    expect(cleared).toEqual([]);
    expect(pulledRows(b!)).toBe(0);
    expect(receipts(b!)).toBe(0);
    expect(pulledRows(a)).toBe(0);
  });

  it("keeps today's delivery through an older daemon, which can't confirm the home, and says the check could not be made", async () => {
    const older = await startOlderDaemon("home-a");
    const { report, exit, cleared } = await pull();

    expect(accepts).toEqual([expect.not.objectContaining({ checkedHostId: expect.anything() })]);
    expect(report.entries[0]).toMatchObject({ outcome: "pulled", accepted: 1, acked: 1,
      homeCheckFinding: expect.stringContaining("could not be checked") });
    expect(exit).toBeUndefined();
    expect(cleared).toEqual(["qitem-remote-1"]);
    expect(pulledRows(older)).toBe(1);
  });

  it("still refuses at the start when another home's daemon is at the address: nothing is listed, accepted or cleared", async () => {
    const b = await startDaemon("home-b", 0);
    const { report, exit, cleared } = await pull();

    expect(exit).toBe(1);
    expect(report).toMatchObject({ ok: false, error: expect.stringContaining("isn't confirmed as this home's own daemon") });
    expect(accepts).toEqual([]);
    expect(cleared).toEqual([]);
    expect(pulledRows(b)).toBe(0);
  });
});
